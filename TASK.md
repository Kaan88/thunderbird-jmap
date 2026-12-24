# Task: Server tab update

Temporary file. Delete it in your last commit. Nobody will answer questions: decide yourself, and note what you
decided in the pull request.

## Goal

A DRAFT pull request from this branch (`server-tab-update`) to `main`, with the "Pull request" workflow green on its
newest commit, ready for an independent review. Not your job: merging, releasing, tags, version numbers, signing.

## How this repository works

Read `docs/BUILDING.md` first. The code lives in `patches/thunderbird-jmap.patch` (applies to `comm/`) and
`patches/gecko-jmap.patch`. Never edit a patch by hand:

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
takes at least 20 minutes, and a new push cancels the one before.

Do not start `upstream.yml` by hand: it posts to a public issue.

## Work

Paths are in `mail/components/jmapserver/` of `comm/`. Check each point against the code first; if one is wrong, say so
with the proof. Every fix needs a test that fails without it.

### 1. Logs page never loads

Stalwart: "Only sorting by 'id' is supported for logs". `modules/JmapServerAdmin.sys.mjs`, `LISTS.logs`, sorts by
`timestamp`. Sort by `id`, newest first; check in Stalwart's `crates/jmap/src/registry/mapping/log.rs` (tag `v1.3.2`)
what order it returns and whether `calculateTotal`, `position` and `limit` are fine there.
`test/unit/test_jmapServerPages.js` expects the wrong sort. The fake server must refuse the sorts Stalwart refuses:
logs `id`, tasks `due`, cluster nodes `nodeId`, queued messages `due`.

### 2. Wrong numbers

Compared on a real licensed server at about the same time; received, change, memory, clean mail, rejections, accounts and
domains were the same. Wrong:

- **Sent messages** (22, Stalwart says 31): Stalwart's Overview adds `queue.dsn-queued` and `queue.report-queued` to
  `queue.authenticated-message-queued`, in the card and in the chart. Do the same, and correct the card's text. Its
  Delivery page counts only the submitted ones.
- **Waiting messages** (0, Stalwart says 7): ours is the last stored sample of `queue.count`. Show the number in the
  queue now.
- **Numbers that are always 0**, because 1.3.2 does not store them (list of what is stored:
  `crates/common/src/telemetry/metrics/store.rs`): `delivery.active-connections`, `delivery.delivered`,
  `security.unauthorized`, `smtp.request-time`, the `*.active-connections` of SMTP, IMAP, HTTP, POP3 and Sieve, and
  `smtp.mailbox-does-not-exist`, `smtp.relay-not-allowed`, `smtp.rate-limit-exceeded`. Stalwart has a stream of live
  values (`crates/http/src/api/telemetry.rs`, permission `LiveMetrics`). Take from it what is a level (connections,
  queue, memory); read one answer and close it. What can't be known is left out or shown as not available, never as 0.
  A sign-in without that permission must still get the rest of the page.
- **All pages:** compare every page with Stalwart's own definitions: start the test server, `GET /api/schema` with the
  admin's sign-in, key `dashboards`. Correct wrong metrics, units and sums. Our layout may stay different.

The live request obeys the rules the module already has: only to the origin of the account's session, never following a
redirect elsewhere, same sign-in or key as the page, a time limit, a size limit, ended when the page is left. A key or
password never appears in an error, a log or a URL.

### 3. Charts (`modules/JmapServerMetrics.sys.mjs`, `content/jmapServerCharts.js`)

- **Made-up mail:** `buildChart` repeats the last value of a COUNTER in an empty bucket. Empty is 0 for a counter; only
  a gauge keeps its level.
- **Memory is loose dots:** samples come once an hour, the buckets are half an hour. Join a gauge over empty buckets;
  leave a gap only where it is much longer than the usual time between samples.
- **Smooth lines:** a monotone curve through the real values: never above or below them between two points, flat where
  they are equal. Areas and small card charts too. Bars stay bars.
- **Details on hover:** a vertical line, a dot on each series, and a box with the time and the name, colour and value of
  each series. In a stack show each series' own value, not the sum. Also by keyboard (arrow keys, Escape), in right to left,
  at the edges, in high contrast and dark. No animation. A missing value says so.
- **Empty space:** charts and cards on the Overview use the height they have.
- The table "Show the numbers" stays, with the same numbers as the chart.

### 4. Look over the calendar changes on this branch

The first commit changes `calendar/providers/jmap/CalJmapCalendar.sys.mjs` (an event sent twice, or a copy left here
after another client moved it). Nobody has reviewed it. Look for: a deletion or change that reaches another event than
the one the user meant, messages to guests nobody asked for, an event lost. The "Pull request" workflow runs 10,000
random sequences. A failure prints its seed and steps: find the cause, fix it, and add it to the named sequences in
`test_jmapCalendarRandom.js`. Never change the test so that it passes.

## Rules

- Stalwart's web pages (`stalwartlabs/webui`) and its enterprise files are not open source. Read them to learn how
  things are counted. Copy no code, text or definition file into this repository.
- Texts go into `mail/locales/en-US/messenger/jmapServer.ftl`; a changed meaning gets a new id. Markup is never built from
  strings. Code and comments in the style of the file, short.
- Change nothing outside the points above. Other faults you find go into the pull request's text.
- Never weaken, skip or rerun a test to get it green. A failure that is not yours needs proof, such as the same one on
  `main`. Known to fail on timing: `test_graphCalendar.js`, `test_fetchConfig.js`, `test_cardDAV_syncV2.js`.

## When the workflow is green

Go once through your whole diff as a strict reviewer who wants to find faults, and fix what you find. One such round,
then one check of those fixes: not an endless loop. Then delete this file, push, and wait for the last run.

Final message and pull request text: what changed and why, which tests failed before, the result of the run with its
commit, what is open or was not checked (always: nobody tried it on Windows or on a licensed server).
