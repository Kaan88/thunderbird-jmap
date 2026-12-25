# Thunderbird for Stalwart (unofficial)

The Thunderbird desktop email client you know, with [JMAP](https://jmap.io) built in. Sign in to your
[Stalwart](https://stalw.art) mail server once, and your **mail, calendars, contacts and files** are
all there. There is no IMAP, SMTP, CalDAV or CardDAV to set up.

[**Download for Windows or Linux**](https://github.com/Kaan88/thunderbird-jmap/releases/latest) ·
[Add your account](#add-your-account) ·
[Questions](#questions) ·
[Build it yourself](docs/BUILDING.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mail-dark.png">
  <img src="docs/screenshots/mail-light.png" alt="Thunderbird showing a Stalwart inbox over JMAP: folders, the message list, an open message and upcoming calendar events">
</picture>

> This is an unofficial, experimental build based on Thunderbird 162.0. It is not made by Mozilla or
> Stalwart Labs. Expect some bugs, and keep a backup of your profile.

## What you get

- **Mail:** folders, tags, search on the server and undo. Read, star, tag and junk changes you make
  without a connection are sent later; moving and deleting need one.
- **Scheduled send:** let your server send a message later, or hold every message for a few seconds so
  you can undo it. It needs a sent copy on the same account, and doesn't work with Bcc.
- **Changes show up right away:** the server tells Thunderbird about new mail, events, contacts and
  files, so it doesn't have to keep asking.
- **Calendars:** events, reminders, invitations and free/busy times.
- **Contacts:** your Stalwart address books, kept in sync.
- **Files:** a Files tab for Stalwart's file storage, with previews of pictures, PDFs, Markdown, video
  and more. Save attachments there, or attach files from there. Large files can be sent as a link, which
  usually needs a sign-in to your server to open.
- **Server settings:** filter rules and Sieve scripts, out-of-office replies, masked addresses, blocked
  and safe senders, encryption of stored mail, language and time zone in Account Settings, and your
  storage use per folder. Recovering deleted items needs a server with an Enterprise licence.
- **Password and sign-in:** change your Stalwart password, turn on two-step sign-in, and manage app
  passwords and signed-in apps.
- **Server administration:** a Server tab for administrators of a Stalwart server with an Enterprise
  licence: charts, delivery queue, accounts, domains, DMARC reports, tasks, logs and maintenance. It
  only appears if your sign-in, or an API key you enter in the account's JMAP settings, may use it.
- **Sign-in your way:** a password with an optional two-factor code, or your browser for single
  sign-on.
- **AI assistant:** an optional side panel that helps you read, write and organize. It works with
  OpenAI-compatible services, Anthropic or Claude Code, and sends nothing until you ask it something.
  [More about the assistant](ai-assistant/README.md)

| Calendar | Files |
| --- | --- |
| ![Two Stalwart calendars in Thunderbird's week view](docs/screenshots/calendar.png) | ![The Files tab with a preview of a Markdown file stored on Stalwart](docs/screenshots/files.png) |

The screenshots show made-up demo data.

## Install

### Windows

You need 64-bit Windows.

1. Download `thunderbird-jmap-…-win64.zip` from the
   [latest release](https://github.com/Kaan88/thunderbird-jmap/releases/latest).
2. Unzip it to a folder you can write to, for example `%LOCALAPPDATA%\Programs\thunderbird-jmap`.
3. Run `thunderbird.exe -P` from that folder and create a new profile. Don't share a profile with a
   regular Thunderbird.

New versions install through Thunderbird's normal updater. They come from this repository and are
signed with this project's own key.

### Linux

You need a 64-bit (x86_64) desktop.

1. Download `thunderbird-jmap-…-x86_64.AppImage` from the
   [latest release](https://github.com/Kaan88/thunderbird-jmap/releases/latest).
2. Allow it to run: `chmod +x thunderbird-jmap-*.AppImage`
3. Start it. It adds itself to your applications menu and keeps its own profile in
   `~/.config/thunderbird-jmap`, apart from a regular Thunderbird.

The AppImage does not update itself: download the new one from the releases page. Your profile stays.

## Add your account

Enter your full email address and click **Continue**. If your server announces JMAP, Thunderbird finds
it and selects it for you.

If it doesn't, go back to the email address screen, choose **Manual configuration**, then **JMAP**, and
enter your server's session URL, for example `https://mail.example.com/jmap/session`.

For automatic setup, `https://example.com/.well-known/jmap` (your domain, the part after the @) has to
lead to your Stalwart server.

<details>
<summary><b>Signing in through your browser (OAuth)</b></summary>

Register a client once in the Stalwart admin, under **Management > Directory > OAuth Clients**:

- Client ID: `thunderbird-jmap`
- Redirect URIs: `http://127.0.0.1/` and `http://[::1]/`
- No client secret
- Scopes: Mail, Contacts, Calendars, Files

Then pick OAuth2 when you add the account, or use **Account Settings > JMAP > Sign in with Stalwart…**
later. Without a registered client, Thunderbird tries to register itself, if your server allows that.

</details>

## Questions

**Doesn't Thunderbird support JMAP already?** Not yet. Thunderbird's
[roadmap](https://roadmaps.thunderbird.net/en-US/desktop/) lists it as a priority for 2027. This
project is for people who want to use it today.

**Which Stalwart versions work?** It is developed and tested with Stalwart 1.3.2. New stable releases of
Thunderbird and Stalwart are tested automatically, and the results are in
[this issue](https://github.com/Kaan88/thunderbird-jmap/issues/2).

**Does it work with Fastmail, Cyrus or other JMAP servers?** Mail should work, but only Stalwart is
tested.

**Can I still use my IMAP accounts?** Yes. JMAP is added next to everything Thunderbird already does.

**Is there a macOS version?** There is no download for it. You can try to
[build it yourself](docs/BUILDING.md).

**Something doesn't work?** [Open an issue](https://github.com/Kaan88/thunderbird-jmap/issues) with your
Stalwart version and what you did. Please report security problems [privately](SECURITY.md).

## JMAP support in detail

| Feature | JMAP capability | In Thunderbird |
|---|---|---|
| Email | `urn:ietf:params:jmap:mail` (RFC 8621) | Folders, read/flag/tag/move/copy/delete, undo, threads, server-side search, offline queue |
| Sending | `urn:ietf:params:jmap:submission` | Send through `EmailSubmission`, Sent and Drafts filed on the server, scheduled send and Undo |
| Push | EventSource (RFC 8620 §7.3) | New mail, contacts, events and files appear without polling |
| Contacts | `urn:ietf:params:jmap:contacts` (RFC 9610) | Synced address books |
| Calendars | `urn:ietf:params:jmap:calendars` | Events, alarms, invitations and free/busy |
| File storage | `urn:ietf:params:jmap:filenode` | Files tab with previews, FileLink, "Save to Files", "Attach from Files" |
| Sieve filters | `urn:ietf:params:jmap:sieve` | Edit rules visually, or edit, validate and activate scripts in Account Settings |
| Vacation replies | `urn:ietf:params:jmap:vacationresponse` | Out-of-office settings in Account Settings |
| Quota | `urn:ietf:params:jmap:quota` | Storage use shown per folder |
| OAuth sign-in | RFC 8414, PKCE, RFC 7591 | Password with optional two-factor code, or the browser; tokens refresh automatically |

The server's rate limits and `maxConcurrentRequests` are respected.

**Not there yet:**

- shared mailboxes from other accounts, and JMAP over WebSocket.
- sending from a masked address: Stalwart 1.3.2 refuses it.

## Building and contributing

This repository holds the patches, the AI assistant add-on, and the packaging and test scripts.
[docs/BUILDING.md](docs/BUILDING.md) explains how to build, test and release, and where the code lives.

## License

[MPL 2.0](LICENSE), the same as Thunderbird. Thunderbird and Mozilla are trademarks of their owners.
