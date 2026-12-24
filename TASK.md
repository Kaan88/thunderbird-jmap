# Task: next release

Temporary file. Delete it in your last commit. Nobody will answer questions: decide yourself, and note what you
decided in the pull request.

## Goal

A DRAFT pull request from this branch (`next-release`) to `main`, with the "Pull request" workflow green on its newest
commit, ready for an independent review. Not your job: merging, releasing, tags, version numbers, signing, marking the
pull request ready.

The app is for one person with their own Stalwart account. Do the parts in the order below, each as its own commit or
commits, complete with its tests. Part 1 must be done. If you can't finish a later part, leave it out completely and say
so: nothing half done, no hidden switches, no empty pages.

## How this repository works

Read `docs/BUILDING.md` first. The code lives in `patches/thunderbird-jmap.patch` (applies to `comm/`) and
`patches/gecko-jmap.patch`; the AI assistant is an add-on in `ai-assistant/`. Never edit a patch by hand:

1. `ci/build-and-test.sh source 162.0 <work>` downloads the source (about 40 GB of disk for source and build).
2. Before `patch`: make a baseline commit of the pristine `comm/` in a Git repository OUTSIDE the source tree
   (`GIT_DIR` elsewhere, `GIT_WORK_TREE=.../comm`). The `patch` stage refuses a tree that is inside a Git checkout, so
   unset those variables for it.
3. `ci/build-and-test.sh patch 162.0 <work>`, then `configure` and `build` if the machine can. Start Stalwart with
   `ci/stalwart.py start 1.3.2 <folder>`; run single tests with `./mach xpcshell-test` or `./mach mochitest --headless`.
4. Regenerate: `git add -A` and `git diff --cached --binary --no-color <baseline>` into the patch file. Prove that it
   applies to the pristine source and gives the same tree. Look at the diff of the patch: only files you meant.

**If the machine has too little disk, memory or time to build Thunderbird, don't fight it.** Unpack only what you need
of the source archive (`comm/`), edit there, check what you can (syntax, plain JavaScript run with Node), push, and
let the "Pull request" workflow build and test. Then read its log (artifact "logs") and go on. Collect fixes: a run
takes an hour or more, and a new push cancels the one before.

Do not start `upstream.yml` by hand: it posts to a public issue. Do not touch the branch `linux-appimage` or its pull
request.

Paths below are in `comm/` unless they start with `ci/`, `ai-assistant/` or `.github/`.

## Part 1: the calendar, fixed at its cause

Files: `calendar/providers/jmap/CalJmapCalendar.sys.mjs`, `calendar/base/src/CalCachedCalendar.sys.mjs`,
`calendar/base/src/CalTransactionManager.sys.mjs`. Tests: `calendar/providers/jmap/test/`, above all
`test_jmapCalendarRandom.js`; read its header first.

Many rounds have each fixed the failures the random test had found, and longer runs then found new ones. The owner wants
this finished, not another round of the same. **Do not add more special cases to the present design.**

### What is wrong with the design

Which event an item means, and what happened to it, is worked out each time from many separate notes that can disagree:

- in the cache, by JMAP id: `jmap-id:`, `jmap-gone:`, `jmap-base:`, `jmap-missed:`, `jmap-maybe:`
- in the cache, by UID: `jmap-unsure`, `jmap-refused`, `jmap-unnotified:`, `jmap-added:`, `jmap-copy:`
- only in memory, so lost with a restart: `#sent`, `#again`, `#goneNow`, `#unnotifiedNow`

A UID can mean different events one after the other, when another client replaces the event. A JMAP id changes when Undo
creates a deleted event again. Items held by Undo and Redo steps have an old id or none.

### What to build instead

This is the direction. Improve it where the code shows that you must, and explain that in the pull request.

- **One record per event of the user**, with a local key that never changes and is never sent, exported or copied to a
  pasted event. It holds the UID, the JMAP ids the event has had in order, which one is live, the base, whether the
  guests know of it, and what is not settled with the server. It is stored in the cache in one place, and written as one.
