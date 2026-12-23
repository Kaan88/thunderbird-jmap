#!/usr/bin/env python3
"""Find untested upstream releases and record the results in one GitHub issue.

    upstream.py detect    decide what to test, write it to $GITHUB_OUTPUT
    upstream.py report    record the result of this run
    upstream.py bulwark   link the notes of new Bulwark releases

Everything comes from environment variables, see .github/workflows/upstream.yml.
The issue's description holds the results, so nothing is committed. Editing it
notifies nobody. A comment, which does, is added for a new Thunderbird release,
for every failure and for new Bulwark releases. Bulwark is another JMAP client for
Stalwart: nothing of it is tested, its notes are read for ideas.
"""

import json
import os
import re
import subprocess
import sys
import urllib.request

VERSIONS = "https://product-details.mozilla.org/1.0/thunderbird_versions.json"
THUNDERBIRD = re.compile(r"\d+(\.\d+){1,2}(b\d+|esr)?")
STALWART = re.compile(r"\d+(\.\d+){1,3}")
LABEL = "upstream"
TITLE = "Upstream compatibility"
STATE = re.compile(r"<!-- state (\{.*?\}) -->", re.S)
KEEP = 30
BULWARK = "bulwarkmail/webmail"
BULWARK_SEEN = re.compile(r"<!-- bulwark ([\d.]+) -->")
# The notes up to this release were read by hand.
BULWARK_FIRST = "1.25.0"


def gh(*args, data=None):
    out = subprocess.run(
        ["gh", *args], check=True, stdout=subprocess.PIPE, text=True, encoding="utf-8",
        input=None if data is None else json.dumps(data),
    ).stdout
    return json.loads(out) if out.strip() else None


def find_issue(repo):
    issues = gh("api", f"repos/{repo}/issues?labels={LABEL}&state=open&creator=github-actions[bot]")
    return next((i for i in issues if i["title"] == TITLE), None)


def read_state(issue):
    match = STATE.search((issue or {}).get("body") or "")
    return json.loads(match[1]) if match else {}


def read_bulwark(issue):
    match = BULWARK_SEEN.search((issue or {}).get("body") or "")
    return match[1] if match else BULWARK_FIRST


def number(version):
    return tuple(int(part) for part in version.split("."))


def render(state, bulwark):
    def result(r):
        if not r["ok"]:
            return f"**failed**: {r['why']}"
        return f"passed ({r['why']})" if r["why"] else "passed"

    rows = [
        f"| {key.split('/')[0]} | {key.split('/')[1]} | {result(r)} | [{r['date']}]({r['url']}) |"
        for key, r in reversed(state.items())
    ]
    return "\n".join([
        "The daily check builds each new stable Thunderbird with the JMAP patches and tests it "
        "against the newest Stalwart. This table is updated automatically.",
        "",
        "| Thunderbird | Stalwart | Result | Run |",
        "|---|---|---|---|",
        *rows,
        "",
        f"<!-- state {json.dumps(state)} -->",
        f"<!-- bulwark {bulwark} -->",
    ])


def patches_id():
    """The git id of the patches, which changes with their content."""
    return subprocess.run(
        ["git", "rev-parse", "HEAD:patches"], check=True, stdout=subprocess.PIPE, text=True,
    ).stdout.strip()


def detect(env):
    with urllib.request.urlopen(VERSIONS, timeout=60) as response:
        latest = json.load(response)["LATEST_THUNDERBIRD_VERSION"]
    thunderbird = env.get("THUNDERBIRD") or latest
    stalwart = env.get("STALWART") or gh(
        "api", "repos/stalwartlabs/stalwart/releases/latest"
    )["tag_name"].removeprefix("v")
    if not THUNDERBIRD.fullmatch(thunderbird) or not STALWART.fullmatch(stalwart):
        raise SystemExit(f"Unexpected versions: {thunderbird!r}, {stalwart!r}")

    # A run of new patches can end without a result. Then these are still to be tested.
    last = read_state(find_issue(env["GITHUB_REPOSITORY"])).get(f"{thunderbird}/{stalwart}", {})
    tested = last.get("patches") == patches_id()
    # A push of new patches and a start by hand always run.
    needed = env["GITHUB_EVENT_NAME"] != "schedule" or not tested
    print(f"Thunderbird {thunderbird}, Stalwart {stalwart}: {'test' if needed else 'already tested'}")
    with open(env["GITHUB_OUTPUT"], "a", encoding="utf-8") as f:
        f.write(f"thunderbird={thunderbird}\nstalwart={stalwart}\nneeded={str(needed).lower()}\n")


