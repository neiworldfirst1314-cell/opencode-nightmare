#!/usr/bin/env node
// install-regression.test.mjs — focused test for scripts/install.mjs.
//
// Runs the installer in throwaway HOME/XDG_CONFIG_HOME/project directories.
// No OpenCode instance, no network, no writes outside the temp tree.
//
// Covered:
//  1. --help works and mentions --no-register.
//  2. Global install creates opencode.json with the file:// plugin URL.
//  3. Commands/agents are linked or copied into the config dir.
//  4. Re-running is idempotent: one URL, no duplicate entries.
//  5. Existing plugins and // comments survive the config edit.
//  6. --no-register leaves opencode.json untouched.
//  7. --dry-run writes nothing.
//  8. --project uses <cwd>/.opencode + <cwd>/opencode.json.
//  9. A non-JSON config aborts before installing files.
// 10. An already-registered plugin is reported and not rewritten.
// 11. Unknown arguments fail with a non-zero exit code.
//
// Run: node scripts/install-regression.test.mjs
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const INSTALLER = path.join(REPO, "scripts", "install.mjs")
const PLUGIN_URL = pathToFileURL(path.join(REPO, "src")).href.replace(/\/+$/, "")

let passed = 0
let failed = 0
function test(name, fn) {
  try {
    fn()
    console.log(`ok   ${name}`)
    passed++
  } catch (err) {
    console.log(`FAIL ${name}\n     ${err.message}`)
    failed++
  }
}

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "opencode", "nightmare-install-"))
}

function run(args, { cwd, root } = {}) {
  const env = {
    ...process.env,
    HOME: path.join(root, "home"),
    USERPROFILE: path.join(root, "home"),
    XDG_CONFIG_HOME: path.join(root, "config"),
  }
  // Do not inherit a real NIGHTMARE_CONFIG; the installer never reads it, but
  // keep the child environment hermetic for future changes.
  delete env.NIGHTMARE_CONFIG
  return spawnSync(process.execPath, [INSTALLER, ...args], {
    cwd: cwd ?? root,
    env,
    encoding: "utf8",
  })
}

function readJson(file) {
  const text = fs
    .readFileSync(file, "utf8")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/,\s*([}\]])/g, "$1")
  return JSON.parse(text)
}

function globalConfig(root) {
  return path.join(root, "config", "opencode", "opencode.json")
}

function assertInstalled(base, label) {
  for (const rel of [
    "commands/nightmare_session.md",
    "commands/run_nightmare.md",
    "agents/assesser.md",
    "agents/testflight.md",
  ]) {
    assert.ok(fs.existsSync(path.join(base, rel)), `${label}: missing ${rel}`)
  }
}

await test("--help exits 0 and documents --no-register", () => {
  const root = tmpRoot()
  const r = run(["--help"], { root })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /--no-register/)
  assert.match(r.stdout, /opencode\.json/)
})

await test("global install registers the plugin and links commands/agents", () => {
  const root = tmpRoot()
  const r = run([], { root })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /registered plugin:/)
  const cfg = readJson(globalConfig(root))
  assert.ok(Array.isArray(cfg.plugins), "plugins is not an array")
  assert.equal(cfg.plugins.length, 1)
  assert.equal(cfg.plugins[0].replace(/\/+$/, ""), PLUGIN_URL)
  assertInstalled(path.join(root, "config", "opencode"), "global")
})

await test("re-running does not duplicate the plugin or files", () => {
  const root = tmpRoot()
  assert.equal(run([], { root }).status, 0)
  const second = run([], { root })
  assert.equal(second.status, 0, second.stderr)
  assert.match(second.stdout, /plugin already registered/)
  const cfg = readJson(globalConfig(root))
  const matches = cfg.plugins.filter(
    (entry) => String(entry).replace(/\/+$/, "") === PLUGIN_URL,
  )
  assert.equal(matches.length, 1)
})

await test("existing plugins and JSONC comments survive the edit", () => {
  const root = tmpRoot()
  const file = globalConfig(root)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(
    file,
    '{\n  // keep this comment\n  "plugins": ["foo@1"],\n  "theme": "night"\n}\n',
  )
  const r = run([], { root })
  assert.equal(r.status, 0, r.stderr)
  const text = fs.readFileSync(file, "utf8")
  assert.match(text, /keep this comment/)
  assert.match(text, /foo@1/)
  const cfg = readJson(file)
  assert.equal(cfg.theme, "night")
  assert.ok(cfg.plugins.includes("foo@1"))
  assert.ok(cfg.plugins.some((p) => p.replace(/\/+$/, "") === PLUGIN_URL))
})

await test("--no-register leaves the config untouched", () => {
  const root = tmpRoot()
  const file = globalConfig(root)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const before = '{"plugins":["foo"]}\n'
  fs.writeFileSync(file, before)
  const r = run(["--no-register"], { root })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(fs.readFileSync(file, "utf8"), before)
  assertInstalled(path.join(root, "config", "opencode"), "no-register")
})

await test("--dry-run writes nothing", () => {
  const root = tmpRoot()
  const r = run(["--dry-run"], { root })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /would register plugin:/)
  assert.ok(!fs.existsSync(path.join(root, "config")), "dry-run created the config dir")
})

await test("--project installs into <cwd>/.opencode and <cwd>/opencode.json", () => {
  const root = tmpRoot()
  const project = path.join(root, "project")
  fs.mkdirSync(project, { recursive: true })
  const r = run(["--project"], { root, cwd: project })
  assert.equal(r.status, 0, r.stderr)
  assertInstalled(path.join(project, ".opencode"), "project")
  const cfg = readJson(path.join(project, "opencode.json"))
  assert.ok(cfg.plugins.some((p) => p.replace(/\/+$/, "") === PLUGIN_URL))
  assert.ok(!fs.existsSync(globalConfig(root)), "project mode touched the global config")
})

await test("invalid JSON aborts before installing files", () => {
  const root = tmpRoot()
  const file = globalConfig(root)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, "{ this is not json ")
  const r = run([], { root })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /not valid JSON\/JSONC/)
  assert.ok(
    !fs.existsSync(path.join(root, "config", "opencode", "commands")),
    "files were installed despite a bad config",
  )
})

await test("already-registered plugin is not rewritten", () => {
  const root = tmpRoot()
  const file = globalConfig(root)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const before = JSON.stringify({ plugins: [PLUGIN_URL] }, null, 2) + "\n"
  fs.writeFileSync(file, before)
  const r = run([], { root })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /plugin already registered/)
  assert.equal(fs.readFileSync(file, "utf8"), before)
})

await test("unknown arguments fail", () => {
  const root = tmpRoot()
  const r = run(["--nope"], { root })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /unknown argument/)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