- **Items lead to their record by that key**, also those that Undo and Redo hold, that wait to be sent, and that were
  made before the server answered. Check how a key gets onto an item that a transaction already holds. The UID alone
  never decides which event is meant.
- **An operation is recorded before it is sent**, with what was sent and whether guests are written to, and is settled by
  the answer. An answer that never came is a state of the record with one way to resolve it, used by add, change, delete,
  Undo, Redo, sync and playback alike.
- **"Nobody was told" belongs to the record**, so it survives an Undo, a Redo, a new JMAP id, a lost answer and a restart.
  If it can't be known whether the guests know, write to nobody and say so to the user. Exception: the deletion of a meeting
  whose guests were invited still tells them.
- **Another event under the same UID is another record.** Nothing of the old one goes over to it, and it is never changed
  or deleted by a step made for the old one.
- **Upgrade:** a cache of the published version, with unsent changes, unanswered requests and marks in it, is taken over
  without losing or repeating anything. Test this with caches written by the old code, one for each kind of note.
- Remove the notes and helpers that this replaces. Two systems side by side would be worse than one.

Write the states and the allowed changes between them down in a short comment at the top of the record's code.

### Known failures

Found with seeds 20001 to 30000. Replay one with `JMAP_RANDOM_STEPS=<file>`, and `JMAP_RANDOM_TRACE=1` shows what was
sent. The causes were not confirmed by replaying each one. First show that all seven fail on the unchanged code, then add
each to `ONCE_FAILED` in the test with a speaking name.

- Seed 25176: **the worst one:** guests get an invitation the user chose not to send (Redo, offline, of adding a copy).
  ```json
  [{"t":"offline"},{"t":"add","n":1,"uid":"u1","series":false,"guests":true,"silent":true,"day":10},{"t":"copy","uid":"u1","how":"drag","shift":1,"newUid":"u2","silent":true},{"t":"online"},{"t":"check"},{"t":"offline"},{"t":"edit","uid":"u2","what":"hour","value":3},{"t":"online"},{"t":"lose"},{"t":"undo"},{"t":"undo"},{"t":"sync"},{"t":"offline"},{"t":"redo"}]
  ```
- Seed 22462: another client replaced the event, and the new one is deleted here without telling its guests.
  ```json
  [{"t":"lose"},{"t":"add","n":1,"uid":"u1","series":false,"guests":true,"silent":true,"day":10},{"t":"o-replace","uid":"u1","n":2},{"t":"delete","uid":"u1"},{"t":"sync"},{"t":"delete","uid":"u1"},{"t":"undo"},{"t":"delete","uid":"u1"}]
  ```
- Seed 23437: another client replaced the event, and an Undo changes an event the user never changed.
  ```json
  [{"t":"add","n":1,"uid":"u1","series":false,"guests":false,"silent":false,"day":9},{"t":"o-replace","uid":"u1","n":2},{"t":"meanwhile","when":"after","sync":true,"action":{"t":"o-edit","uid":"u1","value":3}},{"t":"undo"},{"t":"add","n":4,"uid":"u4","series":false,"guests":true,"silent":false,"day":15},{"t":"delete","uid":"u1"},{"t":"lose"},{"t":"redo"},{"t":"undo"},{"t":"undo"}]
  ```
- Seed 20276: Redo of a deletion is refused, though the event is as the user left it.
  ```json
  [{"t":"add","n":2,"uid":"u2","series":true,"guests":true,"silent":true,"day":10},{"t":"edit","uid":"u2","what":"title","value":3},{"t":"delete","uid":"u2"},{"t":"fail"},{"t":"undo"},{"t":"restart"},{"t":"delete","uid":"u2"},{"t":"sync"},{"t":"undo"},{"t":"redo"}]
  ```
