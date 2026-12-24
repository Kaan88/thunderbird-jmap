#!/usr/bin/env python3
"""Start the AppImage as a user would and sync an account from a test server.

  check_appimage.py APPIMAGE ACCOUNTS.json BUILD_ID

ACCOUNTS.json comes from stalwart.py. The AppImage gets a home folder of its own,
and is started twice: what was synced must still be there the second time.
"""
import base64
import json
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

PORT = 28310

HELPERS = r"""
const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
const { cal } = ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
const { AppConstants } = ChromeUtils.importESModule("resource://gre/modules/AppConstants.sys.mjs");
const { setTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
const until = async (what, test, ms = 60000) => {
  const end = Date.now() + ms;
  let last = "";
  for (;;) {
    try {
      const value = await test();
      if (value) {
        return value;
      }
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) {
      throw new Error(`timed out: ${what} ${last}`);
    }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
};
const server = () => MailServices.accounts.allServers.find(s => s.type == "jmap");
const inbox = () => server().rootFolder.getFolderWithFlags(Ci.nsMsgFolderFlags.Inbox);
const calendar = () => cal.manager.getCalendars().find(c => c.type == "jmap");
const events = () =>
  calendar().getItemsAsArray(Ci.calICalendar.ITEM_FILTER_ALL_ITEMS, 0, null, null);
const run = start =>
  new Promise((resolve, reject) =>
    start({
      QueryInterface: ChromeUtils.generateQI(["nsIUrlListener"]),
      OnStartRunningUrl() {},
      OnStopRunningUrl(url, status) {
        Components.isSuccessCode(status) ? resolve() : reject(new Error(`status ${status}`));
      },
    })
  );
"""

CREATE = """
const [email, password, url] = args;
const host = "127.0.0.1";
const login = Cc["@mozilla.org/login-manager/loginInfo;1"].createInstance(Ci.nsILoginInfo);
login.init(`jmap://${host}`, null, `jmap://${host}`, email, password, "", "");
await Services.logins.addLoginAsync(login);
const s = MailServices.accounts.createIncomingServer(email, host, "jmap");
s.port = Number(new URL(url).port);
s.socketType = Ci.nsMsgSocketType.plain;
s.authMethod = Ci.nsMsgAuthMethod.passwordCleartext;
s.QueryInterface(Ci.IJmapIncomingServer).jmapSessionUrl = url;
const identity = MailServices.accounts.createIdentity();
identity.email = email;
const account = MailServices.accounts.createAccount();
account.incomingServer = s;
account.addIdentity(identity);
"""

STATE = """
await until("sync", async () => {
  const s = server().QueryInterface(Ci.IJmapIncomingServer);
  await run(l => s.syncFolderHierarchy(l));
  await run(l => s.syncMessages(l));
  return true;
});
await until("mail", () => inbox()?.getTotalMessages(false) == 1);
await until("events", async () => calendar() && (await events()).length == 1);
const assistant = await until("the AI assistant", () =>
  AddonManager.getAddonByID("ai-assistant@thunderbird-jmap")
);
return {
  build: Services.appinfo.appBuildID,
  profile: Services.dirsvc.get("ProfD", Ci.nsIFile).path,
  updater: AppConstants.MOZ_UPDATER,
  crashReporter: AppConstants.MOZ_CRASHREPORTER,
  subjects: [...inbox().messages].map(m => m.mime2DecodedSubject),
  events: (await events()).map(e => e.title),
  assistant: assistant.isActive,
};
"""


