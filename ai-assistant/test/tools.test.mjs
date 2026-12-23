// Checks which actions ask the user first, and that what runs is what the user
// saw. Run with: node --test ai-assistant/test
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { runTool } from "../lib/tools.js";
import { clearFolderCache } from "../lib/mail.js";

const folder = (id, path, specialUse = [], accountId = "a1") => ({ id, path, name: path.split("/").pop(), specialUse, accountId });

let calls;
let asked;
let composed;
let items;
let calendars;
let books;
let folders;
let cards;
let jmapAccount;
let beforeSend;
let onSending;

beforeEach(() => {
  clearFolderCache();
  calls = [];
  asked = [];
  composed = { isPlainText: true, plainTextBody: "Hello\n\nQuoted text", from: "me@example.com", to: ["ann@example.com"], subject: "Hi", attachments: [] };
  items = [{ id: "e1", calendarId: "c1", calendarName: "Home", title: "Lunch", kind: "event" }];
  calendars = [
    { id: "c1", name: "Home", type: "storage", writable: true, supportsEvents: true, supportsTasks: true },
    { id: "c2", name: "Work", type: "jmap", writable: true, supportsEvents: true, supportsTasks: false },
    { id: "c3", name: "Work", type: "caldav", writable: true, supportsEvents: true, supportsTasks: true },
  ];
  books = [
    { id: "b1", name: "Personal" },
    { id: "b2", name: "Shared", readOnly: true },
  ];
  folders = [folder("f1", "/Inbox"), folder("f2", "/Trash", ["trash"]), folder("f3", "/Trash/Old"), folder("f4", "/Trashy")];
  cards = { b1: [{ id: "k1", parentId: "b1", vCard: "BEGIN:VCARD\r\nFN:Ann\r\nEND:VCARD" }], b2: [] };
  jmapAccount = { server: "server1", name: "Mail", username: "me@example.com", identity: "https://one.example.com/jmap/ me%40example.com" };
  beforeSend = new Set();
  onSending = null;
  const record = (name, result) => async (...args) => {
    calls.push([name, ...args]);
    return result;
  };
  globalThis.messenger = {
    accounts: { list: async () => [{ id: "a1", name: "Mail", type: "jmap", identities: [{ id: "i1", email: "me@example.com" }] }] },
    folders: {
      query: async () => folders,
      move: record("folders.move", { path: "/x" }),
    },
    messages: {
      get: async id => ({ id, subject: `S${id}`, folder: folders[0] }),
      move: record("messages.move"),
      delete: record("messages.delete"),
    },
    compose: {
      beginNew: async () => ({ id: 7 }),
      getComposeDetails: async () => {
        const { attachments, ...details } = composed;
        return { ...details };
      },
      setComposeDetails: async (id, change) => Object.assign(composed, change),
      listAttachments: async () => composed.attachments,
      getAttachmentFile: async id => new Blob([composed.attachments.find(x => x.id == id).content ?? ""]),
      onBeforeSend: { addListener: l => beforeSend.add(l), removeListener: l => beforeSend.delete(l) },
      async sendMessage(id, options) {
        // The user can still type until Thunderbird locks the composer.
        onSending?.();
        for (const listener of beforeSend) {
          if ((await listener({ id }, {}))?.cancel) {
            // The worst case: the call never comes back.
            return new Promise(() => {});
          }
        }
        calls.push(["send", id, options]);
        return { headerMessageId: "x" };
      },
    },
    addressBooks: {
      list: async () => books,
      contacts: {
        create: record("contacts.create", "k1"),
        list: async bookId => cards[bookId],
        // Like Thunderbird: the first card with this id, whatever its book.
        get: async id => Object.values(cards).flat().find(c => c.id == id),
        update: record("contacts.update"),
        delete: record("contacts.delete"),
      },
      mailingLists: { list: async () => [] },
    },
    aiCalendar: {
      listCalendars: async () => calendars,
      getItem: async id => items.find(i => i.id == id),
      updateItem: record("updateItem", {}),
      createEvent: record("createEvent", { calendarName: "x", id: "n" }),
      createTask: record("createTask", { calendarName: "x", id: "n" }),
    },
    aiJmap: { request: record("jmap", {}), resolveAccount: async (account, accountId) => (accountId == null ? jmapAccount : { ...jmapAccount, jmapAccountId: accountId || "u1", jmapAccountName: accountId ? "Team" : "" }), uploadText: record("upload", {}) },
  };
});

