#!/usr/bin/env node
// assesser-regression.test.mjs — focused fixture test for the Assesser's
// user-configurable rework ceiling (src/agents/assesser.ts). Pure functions
// only: no host, no RPC, no IO beyond transpiling the module.
//
// Covered:
//  1. default config: maxFixRounds = 2, fix.maxRounds echoes it.
//  2. explicit maxFixRounds: fix.maxRounds follows the configured value.
//  3. fixRoundsUsed >= ceiling → no fix task, honest "已用尽" note.
//  4. maxFixRounds = 0 → never rework, even with major findings.
//  5. clampFixRounds: 0..10 window, non-integers/NaN fall back.
//  6. NIGHTMARE_MAX_FIX_ROUNDS env override, explicit value still wins.
//
// Run: node scripts/assesser-regression.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const OUT = path.join(os.tmpdir(), "opencode", "nightmare-assesser-test")
const require = createRequire(path.join(REPO, "package.json"))
const ts = require("typescript")

function compile() {
  fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  fs.mkdirSync(OUT, { recursive: true })
  const source = fs.readFileSync(path.join(REPO, "src", "agents", "assesser.ts"), "utf8")
  const result = ts.transpileModule(source, {
    fileName: "assesser.ts",
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      esModuleInterop: true,
    },
  })
  const diagnostics = result.diagnostics ?? []
  if (diagnostics.length > 0) {
    const text = diagnostics
      .slice(0, 10)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
      .join("\n")
    throw new Error(`assesser.ts transpile failed:\n${text}`)
  }
  fs.writeFileSync(path.join(OUT, "assesser.mjs"), result.outputText)
}

const load = () => import(pathToFileURL(path.join(OUT, "assesser.mjs")).href)

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (err) {
    failed += 1
    console.log(`FAIL ${name}`)
    console.log(`     ${err && err.message ? err.message : String(err)}`)
  }
}

const majors = [{ id: "a", severity: "major", detail: "broken" }]

async function main() {
  compile()
  const m = await load()

  await test("default ceiling is 2 and fix.maxRounds echoes it", () => {
    const verdict = m.assess({
      findings: majors,
      budgetSufficient: true,
      fixRoundsUsed: 0,
    })
    assert.equal(verdict.pass, false)
    assert.ok(verdict.fix, "expected a fix task")
    assert.equal(verdict.fix.maxRounds, 2)
    assert.ok(verdict.fix.instruction.includes("0/2"), verdict.fix.instruction)
  })

  await test("explicit maxFixRounds is honoured by fix.maxRounds and the note", () => {
    const verdict = m.assess({
      findings: majors,
      budgetSufficient: true,
      fixRoundsUsed: 1,
      config: { refineAfterAccept: false, maxFixRounds: 5 },
    })
    assert.ok(verdict.fix)
    assert.equal(verdict.fix.maxRounds, 5)
    assert.ok(verdict.fix.instruction.includes("1/5"), verdict.fix.instruction)
    assert.ok(verdict.note.includes("上限 5 轮"), verdict.note)
  })

  await test("reaching the ceiling stops without a fix task", () => {
    const verdict = m.assess({
      findings: majors,
      budgetSufficient: true,
      fixRoundsUsed: 2,
      config: { refineAfterAccept: false, maxFixRounds: 2 },
    })
    assert.equal(verdict.pass, false)
    assert.equal(verdict.fix, undefined)
    assert.ok(verdict.note.includes("已达返工上限 2/2"), verdict.note)
  })

  await test("maxFixRounds=0 means never rework, even with major findings", () => {
    const verdict = m.assess({
      findings: majors,
      budgetSufficient: true,
      fixRoundsUsed: 0,
      config: { refineAfterAccept: false, maxFixRounds: 0 },
    })
    assert.equal(verdict.pass, false)
    assert.equal(verdict.fix, undefined)
    assert.ok(verdict.note.includes("0/0"), verdict.note)
  })

  await test("clampFixRounds keeps the 0..10 window and falls back on junk", () => {
    assert.equal(m.clampFixRounds(0), 0)
    assert.equal(m.clampFixRounds(3), 3)
    assert.equal(m.clampFixRounds(99), 10)
    assert.equal(m.clampFixRounds(-4), 0)
    assert.equal(m.clampFixRounds(2.5), 2)
    assert.equal(m.clampFixRounds("4"), 4)
    assert.equal(m.clampFixRounds("nope"), 2)
    assert.equal(m.clampFixRounds(undefined), 2)
    assert.equal(m.clampFixRounds(99, 2), 10)
  })

  await test("env override applies only when the explicit value is absent", () => {
    const prev = process.env.NIGHTMARE_MAX_FIX_ROUNDS
    try {
      process.env.NIGHTMARE_MAX_FIX_ROUNDS = "7"
      assert.equal(m.resolveAssesserConfig().maxFixRounds, 7)
      assert.equal(m.resolveAssesserConfig({ maxFixRounds: 1 }).maxFixRounds, 1)
      process.env.NIGHTMARE_MAX_FIX_ROUNDS = "999"
      assert.equal(m.resolveAssesserConfig().maxFixRounds, 10)
      process.env.NIGHTMARE_MAX_FIX_ROUNDS = "garbage"
      assert.equal(m.resolveAssesserConfig().maxFixRounds, 2)
    } finally {
      if (prev === undefined) delete process.env.NIGHTMARE_MAX_FIX_ROUNDS
      else process.env.NIGHTMARE_MAX_FIX_ROUNDS = prev
    }
  })

  try {
    fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    /* best-effort cleanup */
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exitCode = 1
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err))
  process.exitCode = 1
})