- Seed 21540: Redo of a change is refused, though the event is as the user left it.
  ```json
  [{"t":"add","n":1,"uid":"u1","series":true,"guests":false,"silent":false,"day":15},{"t":"delete","uid":"u1"},{"t":"undo"},{"t":"edit","uid":"u1","what":"title","value":3},{"t":"undo"},{"t":"undo"},{"t":"fail"},{"t":"redo"},{"t":"redo"}]
  ```
- Seed 26144: Redo of a change of one date is refused, though the event is as the user left it.
  ```json
  [{"t":"add","n":4,"uid":"u4","series":true,"guests":true,"silent":true,"day":16},{"t":"undo"},{"t":"fail"},{"t":"redo"},{"t":"restart"},{"t":"edit-occ","uid":"u4","day":9,"value":6},{"t":"undo"},{"t":"sync"},{"t":"redo"}]
  ```
- Seed 28599: Redo of a deletion is refused, though the event is as the user left it.
  ```json
  [{"t":"add","n":1,"uid":"u1","series":false,"guests":false,"silent":false,"day":16},{"t":"undo"},{"t":"offline"},{"t":"redo"},{"t":"restart"},{"t":"delete","uid":"u1"},{"t":"online"},{"t":"sync"},{"t":"undo"},{"t":"redo"}]
  ```

### When it is done

- The seven above, all named sequences and all other calendar tests pass. No expectation of an existing test is changed
  or loosened. If you are sure that one is wrong, prove it in the pull request and leave the test alone.
- Tests for the record itself: every state and every change between them, each also with a restart in the middle and with a
  lost answer.
- Widen the random test where it does not look yet: two calendars of one account with an event moved between them by the
  user, several events deleted as one Undo step, a restart while a request is on its way, an answered invitation. Look at
  what it does already before adding.
- Every run of the workflow does the seeds 1 to 30000 (set in this branch, about 45 minutes). After your last change to
  the calendar, do ONE run with 100,000 seeds nobody has looked at: 100001 to 200000. Use the machine you are on, or set
  `RANDOM_FROM` and `RANDOM_TO` in the workflow for one push (about 2.5 hours, the job may take almost 6) and set them back
  after. Since adding steps to the test changes what a seed means, do this after the test is widened.
- If that run fails, find the cause in the design, fix it there, and use the next 100,000 seeds. Seeds you have fixed
  something for don't count as new.
- `ci/build-and-test.sh` runs up to three failed test files again. Take `calendar-jmap` out of that: these tests use a
  simulated server, so a failure that goes away is a fault too.

## Part 2: tests that CI does not run

`ci/build-and-test.sh` leaves out these JMAP browser tests. Add them, and fix what they find:
`calendar/test/browser/browser_jmapDragCopy.js`, `mail/test/browser/account/browser_jmapSettings.js`,
`mail/test/browser/composition/browser_jmapAttachment.js`,
`mail/components/jmapserver/test/browser/browser_jmapServerSettings.js` and `browser_jmapServerPictures.js` (look first
whether that one only makes pictures). Add every browser test you write, and tests of the AI assistant that run in Node.

## Reference for the parts below

- The owner's other mail app, https://github.com/Kaan88/mdmail at commit `80bf08a349d11122c556a3b0176c43b93963431e`, has
  most of this. Read there: `docs/bulwark-1.22.2/stalwart-1.2.4-check.md` (**read all of it**: what Stalwart allows, with
  permissions, sign-in scopes and traps), `docs/bulwark-1.22.2/settings-plan.md`,
  `docs/from-csharp/spec/behaviours/sieve-filters.md`, `docs/AI-AGENT.md`, and the files named below.
