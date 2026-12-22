#!/usr/bin/env python3
"""Run a throwaway Stalwart server on 127.0.0.1 with three test accounts.

    stalwart.py start VERSION DIR [--port N] [--bin DIR]   VERSION is e.g. 1.3.2
    stalwart.py stop DIR

`start` downloads the release from GitHub, checks its SHA-256 and writes
DIR/accounts.json, which both check_stalwart.py and Thunderbird's live JMAP
tests read. The passwords are random and only ever used on this machine.

Only 127.0.0.1 accepts connections, but the DNS lookups Stalwart makes at startup
open a UDP port on all addresses, so Windows asks to allow network access. It asks
once per program path, so on Windows the program is always kept in the same folder.
Both answers work.
"""

import argparse
import base64
import hashlib
import io
import json
import os
import pathlib
import platform
import re
import secrets
import signal
import socket
import subprocess
import sys
import tarfile
import time
import urllib.request
import zipfile

RELEASES = "https://api.github.com/repos/stalwartlabs/stalwart/releases/tags/v"
ASSETS = {
    "Linux": "stalwart-x86_64-unknown-linux-gnu.tar.gz",
    "Windows": "stalwart-x86_64-pc-windows-msvc.zip",
}
DOMAIN = "test.localhost"


def fetch(url, headers=None):
    with urllib.request.urlopen(
        urllib.request.Request(url, headers=headers or {}), timeout=120
    ) as response:
        return response.read()


def default_bin(directory):
    if platform.system() == "Windows":
        return pathlib.Path(os.environ["LOCALAPPDATA"], "thunderbird-jmap-ci", "stalwart")
    return directory / "bin"


def find_exe(target):
    return next(p for p in target.rglob("stalwart*") if p.stem == "stalwart" and p.is_file())


def download(version, target):
    marker = target / "version"
    if marker.exists() and marker.read_text() == version:
        return find_exe(target)

    headers = {"Accept": "application/vnd.github+json"}
    if os.environ.get("GH_TOKEN"):
        headers["Authorization"] = f"Bearer {os.environ['GH_TOKEN']}"
    release = json.loads(fetch(RELEASES + version, headers))
    name = ASSETS[platform.system()]
    asset = next(a for a in release["assets"] if a["name"] == name)
    data = fetch(asset["browser_download_url"])
    digest = "sha256:" + hashlib.sha256(data).hexdigest()
    if digest != asset["digest"]:
        raise SystemExit(f"{name}: checksum is {digest}, expected {asset['digest']}")

    marker.unlink(missing_ok=True)
    if name.endswith(".zip"):
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            z.extractall(target)
    else:
        with tarfile.open(fileobj=io.BytesIO(data)) as t:
            t.extractall(target, filter="data")
    exe = find_exe(target)
    exe.chmod(0o755)
    marker.write_text(version)
    return exe


class Server:
    def __init__(self, exe, directory, port):
        self.exe, self.directory, self.port = exe, directory, port
        self.base = f"http://127.0.0.1:{port}"
        self.admin = secrets.token_urlsafe(18)
        self.config = directory / "config.json"
        self.config.write_text(
            json.dumps({"@type": "RocksDb", "path": (directory / "data").as_posix()})
        )

    def start(self, setup):
        env = dict(
            os.environ,
            STALWART_RECOVERY_ADMIN=f"admin:{self.admin}",
            STALWART_HOSTNAME=DOMAIN,
            STALWART_PUBLIC_URL=self.base,
        )
        if setup:
            env.update(
                STALWART_RECOVERY_MODE="1",
                STALWART_RECOVERY_MODE_BIND="127.0.0.1",
                STALWART_RECOVERY_MODE_PORT=str(self.port),
            )
        log = (self.directory / ("setup.log" if setup else "run.log")).open("wb")
        # Its own session, so it outlives the CI step that starts it.
        process = subprocess.Popen(
            [self.exe, "--config", self.config],
            cwd=self.directory,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        for _ in range(120):
            if process.poll() is not None:
                raise SystemExit(f"Stalwart exited with {process.returncode}, see {log.name}")
            with socket.socket() as s:
                s.settimeout(0.5)
                if s.connect_ex(("127.0.0.1", self.port)) == 0:
                    return process
            time.sleep(0.5)
        process.kill()
        raise SystemExit(f"Stalwart did not start listening, see {log.name}")

    def create(self, kind, value):
        token = base64.b64encode(f"admin:{self.admin}".encode()).decode()
        body = {
            "using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
            "methodCalls": [[f"x:{kind}/set", {"create": {"c": value}}, "0"]],
        }
        request = urllib.request.Request(
            f"{self.base}/jmap/",
            data=json.dumps(body).encode(),
            headers={"Authorization": f"Basic {token}", "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=60) as response:
            result = json.load(response)["methodResponses"][0][1]
        if not (result.get("created") or {}).get("c"):
            raise SystemExit(f"Could not create the test {kind}: {json.dumps(result)}")
        return result["created"]["c"]["id"]


def start(version, directory, port, target):
    if not re.fullmatch(r"\d+(\.\d+){1,3}", version):
        raise SystemExit(f"Not a Stalwart version: {version}")
    directory.mkdir(parents=True)
    server = Server(download(version, target), directory, port)
    password = secrets.token_urlsafe(18)

    process = server.start(setup=True)
    try:
        server.create("NetworkListener", {
            "name": "http-test", "protocol": "http", "useTls": False,
            "implicitTls": False, "bind": {f"127.0.0.1:{port}": True},
        })
        server.create("Tracer", {
            "@type": "Stdout", "enable": True, "ansi": False, "level": "info",
        })
        manual = {"@type": "Manual"}
        domain = server.create("Domain", {
            "name": DOMAIN, "certificateManagement": manual,
            "dkimManagement": manual, "dnsManagement": manual,
        })
        for name in ("alice", "bob", "carol"):
            server.create("Account", {
                "@type": "User", "name": name, "domainId": domain,
                "roles": {"@type": "User"},
                "credentials": {"0": {"@type": "Password", "secret": password}},
            })
    finally:
        process.terminate()
        process.wait(60)

    process = server.start(setup=False)
    (directory / "pid").write_text(str(process.pid))
    accounts = directory / "accounts.json"
    accounts.write_text(json.dumps({
        "sessionUrl": f"{server.base}/jmap/session",
        "admin": {"username": "admin", "password": server.admin},
        "accounts": [
            {"email": f"{name}@{DOMAIN}", "password": password}
            for name in ("alice", "bob", "carol")
        ],
    }))
    print(f"Stalwart {version} is listening on {server.base}, accounts in {accounts}")


def stop(directory):
    os.kill(int((directory / "pid").read_text()), signal.SIGTERM)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    p = commands.add_parser("start")
    p.add_argument("version")
    p.add_argument("directory", type=pathlib.Path)
    p.add_argument("--port", type=int, default=18080)
    p.add_argument("--bin", type=pathlib.Path, help="where to keep the program")
    p = commands.add_parser("stop")
    p.add_argument("directory", type=pathlib.Path)
    args = parser.parse_args()
    directory = args.directory.resolve()
    if args.command == "start":
        start(args.version, directory, args.port, (args.bin or default_bin(directory)).resolve())
    else:
        stop(directory)


if __name__ == "__main__":
    sys.exit(main())
