#!/bin/bash
# Patch, build and test one Thunderbird release on Linux.
#
#   ci/build-and-test.sh STAGE VERSION WORKDIR [ACCOUNTS.json]
#
# STAGE is source, patch, configure, build or test; run them in that order.
# package, after build, makes the archive that build-appimage.sh takes. EXTRA_OPTIONS adds
# options to configure, separated by spaces.
# random, after build, runs the random calendar test with the seeds RANDOM_FROM (1) to RANDOM_TO.
# WORKDIR must be outside any Git checkout and needs about 40 GB.
# ACCOUNTS.json comes from ci/stalwart.py and is needed for `test`.
set -euo pipefail

stage="${1:?stage}"
version="${2:?Thunderbird version}"
work="$(mkdir -p "${3:?work directory}" && cd "$3" && pwd)"
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
src="$work/thunderbird-$version"
[[ "$version" =~ ^[0-9]+(\.[0-9]+){1,2}(b[0-9]+|esr)?$ ]] || {
  echo "Not a Thunderbird version: $version" >&2
  exit 2
}

export MOZBUILD_STATE_PATH="$work/mozbuild"
export MACH_BUILD_PYTHON_NATIVE_PACKAGE_SOURCE=pip
# A build-dir in the user's cargo settings breaks Mozilla's build scripts.
export CARGO_BUILD_BUILD_DIR="$src/obj"
mkdir -p "$MOZBUILD_STATE_PATH"
# The oldest Rust that Mozilla allows is also the one it releases with.
if [ -f "$src/python/mozboot/mozboot/util.py" ]; then
  RUSTUP_TOOLCHAIN="$(sed -n 's/^MINIMUM_RUST_VERSION = "\([0-9.]*\)"$/\1/p' "$src/python/mozboot/mozboot/util.py")"
  export RUSTUP_TOOLCHAIN="${RUSTUP_TOOLCHAIN:?no Rust version found}"
fi

mach_prefix=()
mach() { (cd "$src" && "${mach_prefix[@]}" ./mach --no-interactive "$@"); }