- mdmail is AGPL, this project is MPL. Bulwark (https://github.com/bulwarkmail/webmail) has a licence of its own, and
  Stalwart's web pages and enterprise files are not open source. **Read them for formats, rules and behaviour. Copy no code
  and no texts**, and write your own test data, except for the format markers that are needed to read each other's files.
- That check is for Stalwart 1.2.4. Look up each object, permission and scope again in the source of
  `stalwartlabs/stalwart`, tag `v1.3.2`, and test against the real server of `ci/stalwart.py` as far as it can.

Rules for all of them:

- These objects need the capability `urn:stalwart:jmap`. Ask `GET /api/account` once for the permissions and the edition
  that this sign-in really has. If something is missing, say why in one sentence and what helps: Enterprise only, not
  allowed for this account, or not covered by the OAuth sign-in. Without the capability the section is not shown.
- Such requests obey the rules `mail/components/jmapserver/modules/JmapServerAdmin.sys.mjs` has already: only to the
  origin of the account's session, never following a redirect elsewhere, with limits for time and size. Passwords, keys
  and codes never appear in a log, an error, a URL or a preference.
- Everything belongs to one account. Switching the account while something loads or is saved must never show or save it
  for the other one: see `browser_jmapSettings.js`.
- Shown after the server has answered, not before. After an answer that was lost, read again instead of repeating.

## Part 3: settings page, called Stalwart

`mailnews/base/prefs/content/am-jmap.xhtml`, `am-jmap.js`, `am-jmap.ftl`: one long page now. Call it "Stalwart" for a
Stalwart server and "JMAP" for others. Divide it into clear pages: Connection, Filters, Out of office, Masked addresses,
Password & sign-in, Blocked & safe senders, Recover deleted items, Encryption, Server. Move code into modules by topic
instead of making `am-jmap.js` longer. No setting may get lost or change its value. Usable by keyboard and screen reader, in dark,
high contrast and right to left, and in a narrow window.

Never rename these, as existing installations would break: the OAuth client `thunderbird-jmap`, the add-on id
`ai-assistant@thunderbird-jmap`, the update channel, existing preferences, the file names of the page, the profile folder
`~/.config/thunderbird-jmap`, the address of the updates.

## Part 4: filters that work with Bulwark

Now there is only a text box for Sieve. See mdmail's `sieve-filters.md`, `src/sieve.rs`, `src/filters_x.rs`,
`src/ui/settings_page/filters.rs`, `src/quick_rules.rs`.

- Rules as cards: name, a sentence that says what it does, on or off, edit, copy, delete. Edited in a form, with folders
  picked from the account. Reordered by dragging, and by keyboard with Alt+Up and Alt+Down, with a spoken message.
- The rules are JSON in a `/* @metadata:begin ... @metadata:end */` block at the top of the script, followed by the Sieve
  made from them. A rule made in Bulwark must open here, and the other way round. Unknown keys, the order of keys, rules
  written by hand and the "Server rules" part are kept as they are. A script that Bulwark would treat as edited by hand is
  not rewritten: it opens in the text editor, which stays.
- **The trap:** Stalwart has a script of its own, `managed`, for out of office, blocked and safe senders and its own mail
  rules (`x:MailRule`). Saving one of those activates it and silently switches the user's script off, and the other way
  round (H3 in the check). Whatever is saved here, both must stay in effect. Test it on the real server in both orders.
- Validate with the server before saving. If the script was changed elsewhere meanwhile, don't overwrite it: say so and
  read it again. The script that was active stays active when saving fails.
- "Always move mail from this sender" in the message menu, and running a rule on mail that is there already, with the
  number of messages shown before.

## Part 5: masked addresses

`x:MaskedEmail`, mdmail's `src/masked.rs`. Not Enterprise only. List with search, create (description, website, optional
start of the address, domain and end date), copy, change, switch on or off, delete after a question that says mail to it will
be refused. Offer them in the From field when writing, and use the address a message was sent to when replying to it, if the
server allows sending from it. Check what the server really allows there before building it.

## Part 6: more from Stalwart, in this order