/** Runs a tool in automatic mode. `answer` is what the user says if asked. */
function run(name, args, answer = async () => true) {
  return runTool(
    { name, args },
    {
      settings: { actions: "auto", lookups: true },
      approve: async (description, options) => {
        asked.push({ description, ...options });
        return options.always ? answer() : true;
      },
    }
  );
}

test("moving to the Trash asks, moving elsewhere does not", async () => {
  await run("move_messages", { ids: [1], folder: "Inbox" });
  await run("move_messages", { ids: [1], folder: "Trashy" });
  await run("move_messages", { ids: [1], folder: "/Trash" });
  await run("move_messages", { ids: [1], folder: "Old" });
  await run("move_folder", { folder: "Inbox", destination: "/Trash" });
  assert.deepEqual(asked.map(a => a.always), [false, false, true, true, true]);
  assert.equal(asked[2].confirmLabel, "Move to Trash");

  calls = [];
  await run("move_messages", { ids: [1], folder: "/Trash" }, async () => false);
  assert.deepEqual(calls, []);
});

test("raw JMAP calls that move mail ask", async () => {
  const request = (name, args) => run("jmap_request", { calls: [{ name, args }] });
  await request("Email/set", { update: { e1: { "keywords/$seen": true } } });
  await request("Email/set", { update: { e1: { "mailboxIds/trash": true } } });
  await request("Email/set", { update: { e1: { mailboxIds: { trash: true } } } });
  await request("Email/set", { "#update": { resultOf: "a" } });
  await request("Mailbox/set", { update: { m1: { parentId: "trash" } } });
  await request("Mailbox/set", { update: { m1: { name: "New" } } });
  assert.deepEqual(asked.map(a => a.always), [false, true, true, true, true, false]);
});

test("raw JMAP changes of files, contacts, address books and calendars always ask", async () => {
  const request = (name, args) => run("jmap_request", { calls: [{ name, args }] });
  // Replacing a file, emptying a contact or taking it out of its book is as
  // good as deleting it.
  await request("FileNode/set", { create: { f: { name: "a.txt", blobId: "b1" } }, onExists: "replace" });
  await request("FileNode/set", { update: { f1: { blobId: "b2" } } });
  await request("ContactCard/set", { update: { c1: { "addressBookIds/b1": null } } });
  await request("ContactCard/set", { update: { c1: { emails: null, phones: null } } });
  await request("AddressBook/set", { update: { b1: { name: "New" } } });
  await request("Calendar/set", { update: { c1: { name: "New" } } });
  // No such method, and what is changed comes from an earlier result.
  await request("Thread/set", { update: { t1: {} } });
  await request("Email/set", { "#create": { resultOf: "a", name: "Email/get", path: "/list" } });
  // Not a read, whatever its name ends with.
  await request("Email/set /get", { update: { e1: { "keywords/$seen": true } } });
  await request("FileNode/set\n/get", { destroy: ["f1"] });
  assert.equal(asked.length, 10);
  assert.ok(asked.every(a => a.always && a.danger), "each of them asks");

  // Marks on messages, new messages and folders still follow the setting,
  // and reads don't ask at all.
  asked = [];
  await request("Email/set", { update: { e1: { "keywords/$flagged": true } } });
  await request("Email/set", { create: { d: { subject: "Draft", mailboxIds: { drafts: true } } } });
  await request("Mailbox/set", { create: { m: { name: "New" } } });
  await request("FileNode/get", { ids: ["f1"] });
  await request("ContactCard/query", {});
  assert.deepEqual(asked.map(a => a.always), [false, false, false]);
});
test("a folder that became the Trash is noticed before and after the question", async () => {
  // The folder list is remembered for a minute; the Trash setting is not.
  await run("move_messages", { ids: [1], folder: "Trashy" });
  folders[3] = folder("f4", "/Trashy", ["trash"]);
  await run("move_messages", { ids: [1], folder: "Trashy" });
  assert.deepEqual(asked.map(a => a.always), [false, true]);

  folders[3] = folder("f4", "/Trashy");
  calls = [];
  const settings = { actions: "ask", lookups: true };
  const whileAsked = async () => {
    folders[3] = folder("f4", "/Trashy", ["trash"]);
    return true;
  };
  for (const [name, args] of [
    ["move_messages", { ids: [1], folder: "Trashy" }],
    ["move_folder", { folder: "Inbox", destination: "Trashy" }],
  ]) {
    folders[3] = folder("f4", "/Trashy");
    const result = await runTool({ name, args }, { settings, approve: whileAsked });
    assert.ok(result.isError, name);
    assert.match(result.content, /NOT done/);
  }
  assert.deepEqual(calls, []);
});