case "$stage" in
  source)
    base="https://archive.mozilla.org/pub/thunderbird/releases/$version"
    archive="thunderbird-$version.source.tar.xz"
    cd "$work"
    curl -fsSL --retry 5 -o SHA256SUMS "$base/SHA256SUMS"
    curl -fsSL --retry 5 -o "$archive" "$base/source/$archive"
    awk -v f="source/$archive" -v n="$archive" '$2 == f { print $1 "  " n }' SHA256SUMS >expected
    [ -s expected ] || { echo "No checksum published for $archive" >&2; exit 1; }
    sha256sum -c expected
    # Beta archives unpack to a folder without the beta number.
    mkdir "$src"
    tar -xf "$archive" -C "$src" --strip-components=1
    rm "$archive"
    ;;

  patch)
    # Inside a Git checkout, `git apply` silently skips files it thinks are
    # outside the current folder.
    if git -C "$src" rev-parse --git-dir >/dev/null 2>&1; then
      echo "$src must not be inside a Git checkout" >&2
      exit 2
    fi
    failed=0
    for p in gecko:. thunderbird:comm; do
      echo "== ${p%%:*}-jmap.patch"
      cd "$src/${p#*:}"
      if ! git apply --check "$repo/patches/${p%%:*}-jmap.patch"; then
        failed=1
      elif [ "$failed" = 0 ]; then
        git apply --whitespace=nowarn "$repo/patches/${p%%:*}-jmap.patch"
      fi
    done
    [ "$failed" = 0 ] || exit 1
    test -f "$src/comm/mailnews/protocols/jmap/moz.build"
    ;;

  configure)
    rustup toolchain install "$RUSTUP_TOOLCHAIN" --profile minimal
    {
      echo "ac_add_options --enable-project=comm/mail"
      echo "ac_add_options --enable-update-channel=jmap"
      echo "ac_add_options --disable-debug-symbols"
      echo "ac_add_options --enable-bootstrap"
      echo "mk_add_options MOZ_OBJDIR=$src/obj"
      if command -v sccache >/dev/null; then
        echo "ac_add_options --with-ccache=sccache"
      fi
      for option in ${EXTRA_OPTIONS:-}; do
        echo "ac_add_options $option"
      done
    } >"$src/mozconfig"
    mach configure
    ;;

  build)
    log="$work/build.log"
    if ! mach build >"$log" 2>&1; then
      grep -nE '(^|[^a-z_])(error|Error|ERROR|Exception)[: []' "$log" | head -60 || true
      tail -60 "$log"
      exit 1
    fi
    tail -5 "$log"
    ;;

  package)
    log="$work/package.log"
    if ! mach package >"$log" 2>&1; then
      tail -60 "$log"
      exit 1
    fi
    ls -l "$src"/obj/dist/thunderbird-*.tar.xz
    ;;

  test)
    export JMAP_LIVE_ACCOUNTS="$(realpath "${4:?accounts file}")"
    server_log="$(dirname "$JMAP_LIVE_ACCOUNTS")/run.log"
    signins() { grep -c 'auth.success' "$server_log" || true; }
    failed=0
    flaky=()
    failed_files() { # failed_files LOG: the test files in its error summary
      # A heading when tests in the file failed, else a line such as
      # "FAIL comm/a/test_b.js - xpcshell return code: 0".
      sed -n '/^Error Summary/,$p' "$1" | tr -d '\r' |
        sed -nE 's/^( *[A-Z]+ )?(comm\/[^ ]+\.m?js)( - .*)?$/\2/p' | sort -u
    }
    # Some of Thunderbird's tests depend on timing. Run the files that failed
    # once more. Many at once, or a failure without a file, is no coincidence.
    retry() { # retry LOG COMMAND...
      local log="$1" files unexpected options=() arg
      shift
      mapfile -t files < <(failed_files "$log")
      unexpected="$(sed -n 's/^  test: \([0-9]*\) .*/\1/p' "$log" | tail -1)"
      if [ "${#files[@]}" = 0 ] || [ "${#files[@]}" -gt 3 ] || [ "${unexpected:-0}" -gt "${#files[@]}" ]; then
        return 1
      fi
      for arg in "$@"; do
        [[ "$arg" == comm/* ]] || options+=("$arg")
      done
      echo "again: ${files[*]}"
      mach "${options[@]}" "${files[@]}" >"${log%.log}-again.log" 2>&1 || return 1
      flaky+=("${files[@]##*/}")
    }
    run() { # run NAME COMMAND...
      local log="$work/test-$1.log"
      echo "== $1"
      if mach "${@:2}" >"$log" 2>&1; then
        echo passed
      elif [[ "$1" != calendar-jmap && "$1" != browser-jmap ]] && retry "$log" "${@:2}"; then
        echo "passed on the second try"
      else
        echo FAILED
        failed=1
      fi
      grep -E 'TEST-UNEXPECTED|^ *FAIL |^Ran [0-9]+|^Unexpected results' "$log" | sort -u | head -60 || true
    }
    run calendar-jmap xpcshell-test comm/calendar/providers/jmap/test
    run mail-jmap xpcshell-test comm/mailnews/protocols/jmap/test/unit
    run files-jmap xpcshell-test comm/mail/components/jmapfiles/test/unit
    run server-jmap xpcshell-test comm/mail/components/jmapserver/test/unit
    run address-book xpcshell-test comm/mailnews/addrbook/test/unit
    run account-setup xpcshell-test comm/mail/components/accountcreation/test/xpcshell
    run calendar xpcshell-test comm/calendar/test/unit
    before="$(signins)"
    run live-stalwart xpcshell-test comm/mailnews/protocols/jmap/test/live
    # The live tests skip themselves without a server, which must not pass here.
    if [ "$(signins)" -le "$before" ]; then
      echo "The live tests never signed in to Stalwart"
      failed=1
    fi
    run browser mochitest --headless \
      comm/mail/components/accountcreation/test/browser/browser_accountHubEmailJmapEdit.js \
      comm/mail/components/accountcreation/test/browser/browser_accountHubEmailJmapSignIn.js \
      comm/mail/components/jmapfiles/test/browser/browser_jmapFilesTab.js \
      comm/mail/components/jmapserver/test/browser/browser_jmapServerTab.js
    # The GTK drag service needs a display even for synthetic drops.
    if [ -z "${DISPLAY:-}" ]; then
      mach_prefix=(xvfb-run -a)
    fi
    run browser-jmap mochitest \
      comm/calendar/test/browser/browser_jmapDragCopy.js \
      comm/mail/test/browser/account/browser_jmapSettings.js \
      comm/mail/test/browser/composition/browser_jmapAttachment.js \
      comm/mail/components/jmapserver/test/browser/browser_jmapServerSettings.js \
      comm/mail/components/jmapserver/test/browser/browser_jmapSecurity.js \
      comm/mail/components/compose/test/browser/browser_composeAccountFeatures.js
    mach_prefix=()
    echo "== ai-assistant"
    node --test "$repo"/ai-assistant/test/*.test.mjs | tee "$work/test-ai-assistant.log" || failed=1
    if [ "${#flaky[@]}" -gt 0 ]; then
      echo "Passed only on the second try: ${flaky[*]}"
      echo "flaky=${flaky[*]}" >>"${GITHUB_OUTPUT:-/dev/null}"
    fi
    exit "$failed"
    ;;

  random)
    failed=0
    for ((from = ${RANDOM_FROM:-1}; from <= ${RANDOM_TO:-10000}; from += 1000)); do
      seeds="$from-$((from + 999))"
      log="$work/random-$seeds.log"
      code=0
      JMAP_RANDOM_SEEDS="$seeds" mach xpcshell-test \
        comm/calendar/providers/jmap/test/test_jmapCalendarRandom.js >"$log" 2>&1 || code=$?
      grep -oE 'RANDOM-(KIND|SUMMARY)[^"]*' "$log" | sort -u || true
      if [ "$code" != 0 ] || ! grep -q "RANDOM-SUMMARY seeds $seeds: 1000 sequences, 0 failed" "$log"; then
        echo "FAILED: seeds $seeds"
        failed=1
      fi
    done
    exit "$failed"
    ;;
  *)
    echo "Unknown stage: $stage" >&2
    exit 2
    ;;
esac
