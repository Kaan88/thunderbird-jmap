# thunderbird-jmap: Thunderbird for Stalwart Mail Server (native JMAP client)

**thunderbird-jmap** is a build of Mozilla Thunderbird with a native
[JMAP](https://jmap.io) client, made for [Stalwart Mail Server](https://stalw.art).
Mail, contacts, calendars and Stalwart's file storage all sync over one JMAP
connection, with no IMAP, SMTP, CalDAV or CardDAV setup. It is an experimental
build based on Thunderbird 162.0.

## Stalwart compatibility

Stalwart's JMAP features and how this build uses them:

| Stalwart feature | JMAP capability | In Thunderbird |
|---|---|---|
| Email | `urn:ietf:params:jmap:mail` (RFC 8621) | Folders, read/flag/tag/move/copy/delete, undo, threads, server-side search, offline queue |
| Sending | `urn:ietf:params:jmap:submission` | Send through `EmailSubmission`, Sent and Drafts filed on the server |
| Push | JMAP EventSource (RFC 8620 §7.3) | New mail, contacts, events and files appear without polling |
| Contacts | `urn:ietf:params:jmap:contacts` (RFC 9610) | Synced address books |
| Calendars | `urn:ietf:params:jmap:calendars` | Calendar provider with events, alarms, invitations and free/busy |
| File storage | `urn:ietf:params:jmap:filenode` | Files tab with previews, FileLink for large attachments, "Save to Files", "Attach from Files" |
| Sieve filters | `urn:ietf:params:jmap:sieve` | Edit, validate and activate Sieve scripts in Account Settings |
| Vacation replies | `urn:ietf:params:jmap:vacationresponse` | Out-of-office settings in Account Settings |
| Quota | `urn:ietf:params:jmap:quota` | Storage use shown per folder |
| OAuth sign-in | OAuth 2.0 authorization server (RFC 8414, PKCE, RFC 7591) | Password (with optional two-factor code, no browser) or "Sign in with Stalwart" in your default browser for SSO; tokens refresh automatically |

Rate limits (HTTP 429) and `maxConcurrentRequests` are respected, so it works
against a production Stalwart server, not just a lenient test server.

Not supported yet: shared mailboxes from other accounts; JMAP over WebSocket.

### Stalwart OAuth client setup

For OAuth sign-in, register a client once in the Stalwart admin under
**Management > Directory > OAuth Clients**:

- Client ID: `thunderbird-jmap`
- Redirect URIs: `http://127.0.0.1/` and `http://[::1]/`
- No client secret
- Scopes: Mail, Contacts, Calendars, Files

Then use **Account Settings > JMAP > Sign in with Stalwart…**, or pick OAuth2
in the account wizard. If no client is registered, Thunderbird falls back to
dynamic client registration when the server allows it.

## Features

- **Mail** (RFC 8620/8621): folder sync, read/flag/tag/move/copy/delete, undo,
  Drafts and Sent, sending through `EmailSubmission`, server-side search, quota,
  filters and junk handling, offline queue, push via the JMAP event source.
- **Contacts** (RFC 9610) as a synced address book.
- **Calendars** (JMAP Calendars draft) as a calendar provider, with free/busy.
- **Files** (Stalwart `urn:ietf:params:jmap:filenode`): a FileLink provider, a Files tab
  with previews of images, audio, video, PDF, text, code, JSON, CSV and (sandboxed) HTML,
  "Save to Files" for attachments and "Attach from Files" in compose.
- **OAuth sign-in** with Stalwart in the system browser (SSO, TOTP), with
  PKCE, refresh-token rotation and password fallback.
- **Account setup**: enter your email address and the account wizard finds
  Stalwart through `/.well-known/jmap`, preferring JMAP when the server offers
  it. Vacation response, Sieve scripts and push settings live in Account Settings.

It is developed and tested against Stalwart 1.3.2. Other JMAP servers (for
example Fastmail or Cyrus) should work for mail, but are not tested.

> This is an unofficial build, not a Mozilla product. It uses the unbranded
> "Daily" branding. Expect bugs; keep backups of your profile.

## Install (Windows x64)

1. Download `thunderbird-jmap-*-win64.zip` from the latest release.
2. Unzip it anywhere you can write to, for example `%LOCALAPPDATA%\thunderbird-jmap`.
3. Run `thunderbird.exe -P` to create or pick a profile. Don't share a profile with a
   stock Thunderbird install.

### Add a JMAP account

Enter your full email address and click **Continue**. When the wizard finds
JMAP, it selects it automatically. Use **Edit configuration** if you need to
change the discovered session URL.

If discovery doesn't find JMAP, go back to the email address screen and choose
**Manual configuration**, then **JMAP**. Enter the **JMAP session URL** your
server exposes, for example `https://mail.example.com/jmap/session`. This is
the session endpoint, rather than the JMAP API URL returned by that endpoint.

Updates: the build ships `distribution/policies.json`, which sets `AppUpdateURL` to this
repository's latest `update.xml`. Thunderbird's normal updater then installs new
releases. MARs are signed with this project's own key, which is built into the updater.
Updates from Mozilla are not accepted.

## AI assistant add-on (ship alongside the app)

`ai-assistant/` is a separate Thunderbird add-on (`ai-assistant@thunderbird-jmap`): a side
panel for reading, writing, searching and organizing mail, calendar and JMAP settings with
OpenAI-compatible services, Anthropic, or Claude Code on your computer. It is not part of
the app build, but it is bundled into the Linux AppImage (`build-appimage.sh`) and the Windows zip
(`packaging/stage-release-windows.ps1`) under `distribution/extensions/`, so Thunderbird installs it
into a profile on first start. To ship it separately as well:

1. Build it: `ai-assistant/build.sh` (Linux/macOS) or `powershell -File ai-assistant\build.ps1`
   (Windows). The result is `ai-assistant/dist/ai-assistant-<version>.xpi`.
2. Attach the `.xpi` to the GitHub release, for example
   `gh release create ai-assistant-v<version> ai-assistant/dist/ai-assistant-<version>.xpi`.
   Bump `version` in `ai-assistant/manifest.json` first.
3. Users install it with *Add-ons and Themes > gear > Install Add-on From File*. It needs a
   build that allows experiment add-ons, which this build does.

To preinstall it for a profile, copy the `.xpi` to `<profile>/extensions/ai-assistant@thunderbird-jmap.xpi`
and set `extensions.autoDisableScopes` to `0` in `user.js`. The "Claude on this computer"
option also needs the helper in `ai-assistant/native/` (`install.sh` on Linux, `install.ps1` on Windows); see
`ai-assistant/README.md`.

## Source

Apply `patches/thunderbird-jmap.patch` to `comm/` at
[`THUNDERBIRD_162_0_RELEASE`](https://github.com/thunderbird/thunderbird-desktop/tree/79386e4eb5f7e185cb58f6f158041a1fe05714d4).
Apply `patches/gecko-jmap.patch` to the parent Firefox tree at
[`FIREFOX_162_0_RELEASE`](https://github.com/mozilla-firefox/firefox/tree/e1faf9f52600559fe0ac1366c4f05c58cf746cd7).
Gecko only loads a fixed list of mail URL schemes in
the parent process, and the JMAP message scheme (`x-moz-jmap`) has to be on it
or messages never display. Build with
`ac_add_options --enable-project=comm/mail`,
`ac_add_options --enable-update-channel=jmap` and
`ac_add_options --disable-crashreporter`. Without the last one, crash reports go to Mozilla.

On Windows, run `./mach build` and `./mach package` from the Firefox tree in
MozillaBuild. Stage the resulting ZIP from the JMAP patch repository:

```powershell
.\packaging\stage-release-windows.ps1 -Package "<objdir>\dist\thunderbird-162.0.en-US.win64.zip" -OutputDirectory ".\release-162" -ZipOnly
```

For a signed release, replace `-ZipOnly` with `-MakeMar <path>` to a script that
takes the staged application directory and signed MAR output path. The staging
script also writes the release's `update.xml`. The output directory must be new.

To build an updater that accepts this project's MARs, replace
`toolkit/mozapps/update/updater/dep1.der` and `dep2.der` in the Firefox tree with
`signing/jmapmar.der`. That file is the public certificate; the signing key is not in this
repository.

### Getting the signing key (maintainer only)

The MAR signing key (an NSS database, certificate nickname `jmapmar`) is kept encrypted in the
private repo `Kaan88/secrets`, file `thunderbird-jmap-mar-signing.tar.gz.enc`. The passphrase is in
the maintainer's password manager. To restore it:

```
gh repo clone Kaan88/secrets
cd secrets
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -in thunderbird-jmap-mar-signing.tar.gz.enc | tar -xzf -
```

This creates `nssdb/` and `jmapmar.der`. Sign a MAR with
`signmar -d sql:<path>/nssdb -n jmapmar -s in.mar out.mar`. Never commit the key to this repo;
the cert baked into the updater must match, so losing the key forces a manual reinstall.

Live tests (`mailnews/protocols/jmap/test/live`) run against a local Stalwart server.
They are skipped unless a JSON file with test accounts exists; see `test/live/head.js`.
`python ci/stalwart.py start 1.3.2 <new folder>` starts such a server and writes that file.
Set `JMAP_LIVE_ACCOUNTS` to its path.

### New Thunderbird and Stalwart releases

The `Upstream releases` workflow looks for new stable releases of both every day. It applies the
patches to the official Thunderbird source, builds on Linux, and runs the JMAP, live and
browser tests against the newest Stalwart. The results are kept in the "Upstream
compatibility" issue. Start the workflow by hand to test a beta or to test again after a fix.
It does not publish anything.

The JMAP code lives in:

- `mailnews/protocols/jmap/`: protocol layer (JS) and folder/server classes (C++)
- `mail/components/accountcreation/modules/JmapDiscovery.sys.mjs`: setup discovery
- `mailnews/addrbook/modules/JmapDirectory.sys.mjs`, `JmapJSContact.sys.mjs`: contacts
- `calendar/providers/jmap/`: calendars
- `mail/components/jmapfiles/`: files

License: MPL 2.0, same as Thunderbird.