class Server:
    """What the test needs of JMAP."""

    CAPABILITIES = {"Mailbox": "mail", "Email": "mail", "Calendar": "calendars", "CalendarEvent": "calendars"}

    def __init__(self, url, account):
        login = f"{account['email']}:{account['password']}".encode()
        self.authorization = "Basic " + base64.b64encode(login).decode()
        self.session = self.request(url)

    def request(self, url, body=None):
        request = urllib.request.Request(
            url,
            data=None if body is None else json.dumps(body).encode(),
            headers={"Authorization": self.authorization, "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=20) as response:
            return json.load(response)

    def call(self, method, args):
        capability = "urn:ietf:params:jmap:" + self.CAPABILITIES[method.split("/")[0]]
        args = {"accountId": self.session["primaryAccounts"][capability], **args}
        answer = self.request(
            self.session["apiUrl"],
            {"using": ["urn:ietf:params:jmap:core", capability], "methodCalls": [[method, args, "a"]]},
        )["methodResponses"][0]
        if answer[0] == "error" or answer[1].get("notCreated"):
            raise RuntimeError(f"{method}: {json.dumps(answer)[:400]}")
        return answer[1]


class App:
    """The running AppImage, driven through Marionette."""

    def __init__(self, appimage, home, log):
        env = {k: v for k, v in os.environ.items() if not k.startswith("XDG_")}
        env.update(HOME=str(home), MOZ_REMOTE_ALLOW_SYSTEM_ACCESS="1")
        self.process = subprocess.Popen(
            [appimage, "-headless", "-marionette", "-remote-allow-system-access"],
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        self.buffer = b""
        self.count = 0
        end = time.time() + 120
        while True:
            try:
                self.socket = socket.create_connection(("127.0.0.1", PORT), 2)
                break
            except OSError:
                if self.process.poll() is not None or time.time() > end:
                    self.process.kill()
                    raise RuntimeError(f"it did not start (exit code {self.process.poll()})") from None
                time.sleep(0.5)
        self.socket.settimeout(240)
        self.read()
        self.command("WebDriver:NewSession", {"capabilities": {"alwaysMatch": {}}})
        self.command("Marionette:SetContext", {"value": "chrome"})
        self.command("WebDriver:SetTimeouts", {"script": 220000})

    def more(self):
        data = self.socket.recv(65536)
        if not data:
            raise RuntimeError("it closed the connection")
        self.buffer += data

    def read(self):
        while b":" not in self.buffer:
            self.more()
        size, self.buffer = self.buffer.split(b":", 1)
        while len(self.buffer) < int(size):
            self.more()
        data, self.buffer = self.buffer[: int(size)], self.buffer[int(size) :]
        return json.loads(data)

    def command(self, name, parameters):
        self.count += 1
        message = json.dumps([0, self.count, name, parameters]).encode()
        self.socket.sendall(str(len(message)).encode() + b":" + message)
        answer = self.read()
        if answer[2]:
            raise RuntimeError(f"{name}: {json.dumps(answer[2])[:700]}")
        return answer[3]

    def script(self, body, *args):
        script = (
            "const done = arguments[arguments.length - 1]; const args = [...arguments];"
            "(async () => {" + HELPERS + body + "})().then("
            "v => done({ ok: v ?? null }), e => done({ error: `${e} ${e?.stack}` }));"
        )
        answer = self.command(
            "WebDriver:ExecuteAsyncScript",
            {"script": script, "args": list(args), "newSandbox": True, "sandbox": "system"},
        )["value"]
        if "error" in answer:
            raise RuntimeError(answer["error"][:900])
        return answer["ok"]

    def quit(self):
        self.command("Marionette:Quit", {"flags": ["eAttemptQuit"]})
        code = self.process.wait(60)
        if code:
            raise RuntimeError(f"it closed with exit code {code}")


def main():
    appimage = str(pathlib.Path(sys.argv[1]).resolve())
    accounts = json.loads(pathlib.Path(sys.argv[2]).read_text())
    account = accounts["accounts"][0]
    server = Server(accounts["sessionUrl"], account)

    boxes = server.call("Mailbox/get", {"ids": None})["list"]
    inbox = next(box["id"] for box in boxes if box["role"] == "inbox")
    server.call("Email/set", {"create": {"m": {
        "mailboxIds": {inbox: True},
        "from": [{"email": "bob@example.org"}],
        "subject": "Hello from Stalwart",
        "bodyValues": {"1": {"value": "Hello"}},
        "textBody": [{"partId": "1", "type": "text/plain"}],
    }}})
    calendar = server.call("Calendar/get", {"ids": None})["list"][0]["id"]
    server.call("CalendarEvent/set", {"create": {"e": {
        "@type": "Event",
        "calendarIds": {calendar: True},
        "title": "Planning",
        "start": "2027-01-05T10:00:00",
        "timeZone": "Europe/Berlin",
        "duration": "PT1H",
    }}})

    home = pathlib.Path(tempfile.mkdtemp(prefix="appimage-home-"))
    # The folder that packaging/AppRun uses.
    profile = home / ".config/thunderbird-jmap/profile"
    profile.mkdir(parents=True)
    (profile / "user.js").write_text(
        f'user_pref("marionette.port", {PORT});\n'
        'user_pref("mail.shell.checkDefaultClient", false);\n'
        'user_pref("mailnews.start_page.enabled", false);\n'
        'user_pref("mail.provider.suppress_dialog_on_startup", true);\n'
    )
    expected = {
        "build": sys.argv[3],
        "profile": str(profile),
        "updater": False,
        "crashReporter": False,
        "subjects": ["Hello from Stalwart"],
        "events": ["Planning"],
        "assistant": True,
    }
    log_path = home / "output.log"
    with log_path.open("w") as log:
        for start in ("first", "second"):
            app = None
            try:
                app = App(appimage, home, log)
                app.script('await until("the window", () => Services.wm.getMostRecentWindow("mail:3pane"));')
                if start == "first":
                    app.script(CREATE, account["email"], account["password"], accounts["sessionUrl"])
                state = app.script(STATE)
                if state != expected:
                    raise RuntimeError(f"got {json.dumps(state)}, expected {json.dumps(expected)}")
                app.quit()
            except Exception as error:
                if app:
                    app.process.kill()
                log.flush()
                print(log_path.read_text(errors="replace")[-6000:])
                sys.exit(f"FAILED at the {start} start: {error}")
            print(f"ok: {start} start, {json.dumps(state)}")

    menu = home / ".local/share/applications/thunderbird-jmap.desktop"
    if f'Exec="{appimage}" %u' not in menu.read_text():
        sys.exit("FAILED: no menu entry for the AppImage")
    print("ok: menu entry")


if __name__ == "__main__":
    main()
