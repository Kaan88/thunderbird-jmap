// Checks how the helper starts Claude Code. Run with: node --test ai-assistant/test
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const { claudeCommand } = createRequire(import.meta.url)("../native/host.js");
const win = process.platform === "win32";

const SHOW_ARGUMENTS = "console.log(JSON.stringify(process.argv.slice(2)));";

/**
 * What npm installs on Windows: claude.cmd, and the package it starts.
 *
 * @param {string} dir - An empty folder.
 * @param {object} options
 * @param {string|object} [options.bin] - "bin" of the package; none without it.
 * @param {boolean} [options.local] - As in node_modules\.bin of a project.
 * @returns {{cmdFile: string, pkg: string, usedCmd: string}}
 */
function npmInstall(dir, { bin, local = false } = {}) {
  const modules = path.join(dir, "node_modules");
  const cmdDir = local ? path.join(modules, ".bin") : dir;
  const pkg = path.join(modules, "@anthropic-ai", "claude-code");
  fs.mkdirSync(cmdDir, { recursive: true });
  const cmdFile = path.join(cmdDir, "claude.cmd");
  // Leaves a file behind when it is run after all.
  const usedCmd = path.join(cmdDir, "used-cmd");
  fs.writeFileSync(cmdFile, `@ECHO off\r\necho x>"%~dp0used-cmd"\r\n`);
  if (bin !== undefined) {
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code", bin }));
    for (const file of typeof bin == "string" ? [bin] : Object.values(bin)) {
      const target = path.resolve(pkg, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, SHOW_ARGUMENTS);
    }
  }
  return { cmdFile, pkg, usedCmd };
}

function inTempDir(fn) {
  // A folder name with a space and signs that mean something to cmd.exe.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai host & (test) "));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

const run = cmd =>
  new Promise((resolve, reject) =>
    execFile(cmd.file, cmd.args, { windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
  );

test("a program is started as it is", () => {
  const args = ["-p", "--tools", ""];
  assert.deepEqual(claudeCommand(win ? "C:\\bin\\claude.exe" : "/usr/bin/claude", args), { file: win ? "C:\\bin\\claude.exe" : "/usr/bin/claude", args });
});

test("claude.cmd of an npm install: the program of its package gets every argument as it is, without a shell", { skip: !win }, () =>
  inTempDir(async dir => {
    const { cmdFile, pkg, usedCmd } = npmInstall(dir, { bin: { claude: "cli.js" } });
    // Empty arguments switch Claude Code's own tools off. The model name is
    // free text: nothing in it may be run, filled in or redirected.
    const args = [
      "-p",
      "--tools", "",
      "--setting-sources", "",
      "--system-prompt-file", path.join(dir, "system.txt"),
      "--model", 'a&b|c>d^e "quoted" %PATH% 100% & echo x>"' + path.join(dir, "made-by-shell") + '"',
      "--resume", "line\nbreak",
      "--dir", `${dir}\\`,
    ];
    const cmd = claudeCommand(cmdFile, args);
    assert.equal(cmd.file, process.execPath, "started with Node itself");
    assert.deepEqual(cmd.args, [path.join(pkg, "cli.js"), ...args]);
    assert.ok(!("options" in cmd), "no special way of passing the arguments");
    assert.deepEqual(JSON.parse(await run(cmd)), args);
    assert.ok(!fs.existsSync(usedCmd), "the .cmd file was not run");
    assert.ok(!fs.existsSync(path.join(dir, "made-by-shell")), "nothing in the model name was run");
    assert.ok(!fs.existsSync(path.join(dir, "d^e")) && !fs.existsSync("d^e"), "nothing was redirected");
  })
);

test("claude.cmd: other shapes of the package", { skip: !win }, () =>
  inTempDir(async dir => {
    // "bin" as one name, a .cjs file, and the layout of node_modules\.bin.
    const one = npmInstall(path.join(dir, "one"), { bin: "start.cjs", local: true });
    const cmd = claudeCommand(one.cmdFile, ["--tools", ""]);
    assert.deepEqual(cmd, { file: process.execPath, args: [path.join(one.pkg, "start.cjs"), "--tools", ""] });
    assert.deepEqual(JSON.parse(await run(cmd)), ["--tools", ""]);

    // A package that brings the program itself: that is started as it is.
    const two = npmInstall(path.join(dir, "two"), { bin: { claude: "bin/claude.exe" } });
    assert.deepEqual(claudeCommand(two.cmdFile, ["-p"]), { file: path.join(two.pkg, "bin", "claude.exe"), args: ["-p"] });
  })
);

test("claude.cmd without a program that can be started says what to do", { skip: !win }, () =>
  inTempDir(dir => {
    const message = /can't be started from here\. Enter the path to claude\.exe/;
    // No package beside it.
    assert.throws(() => claudeCommand(npmInstall(path.join(dir, "a")).cmdFile, ["-p"]), message);
    // Nothing we can start, or a file outside the package.
    assert.throws(() => claudeCommand(npmInstall(path.join(dir, "b"), { bin: { claude: "claude.cmd" } }).cmdFile, ["-p"]), message);
    assert.throws(() => claudeCommand(npmInstall(path.join(dir, "c"), { bin: "../../outside.js" }).cmdFile, ["-p"]), message);
    assert.throws(() => claudeCommand(npmInstall(path.join(dir, "d"), { bin: {} }).cmdFile, ["-p"]), message);
  })
);