test("a delete that became permanent after the question is not done", async () => {
  const result = await run("delete_messages", { ids: [1] }, async () => {
    // The account loses its Trash folder.
    folders[1] = folder("f2", "/Trash");
    return true;
  });
  assert.equal(asked[0].confirmLabel, "Move to Trash");
  assert.ok(result.isError);
  assert.match(result.content, /NOT deleted/);
  assert.deepEqual(calls, []);
});

test("raw JMAP changes to events ask, and go to the account that was shown", async () => {
  const calls1 = [{ name: "CalendarEvent/set", args: { update: { e1: { title: "New" } } } }];
  await run("jmap_request", { calls: calls1 });
  assert.equal(asked[0].always, true);
  assert.match(asked[0].description, /Mail \(me@example\.com\)/);
  assert.deepEqual(calls[0], ["jmap", "server1", calls1, [], jmapAccount.identity]);

  await run("jmap_upload", { text: "x" });
  assert.equal(calls[1][1], "server1");
  assert.equal(calls[1][5], jmapAccount.identity);
  // The JMAP account id is shown and used, also when none was given.
  assert.match(asked[1].description, /\(id u1\)/);
  assert.equal(calls[1][4], "u1");
  await run("jmap_upload", { text: "x", accountId: "shared" });
  assert.match(asked[2].description, /“Team” \(id shared\)/);
  assert.equal(calls[2][4], "shared");
});

test("a contact is changed in the address book the user saw, or not at all", async () => {
  await run("update_contact", { id: "k1", name: "Ann B" });
  assert.match(asked[0].description, /Ann in Personal/);
  assert.equal(calls.length, 1);

  await assert.rejects(run("delete_contact", { id: "k1", addressBook: "b2" }), /not in "b2"/);

  // The same vCard was synchronized into a second book.
  books[1] = { id: "b2", name: "Work" };
  cards.b2 = [{ id: "k1", parentId: "b2", vCard: "BEGIN:VCARD\r\nFN:Ann\r\nEND:VCARD" }];
  await assert.rejects(run("delete_contact", { id: "k1", addressBook: "b2" }), /several address books/);
  await assert.rejects(run("update_contact", { id: "k1", name: "Eve" }), /several address books/);

  cards.b2 = [];
  const result = run("delete_contact", { id: "k1" }, async () => {
    cards.b2 = cards.b1;
    cards.b1 = [];
    cards.b2[0].parentId = "b2";
    return true;
  });
  await assert.rejects(result, /no longer in "Personal"/);
  assert.equal(calls.length, 1, "only the first update ran");
});

