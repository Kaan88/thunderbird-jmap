# Building, testing and releasing

## Where the code lives

`patches/thunderbird-jmap.patch` holds the JMAP code and the app icon
(`mail/branding/jmap`). Make it with `git diff --binary`. After it is applied, look in `comm/`:

- `mailnews/protocols/jmap/`: protocol layer (JS) and folder/server classes (C++)
- `mail/components/accountcreation/modules/JmapDiscovery.sys.mjs`: setup discovery
- `mailnews/addrbook/modules/JmapDirectory.sys.mjs`, `JmapJSContact.sys.mjs`: contacts
- `calendar/providers/jmap/`: calendars
- `mail/components/jmapfiles/`: files
- `mail/components/jmapserver/`: the Server tab for administrators

`patches/gecko-jmap.patch` is small. Gecko only loads a fixed list of mail URL schemes in the parent
process, and the JMAP message scheme (`x-moz-jmap`) has to be on it or messages never display. It also
lets a new build of the same Thunderbird version update the bundled AI assistant.

## Build

1. Get the Firefox source at
   [`FIREFOX_162_0_RELEASE`](https://github.com/mozilla-firefox/firefox/tree/e1faf9f52600559fe0ac1366c4f05c58cf746cd7)
   and apply `patches/gecko-jmap.patch`.
2. Put the Thunderbird source at
   [`THUNDERBIRD_162_0_RELEASE`](https://github.com/thunderbird/thunderbird-desktop/tree/79386e4eb5f7e185cb58f6f158041a1fe05714d4)
   in its `comm/` folder and apply `patches/thunderbird-jmap.patch` there.
3. Create a `mozconfig` in the Firefox folder:

   ```
   ac_add_options --enable-project=comm/mail
   ac_add_options --enable-update-channel=jmap
   ac_add_options --disable-crashreporter
   ```

   Without the last line, crash reports go to Mozilla.
4. Run `./mach build` and `./mach package`. On Windows, use MozillaBuild.

`ci/build-and-test.sh` does the same on Linux from the official source archive.
`build-appimage.sh` packages a Linux build as an AppImage. For a release, start the `AppImage` workflow: it
builds the code of the release tag with the same build ID, without crash reporter and updater, starts the
result and syncs a test account. Then download its artifact and attach it to the release.

## Test

Live tests (`mailnews/protocols/jmap/test/live`) run against a local Stalwart server. They are skipped
unless a JSON file with test accounts exists; see `test/live/head.js`.
`python ci/stalwart.py start 1.3.2 <new folder>` starts such a server and writes that file. Set
`JMAP_LIVE_ACCOUNTS` to its path.

### New Thunderbird and Stalwart releases

The `Upstream releases` workflow looks for new stable releases of both every day, and also runs when the
patches change on `main`. It applies the patches to the official Thunderbird source, builds on Linux, and
runs the JMAP, live and browser tests against the newest Stalwart. The results are kept in the
[Upstream compatibility](https://github.com/Kaan88/thunderbird-jmap/issues/2) issue. Start the workflow
by hand to test a beta or to test again after a fix. It does not publish anything.

It also comments there with links to the notes of new [Bulwark](https://github.com/bulwarkmail/webmail) releases,
another JMAP client for Stalwart, as a source of ideas. Nothing of Bulwark is tested.

Some of Thunderbird's own tests depend on timing, so up to three test files that fail in a group are run
once more. The results name the ones that only passed on the second try.

## Package for Windows

Stage the ZIP from `mach package` in this repository:

```powershell
.\packaging\stage-release-windows.ps1 -Package "<objdir>\dist\thunderbird-162.0.en-US.win64.zip" -OutputDirectory ".\release-162" -ZipOnly
```

The output directory must be new.

## Release (maintainer)

Make release builds with a full `./mach build`. After `./mach build faster`, `application.ini` has a new build
ID but the program still has the old one, and every copy would install the same update again and again.
Raise the version in `ai-assistant/manifest.json` when the add-on changed, or existing profiles keep the old one.

For a signed release, replace `-ZipOnly` with `-MakeMar <path>` to a script that takes the staged
application directory and the path for the signed MAR. The staging script then also writes the
release's `update.xml`.

The build ships `distribution/policies.json`, which sets `AppUpdateURL` to the latest release's
`update.xml`, so that file has to be attached to the latest release. Updates from Mozilla are not
accepted.

To build an updater that accepts this project's MARs, replace
`toolkit/mozapps/update/updater/dep1.der` and `dep2.der` in the Firefox tree with
`signing/jmapmar.der`. That file is the public certificate; the signing key is not in this repository.

### Getting the signing key

The MAR signing key (an NSS database, certificate nickname `jmapmar`) is kept encrypted in the private
repo `Kaan88/secrets`, file `thunderbird-jmap-mar-signing.tar.gz.enc`. The passphrase is in the
maintainer's password manager. To restore it:

```
gh repo clone Kaan88/secrets
cd secrets
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -in thunderbird-jmap-mar-signing.tar.gz.enc | tar -xzf -
```

This creates `nssdb/` and `jmapmar.der`. Sign a MAR with
`signmar -d sql:<path>/nssdb -n jmapmar -s in.mar out.mar`. Never commit the key to this repo; the
certificate baked into the updater must match, so losing the key forces a manual reinstall.

## AI assistant add-on

`ai-assistant/` is a separate Thunderbird add-on (`ai-assistant@thunderbird-jmap`). The Windows ZIP and
the Linux AppImage bundle it under `distribution/extensions/`, so Thunderbird installs it into a profile
on first start. To ship it separately as well:

1. Bump `version` in `ai-assistant/manifest.json`.
2. Build it: `ai-assistant/build.sh` (Linux/macOS) or `powershell -File ai-assistant\build.ps1`
   (Windows). The result is `ai-assistant/dist/ai-assistant-<version>.xpi`.
3. Attach the `.xpi` to a GitHub release that isn't marked as latest, for example
   `gh release create ai-assistant-v<version> --latest=false ai-assistant/dist/ai-assistant-<version>.xpi`.

Users install it with *Add-ons and Themes > gear > Install Add-on From File*. It needs a build that
allows experiment add-ons, which this build does.

To preinstall it for a profile, copy the `.xpi` to
`<profile>/extensions/ai-assistant@thunderbird-jmap.xpi` and set `extensions.autoDisableScopes` to `0`
in `user.js`. The "Claude on this computer" option also needs the helper in `ai-assistant/native/`; see
[the add-on's README](../ai-assistant/README.md).