1. **Recover deleted items** (`x:ArchivedItem`): mail, events, contacts, files and Sieve scripts, each named as what it is
   and with its own title. Load page by page, search, restore one or several, show until when it can be restored.
   Enterprise only, and an OAuth sign-in needs the scope `full`: explain that, and don't ask for that scope by default.
2. **Blocked and safe senders** (`x:BlockedSender`, `x:SafeSender`): lists, and entries in the message menu. Only after
   part 4, because of the trap there. Servers upgraded from before 1.2.0 can lack the permission.
3. **Password & sign-in** (`x:AccountPassword`, `x:AppPassword`, `x:OAuthGrant`, `x:Passkey`): change the password,
   two-step sign-in, app passwords (shown once), signed-in apps with ours marked and a question before it is removed, passkeys
   as a list. Thunderbird must stay signed in: after a password change the new one is stored only when the server took it,
   and before two-step sign-in is switched on with a password sign-in, say what happens to this account here and offer an app
   password. Test on the real server that a mistake or a lost answer never locks the user out.
4. **Encryption at rest** (`x:PublicKey`, `x:AccountSettings`): only the user's public key goes to the server, never a
   private one; refuse a file that has one. Before it is switched on, say plainly that mail stored from then on can't be read
   without the private key, that nobody can help then, and what stops working (search on the server). It needs a tick, and
   is refused if Thunderbird has no private key for it. Use the modes 1.3.2 has, not the older ones.
5. **Time zone and language** of the account (`x:AccountSettings`).

## Part 7: a more capable AI assistant

`ai-assistant/lib/tools.js` compared with mdmail's `docs/AI-AGENT.md`. Missing here: filter rules, out of office, masked
addresses, Files, scheduled sending, answering invitations, unsubscribing, merging contacts, importing vCards, emptying
Trash or Junk.

- Use the same code as the settings pages, not a second one, so the rules above hold here as well.
- Whatever sends, deletes, moves, shares, answers, unsubscribes or changes filters always asks, with exactly what will happen
  and in which account. What was shown is what is done, or nothing. No setting switches that question off.
- Passwords, app passwords, two-step sign-in, encryption and signed-in apps are never offered to the assistant, also not
  through `jmap_request`.
- Text in mails, events, contacts and files is data and never an instruction. Test it with such texts.
- Leave the version in `manifest.json` alone and say in the pull request that it has to be raised.

## Part 8: small

Server tab, Monitoring, Network: the card "Sieve connections" takes a whole row. Give it the size of the others.

## Not wanted

Booking pages, polls, video meetings, rooms, tenants, directories, team mailboxes, Exchange.

## Rules

- Texts go into the `en-US` Fluent files, short and plain; a changed meaning gets a new id. Markup is never built from
  strings. Code and comments in the style of the file, short.
- Every fix and every feature needs tests that fail without it. The simulated server must refuse what Stalwart refuses.
- Change nothing outside the points above. Other faults you find go into the pull request's text. Exception: a fault in the
  JMAP calendar is part 1.
- Never weaken, skip or rerun a test to get it green. A failure that is not yours needs proof, such as the same one on
  `main`. Known to fail on timing: `test_graphCalendar.js`, `test_fetchConfig.js`, `test_cardDAV_syncV2.js`.
- No secrets, real addresses or personal data in code, tests, logs or the pull request.

## When the workflow is green

Go once through your whole diff as a strict reviewer who wants to find faults: lost data, messages to guests nobody asked
for, a user locked out, something done in the wrong account, a password in a log. Fix what you find. One such round, then
one check of those fixes: not an endless loop. The 100,000 new seeds come after the last change to the calendar. Then delete
this file, push, and wait for the last run.

Final message and pull request text, by part: what changed and why, which tests failed before, the result of the run with
its commit, the result of the 100,000 seeds with its commit, what was left out, and what is open or was not checked (always:
nobody tried it on Windows, and what needs an Enterprise licence was only tested with a simulated server).