test("changing a meeting with guests asks", async () => {
  await run("update_calendar_item", { id: "e1", title: "New" });
  items[0].guests = 2;
  await run("update_calendar_item", { id: "e1", title: "New" });
  assert.deepEqual(asked.map(a => a.always), [false, true]);
  assert.match(asked[1].description, /2 guest/);
  assert.equal(calls[0][1].calendarId, "c1", "the calendar the user saw");
});

test("the approval shows the message that is sent", async () => {
  composed.attachments = [{ id: 1, name: "secret.pdf", size: 9 }];
  composed.newsgroups = ["comp.mail"];
  composed.followupTo = ["poster"];
  const result = await run("send_message", { to: ["ann@example.com"], body: "Mine" });
  assert.equal(result.content, "Sent.");
  assert.match(asked[0].details, /Mine/);
  assert.match(asked[0].details, /Quoted text/);
  assert.match(asked[0].details, /secret\.pdf/);
  assert.match(asked[0].details, /Newsgroups: comp\.mail/);
  assert.match(asked[0].details, /Follow-ups go to: poster/);
  assert.doesNotMatch(asked[0].details, /vCard/);
  assert.equal(beforeSend.size, 0, "nothing keeps listening");

  composed.attachVCard = true;
  await run("send_message", { body: "Mine" });
  assert.match(asked[1].details, /your own contact details \(vCard\)/);
});

test("a message with an attachment that can't be compared is not sent", async () => {
  composed.attachments = [{ id: 1, name: "big.bin", size: 3 }];
  messenger.compose.getAttachmentFile = async () => {
    throw new Error("can't be read");
  };
  await assert.rejects(run("send_message", { body: "Mine" }), /NOT sent: the attachment big\.bin can't be checked/);
  assert.deepEqual(asked, [], "not even asked");
  assert.ok(!calls.some(c => c[0] == "send"));
});

test("a message that is changed while it is checked once more is not sent", async () => {
  for (const change of [() => (composed.to = ["eve@example.com"]), () => (composed.attachVCard = true)]) {
    onSending = change;
    const result = await run("send_message", { body: "Mine" });
    assert.ok(result.isError);
    assert.match(result.content, /NOT sent/);
    assert.equal(beforeSend.size, 0);
  }
  assert.ok(!calls.some(c => c[0] == "send"));
});

test("a message that was changed after the approval was shown is not sent", async () => {
  composed.attachments = [{ id: 1, name: "a.pdf", size: 3, content: "one" }];
  for (const change of [
    () => (composed.to = ["eve@example.com"]),
    () => (composed.plainTextBody += "!"),
    () => (composed.attachments = [{ id: 2, name: "new.pdf", size: 1 }]),
    // Another file with the same name and size.
    () => (composed.attachments = [{ id: 1, name: "a.pdf", size: 3, content: "two" }]),
    () => (composed.attachments = [{ id: 3, name: "a.pdf", size: 3, content: "one" }]),
    // Thunderbird would add the user's own contact details.
    () => (composed.attachVCard = true),
  ]) {
    const result = await run("send_message", { body: "Mine" }, async () => {
      change();
      return true;
    });
    assert.ok(result.isError);
    assert.match(result.content, /NOT sent/);
  }
  assert.ok(!calls.some(c => c[0] == "send"));
});

test("a named calendar or address book is used, or none", async () => {
  await assert.rejects(run("create_event", { title: "T", start: "2026-12-24", calendar: "Work" }), /Several/);
  await assert.rejects(run("create_task", { title: "T", calendar: "c2" }), /can't take/);
  await assert.rejects(run("create_contact", { name: "Ann", addressBook: "Shared" }), /can't be changed/);
  await assert.rejects(run("create_contact", { name: "Ann", addressBook: "Missing" }), /No address book/);
  assert.deepEqual(calls, []);
  await run("create_event", { title: "T", start: "2026-12-24", calendar: "c2" });
  await run("create_contact", { name: "Ann" });
  assert.equal(calls[0][1].calendarId, "c2");
  assert.equal(calls[1][1], "b1");
});