def outcome(env):
    """Return (ok, reason), or None if the run says nothing about the versions."""
    if env["SERVER_RESULT"] == env["BUILD_RESULT"] == "success":
        flaky = env.get("FLAKY", "").split()
        return True, f"on the second try: {', '.join(flaky)}" if flaky else ""
    why = []
    if env.get("SERVER_FAILED") == "check":
        why.append("Stalwart changed something the JMAP code depends on")
    stage = env.get("BUILD_FAILED")
    if stage in ("patch", "build", "test"):
        why.append({
            "patch": "the patches no longer apply",
            "build": "Thunderbird no longer builds with the patches",
            "test": "tests fail",
        }[stage])
    # Anything else is a download, toolchain or runner problem: try again tomorrow.
    return (False, " and ".join(why)) if why else None


def report(env):
    thunderbird, stalwart = env["THUNDERBIRD"], env["STALWART"]
    result = outcome(env)
    if result is None:
        print("The run did not finish for another reason, so nothing is recorded.")
        return
    ok, why = result
    repo = env["GITHUB_REPOSITORY"]
    url = f"{env['GITHUB_SERVER_URL']}/{repo}/actions/runs/{env['GITHUB_RUN_ID']}"

    issue = find_issue(repo)
    state = read_state(issue)
    new_thunderbird = not any(key.split("/")[0] == thunderbird for key in state)
    key = f"{thunderbird}/{stalwart}"
    state.pop(key, None)
    state[key] = {"ok": ok, "why": why, "date": env["RUN_DATE"], "url": url,
                  "patches": patches_id()}
    state = dict(list(state.items())[-KEEP:])
    body = render(state, read_bulwark(issue))

    if issue:
        gh("api", "-X", "PATCH", f"repos/{repo}/issues/{issue['number']}", "--input", "-",
           data={"body": body})
    else:
        issue = gh("api", f"repos/{repo}/issues", "--input", "-",
                   data={"title": TITLE, "body": body, "labels": [LABEL]})

    versions = f"Thunderbird {thunderbird} with Stalwart {stalwart}"
    if not ok:
        text = f"**{versions}: {why}.** [See the run]({url})."
    elif new_thunderbird:
        text = f"**{versions}: builds and passes all tests.** [See the run]({url})."
    else:
        return
    gh("api", f"repos/{repo}/issues/{issue['number']}/comments", "--input", "-",
       data={"body": text})


def bulwark(env):
    repo = env["GITHUB_REPOSITORY"]
    issue = find_issue(repo)
    if not issue:
        print("There is no issue yet. The first test result makes it.")
        return
    seen = read_bulwark(issue)
    releases = gh("api", f"repos/{BULWARK}/releases?per_page=50")
    found = {r["tag_name"].removeprefix("v") for r in releases
             if not r["draft"] and not r["prerelease"]}
    new = sorted((v for v in found if STALWART.fullmatch(v) and number(v) > number(seen)), key=number)
    print(f"Bulwark after {seen}: {', '.join(new) or 'nothing new'}")
    if not new:
        return
    # Only links: the notes name people, who would all be notified.
    links = ", ".join(
        f"[{r['tag_name'].removeprefix('v')}]({r['html_url']})"
        for v in new for r in releases if r["tag_name"].removeprefix("v") == v
    )
    gh("api", f"repos/{repo}/issues/{issue['number']}/comments", "--input", "-",
       data={"body": f"**New in Bulwark:** {links}. Release notes to read for ideas; nothing was tested."})
    gh("api", "-X", "PATCH", f"repos/{repo}/issues/{issue['number']}", "--input", "-",
       data={"body": render(read_state(issue), new[-1])})


if __name__ == "__main__":
    {"detect": detect, "report": report, "bulwark": bulwark}[sys.argv[1]](os.environ)
