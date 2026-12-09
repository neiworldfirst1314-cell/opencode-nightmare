#!/usr/bin/env node
// session-state-regression.test.mjs — per-session persistence (settings /
// disabled switch / /budget-refresh baseline).
//
// Compiles src/session-state.ts into a temp dir and exercises it against a
// temp state file via NIGHTMARE_SESSION_STATE. No OpenCode instance, no DB.
//
// Covered:
//  1. NIGHTMARE_SESSION_STATE wins; otherwise XDG_STATE_HOME/opencode/nightmare.
//  2. settings + disabled + usageBaseline round-trip through the JSON file.
//  3. disabled:false is stored as false (re-enable survives a restart).
//  4. invalid JSON is treated as empty (never throws).
//  5. LRU cap at 100 sessions keeps the newest records.
//  6. forget removes one session without touching others.
//
// Run: node scripts/session-state-regression.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const OUT = path.join(os.tmpdir(), "opencode", "nightmare-session-state-test")
const require = createRequire(path.join(REPO, "package.json"))
const ts = require("typescript")

fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
fs.mkdirSync(OUT, { recursive: true })
const source = fs.readFileSync(path.join(REPO, "src", "session-state.ts"), "utf8")
const compiled = ts.transpileModule(source, {
  fileName: "session-state.ts",
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
  },
}).outputText
const moduleFile = path.join(OUT, "session-state.mjs")
fs.writeFileSync(moduleFile, compiled)
const state = await import(pathToFileURL(moduleFile).href)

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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "opencode", "nightmare-state-"))
const file = path.join(ROOT, "state", "sessions.json")
const oldEnv = {
  NIGHTMARE_SESSION_STATE: process.env.NIGHTMARE_SESSION_STATE,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME,
}
process.env.NIGHTMARE_SESSION_STATE = file
delete process.env.XDG_STATE_HOME

function readFile() {
  return JSON.parse(fs.readFileSync(file, "utf8"))
}

test("NIGHTMARE_SESSION_STATE overrides the platform state dir", () => {
  assert.equal(state.sessionStatePath(), file)
})

test("settings/disabled/baseline round-trip", () => {
  const ok = state.patchSessionState("ses_1", {
    settings: { budgetHard: { limit: 123, unit: "tokens" }, disabledTools: [] },
    disabled: true,
    usageBaseline: { tokens: 4950, usd: 0.4 },
  })
  assert.equal(ok, true)
  const saved = readFile()
  assert.equal(saved.version, 1)
  assert.equal(saved.sessions.ses_1.disabled, true)
  assert.deepEqual(saved.sessions.ses_1.usageBaseline, { tokens: 4950, usd: 0.4 })
  assert.deepEqual(saved.sessions.ses_1.settings.budgetHard, { limit: 123, unit: "tokens" })
})

test("disabled:false survives (sidebar off/on is durable)", () => {
  state.patchSessionState("ses_2", { disabled: true })
  state.patchSessionState("ses_2", { disabled: false })
  const saved = readFile()
  assert.equal(saved.sessions.ses_2.disabled, false)
})

test("invalid JSON loads as empty instead of throwing", () => {
  fs.writeFileSync(file, "{ not json")
  // Path cache is per file; reload by changing the path briefly.
  const other = path.join(ROOT, "state", "invalid.json")
  process.env.NIGHTMARE_SESSION_STATE = other
  fs.writeFileSync(other, "{ not json")
  const loaded = state.loadSessionState()
  assert.deepEqual(loaded.sessions, {})
  process.env.NIGHTMARE_SESSION_STATE = file
})

test("LRU cap keeps at most 100 newest sessions", () => {
  fs.rmSync(file, { force: true })
  for (let i = 0; i < 105; i++) {
    state.patchSessionState(`ses_cap_${i}`, { disabled: true })
  }
  const saved = readFile()
  const count = Object.keys(saved.sessions).length
  assert.equal(count, 100)
  assert.equal("ses_cap_0" in saved.sessions, false)
  assert.equal("ses_cap_104" in saved.sessions, true)
})

test("forget removes one session and keeps the rest", () => {
  state.patchSessionState("ses_keep", { disabled: true })
  state.patchSessionState("ses_drop", { disabled: true })
  assert.equal(state.forgetSessionState("ses_drop"), true)
  const saved = readFile()
  assert.equal("ses_keep" in saved.sessions, true)
  assert.equal("ses_drop" in saved.sessions, false)
})

test("XDG_STATE_HOME is the fallback when no override is set", () => {
  delete process.env.NIGHTMARE_SESSION_STATE
  process.env.XDG_STATE_HOME = path.join(ROOT, "xdg")
  assert.equal(
    state.sessionStatePath(),
    path.join(ROOT, "xdg", "opencode", "nightmare", "sessions.json"),
  )
})

// restore env
for (const [k, v] of Object.entries(oldEnv)) {
  if (v === undefined) delete process.env[k]
  else process.env[k] = v
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
