#!/usr/bin/env node
// usage-regression.test.mjs — focused fixture test for the authoritative
// host usage path (OpenCode v2.0.26).
//
// What it proves with mocks/fixtures (no OpenCode instance, no network, no DB):
//  1. history  : a host cumulative snapshot (session.get) is visible before any
//                new live event, and reaches the sidebar/status + budget.
//  2. live     : session.usage.updated style snapshots replace (not add).
//  3. duplicate: re-delivering/re-reading the same cumulative value cannot
//                double count (host snapshot vs legacy counters never mixed).
//  4. missing  : no host token object = "unknown" (known:false, `—`), which is
//                NOT the same as a measured 0; unknown never kills the gate.
//  5. budget   : host totals gate soft/hard, estimate fallback is labelled
//                "est.", and v2 tool-output text is never added as usage.
//  6. visible copy: budget texts / snapshot fields used by the TUI say
//                host|est.|unknown explicitly (no fake 0, no bare COST).
//
// Run: node scripts/usage-regression.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const OUT = path.join(os.tmpdir(), "opencode", "nightmare-usage-test")
const INSTANCE = path.join(os.tmpdir(), "opencode", "nightmare-test-instance")
const require = createRequire(path.join(REPO, "package.json"))
const ts = require("typescript")

// ---------------------------------------------------------------- harness

// Windows: `fs.symlinkSync(..., "dir")` needs Developer Mode/admin. Junctions
// need no extra privilege, so prefer one there and retry the other type on a
// privilege error. node_modules is never copied (too large), so a double
// failure carries an actionable message instead.
const LINK_PRIVILEGE_CODES = new Set(["EPERM", "EACCES", "UNKNOWN"])

function linkNodeModules(src, dest) {
  const preferred = process.platform === "win32" ? "junction" : "dir"
  const fallback = preferred === "junction" ? "dir" : "junction"
  try {
    fs.symlinkSync(src, dest, preferred)
  } catch (first) {
    if (!LINK_PRIVILEGE_CODES.has(first && first.code)) throw first
    try {
      fs.symlinkSync(src, dest, fallback)
    } catch (second) {
      const err = new Error(
        `cannot link node_modules: ${dest} -> ${src}\n` +
          `  ${preferred}: ${first.code || first.message}\n` +
          `  ${fallback}: ${second.code || second.message}\n` +
          "  Windows: enable Developer Mode (Settings > System > For developers), " +
          "run as admin, or use WSL. node_modules is not copied (too large).",
      )
      err.cause = second
      throw err
    }
  }
}

/** Remove a link without ever walking into its target (a junction to the repo
 *  must not be recursed), so the following rm can safely clear OUT. */
function unlinkDirLink(link) {
  let st
  try {
    st = fs.lstatSync(link)
  } catch {
    return // nothing there
  }
  if (!st.isSymbolicLink()) return // real dir: recursive rm owns it
  try {
    fs.unlinkSync(link)
  } catch (e) {
    if (process.platform !== "win32") throw e
    fs.rmdirSync(link) // junction / dir symlink: removes the link, not the target
  }
}

function resetOut(dir) {
  unlinkDirLink(path.join(dir, "node_modules"))
  // maxRetries/retryDelay absorb transient Windows locks from an earlier run.
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  fs.mkdirSync(dir, { recursive: true })
}

function compile() {
  resetOut(OUT)
  // Compiled JS lives outside the repo; link node_modules so bare imports
  // (@opencode/*) resolve exactly like the real plugin load.
  linkNodeModules(path.join(REPO, "node_modules"), path.join(OUT, "node_modules"))
  const roots = ["src/index.ts", "src/settings-rpc.ts", "src/usage.ts", "src/budget.ts"].map((f) =>
    path.join(REPO, f),
  )
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    outDir: OUT,
    rootDir: path.join(REPO, "src"),
    strict: true,
    skipLibCheck: true,
    types: ["node"],
    esModuleInterop: true,
    noEmit: false,
  }
  const program = ts.createProgram(roots, options)
  const diagnostics = ts.getPreEmitDiagnostics(program)
  if (diagnostics.length > 0) {
    for (const d of diagnostics.slice(0, 10)) {
      console.error(ts.flattenDiagnosticMessageText(d.messageText, "\n"))
    }
    throw new Error(`typecheck failed with ${diagnostics.length} diagnostic(s)`)
  }
  const emit = program.emit()
  if (emit.emitSkipped) throw new Error("emit skipped")
}

const load = (rel) => import(pathToFileURL(path.join(OUT, rel)).href)

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(err && err.stack ? err.stack : String(err))
  }
}

const BUCKETS = (input, output, reasoning, read, write) => ({
  input,
  output,
  reasoning,
  cache: { read, write },
})

async function main() {
  compile()
  const usage = await load("usage.js")
  const budget = await load("budget.js")
  const rpc = await load("settings-rpc.js")
  const index = await load("index.js")

  // ---------------------------------------------------------------- fixtures

  await test("normalize/total uses the quota buckets (input/output/reasoning/cache r+w)", () => {
    const b = usage.normalizeTokenBuckets(BUCKETS(10, 5, 2, 100, 7))
    assert.deepEqual(b, BUCKETS(10, 5, 2, 100, 7))
    assert.equal(usage.totalTokenBuckets(b), 124)
  })

  await test("history: host cumulative snapshot is authoritative before any event", () => {
    usage.recordHostUsage("ses_hist", 0.25, BUCKETS(1000, 200, 50, 3000, 100))
    const auth = usage.getAuthoritativeUsage("ses_hist")
    assert.equal(auth.tokens, 4350)
    assert.equal(auth.usd, 0.25)
    assert.equal(auth.source, "host")
    assert.equal(auth.known, true)
  })

  await test("live/repeat: recording the same cumulative value never adds up", () => {
    usage.recordHostUsage("ses_hist", 0.25, BUCKETS(1000, 200, 50, 3000, 100))
    usage.recordHostUsage("ses_hist", 0.25, BUCKETS(1000, 200, 50, 3000, 100))
    assert.equal(usage.getAuthoritativeUsage("ses_hist").tokens, 4350)
    usage.recordHostUsage("ses_hist", 0.4, BUCKETS(1500, 300, 50, 3000, 100))
    assert.equal(usage.getAuthoritativeUsage("ses_hist").tokens, 4950)
  })

  await test("no double count: host snapshot wins over legacy counters, never summed", () => {
    usage.recordUsage("ses_hist", 999, 1)
    const auth = usage.getAuthoritativeUsage("ses_hist")
    assert.equal(auth.tokens, 4950)
    assert.equal(auth.source, "host")
    // The fallback counter itself only counts what was recorded into it.
    assert.equal(usage.getUsageStats("ses_hist").tokens, 999)
  })

  await test("missing data is unknown (not 0); a host-reported zero is known 0", () => {
    const unknown = usage.getAuthoritativeUsage("ses_unknown")
    assert.equal(unknown.known, false)
    assert.equal(unknown.source, "none")
    assert.equal(unknown.tokens, 0)

    // A payload without a token object must NOT become a known zero.
    assert.equal(usage.recordHostUsage("ses_absent", 0.5, undefined), null)
    assert.equal(usage.getHostUsage("ses_absent"), null)

    usage.recordHostUsage("ses_zero", 0, BUCKETS(0, 0, 0, 0, 0))
    const zero = usage.getAuthoritativeUsage("ses_zero")
    assert.equal(zero.known, true)
    assert.equal(zero.source, "host")
    assert.equal(zero.tokens, 0)
    assert.equal(usage.getHostUsage("ses_zero") !== null, true)
    assert.equal(usage.getHostUsage("ses_unknown"), null)
  })

  await test("partial/garbage host buckets clamp per field (missing ≠ NaN)", () => {
    usage.recordHostUsage("ses_partial", 0.1, { input: "7", output: -3, reasoning: "x", cache: { read: null, write: 2 } })
    assert.deepEqual(usage.getHostUsage("ses_partial").tokens, BUCKETS(7, 0, 0, 0, 2))
    assert.equal(usage.getAuthoritativeUsage("ses_partial").tokens, 9)
  })

  // ---------------------------------------------------------------- budget copy/gate

  await test("budget soft copy: host totals, reference-only wording", () => {
    const st = budget.checkSoft({ limit: 5000, unit: "tokens" }, "ses_hist")
    assert.equal(st.exceeded, false)
    assert.equal(st.source, "host")
    assert.match(st.text, /host tokens used=4950\/5000/)
    assert.match(st.text, /reference only/)
  })

  await test("budget hard gate: host totals block, copy names the host source", () => {
    const st = budget.checkHard({ limit: 4000, unit: "tokens" }, "ses_hist")
    assert.equal(st.exceeded, true)
    assert.equal(st.killed, true)
    assert.equal(st.source, "host")
    assert.match(st.text, /host tokens used=4950\/4000/)
    assert.match(st.text, /task terminated/)
    assert.equal(budget.isKilled("ses_hist"), true)
  })

  await test("unknown usage does not kill and never pretends used=0", () => {
    const st = budget.checkHard({ limit: 10, unit: "tokens" }, "ses_gate_unknown")
    assert.equal(st.exceeded, false)
    assert.equal(st.known, false)
    assert.match(st.text, /tokens used unknown/)
    assert.match(st.text, /no host usage data yet/)
    assert.doesNotMatch(st.text, /used=0/)
    assert.equal(budget.isKilled("ses_gate_unknown"), false)
  })

  await test("estimate fallback is labelled est. and is replaced (not summed) by host totals", () => {
    usage.recordUsage("ses_est", 123, 0.01)
    const before = budget.checkSoft({ limit: 100, unit: "tokens" }, "ses_est")
    assert.equal(before.exceeded, true)
    assert.equal(before.source, "estimate")
    assert.match(before.text, /est\. tokens used=123/)
    assert.doesNotMatch(before.text, /host tokens/)

    usage.recordHostUsage("ses_est", 0.02, BUCKETS(10, 0, 0, 0, 0))
    const after = budget.checkSoft({ limit: 100, unit: "tokens" }, "ses_est")
    assert.equal(after.exceeded, false)
    assert.equal(after.used, 10)
    assert.equal(after.source, "host")
  })

  await test("usd unit uses host cost", () => {
    const st = budget.checkHard({ limit: 0.25, unit: "usd" }, "ses_hist")
    assert.equal(st.exceeded, true)
    assert.equal(st.source, "host")
    assert.match(st.text, /host usd used=0\.4/)
  })

  // ---------------------------------------------------------------- /budget-refresh
  await test("budget refresh baseline restarts consumption and clears the kill marker", () => {
    assert.equal(budget.isKilled("ses_hist"), true)
    const reset = usage.resetUsage("ses_hist")
    assert.equal(reset.baseline.tokens, 4950)
    budget.clearKilled("ses_hist")
    assert.equal(budget.isKilled("ses_hist"), false)

    const after = budget.checkHard({ limit: 4000, unit: "tokens" }, "ses_hist")
    assert.equal(after.exceeded, false)
    assert.equal(after.killed, false)
    assert.equal(after.used, 0)
    // Host is still the source; the baseline is subtracted, not faked.
    assert.equal(after.source, "host")
  })

  await test("budget refresh keeps configured limits and counts only the post-reset delta", () => {
    usage.recordHostUsage("ses_reset_delta", 0.4, BUCKETS(800, 200, 0, 0, 0))
    usage.resetUsage("ses_reset_delta")
    const before = budget.checkHard({ limit: 150, unit: "tokens" }, "ses_reset_delta")
    assert.equal(before.exceeded, false)
    assert.equal(before.limit, 150)

    usage.recordHostUsage("ses_reset_delta", 0.5, BUCKETS(1000, 300, 0, 0, 0))
    const mid = budget.checkHard({ limit: 150, unit: "tokens" }, "ses_reset_delta")
    assert.equal(mid.used, 300) // (1000+300) - 1000 baseline
    assert.equal(mid.exceeded, true)
    assert.equal(mid.text.includes("hard budget exceeded"), true)
  })

  await test("budget refresh baseline applies to usd as well", () => {
    usage.recordHostUsage("ses_reset_usd", 1.2, BUCKETS(10, 0, 0, 0, 0))
    usage.resetUsage("ses_reset_usd")
    const after = budget.checkHard({ limit: 0.5, unit: "usd" }, "ses_reset_usd")
    assert.equal(after.used, 0)
    assert.equal(after.exceeded, false)
  })

  // ---------------------------------------------------------------- status snapshot (TUI input)

  await test("status snapshot exposes host total/buckets + budget source for the sidebar", () => {
    usage.recordHostUsage("ses_snap", 0.75, BUCKETS(1000, 200, 50, 3000, 100))
    const snap = rpc.buildStatusSnapshot({
      sessionID: "ses_snap",
      soft: { limit: 1000, unit: "tokens" },
      hard: { limit: 100000, unit: "tokens" },
      warnAt: 0.7,
      forceAt: 0.9,
      action: "ask",
    })
    assert.equal(snap.cumulative.total, 4350)
    assert.equal(snap.cumulative.cost, 0.75)
    assert.deepEqual(snap.cumulative.tokens, BUCKETS(1000, 200, 50, 3000, 100))
    assert.equal(snap.usage.tokens, 4350)
    assert.equal(snap.usage.source, "host")
    assert.equal(snap.usage.known, true)
    assert.equal(snap.budget.soft.used, 4350)
    assert.equal(snap.budget.soft.source, "host")
    assert.equal(snap.budget.soft.known, true)
    assert.equal(snap.budget.soft.exceeded, true)
    assert.equal(snap.budget.hard.exceeded, false)
  })

  await test("recordCumulativeUsage (server event bridge) replaces, never accumulates", () => {
    rpc.recordCumulativeUsage("ses_snap", 0.9, BUCKETS(2000, 200, 50, 3000, 100))
    const host = usage.getHostUsage("ses_snap")
    assert.equal(usage.totalTokenBuckets(host.tokens), 5350)
    assert.equal(host.cost, 0.9)
  })

  await test("status snapshot for an unknown session: cumulative null, known false", () => {
    const snap = rpc.buildStatusSnapshot({
      sessionID: "ses_snap_unknown",
      soft: { limit: 1000, unit: "tokens" },
      hard: { limit: 2000, unit: "tokens" },
      warnAt: 0.7,
      forceAt: 0.9,
      action: "ask",
    })
    assert.equal(snap.cumulative, null)
    assert.equal(snap.usage.known, false)
    assert.equal(snap.usage.source, "none")
    assert.equal(snap.budget.soft.known, false)
    assert.equal(snap.budget.hard.exceeded, false)
  })

  // ---------------------------------------------------------------- index wiring (mock host)

  const configPath = path.join(os.tmpdir(), "opencode", `nightmare-usage-test-${process.pid}.json`)
  const sessionStatePath = path.join(
    os.tmpdir(),
    "opencode",
    `nightmare-usage-sessions-${process.pid}.json`,
  )
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      budget: {
        soft: { limit: 100, unit: "tokens" },
        hard: { limit: 200, unit: "tokens" },
      },
    }),
  )
  process.env.NIGHTMARE_CONFIG = configPath
  process.env.NIGHTMARE_SESSION_STATE = sessionStatePath

  await test("no budget uses both factory limits, legacy warning remains non-blocking", async () => {
    const saved = fs.readFileSync(configPath)
    try {
      fs.writeFileSync(configPath, '{"autoRun":false}')
      assert.deepEqual((await index.loadConfig()).budget, index.DEFAULT_CONFIG.budget)
      fs.writeFileSync(configPath, '{"budget":{"limit":25,"onExceeded":"warn"}}')
      assert.equal((await index.loadConfig()).budget.hard.limit, Number.MAX_SAFE_INTEGER)
    } finally { fs.writeFileSync(configPath, saved) }
  })
  await test("config writes keep independent changes and refuse to overwrite invalid files", async () => {
    const saved = fs.readFileSync(configPath)
    try {
      await Promise.all([index.persistConfigPatch({autoRun:false}), index.persistConfigPatch({persona:"test"})])
      const config = JSON.parse(fs.readFileSync(configPath, "utf8"))
      assert.equal(config.autoRun, false)
      assert.equal(config.persona, "test")
      assert.equal(config.budget.hard.limit, 200)
      if (process.platform !== "win32") assert.equal(fs.statSync(configPath).mode & 0o777, 0o600)
      fs.writeFileSync(configPath, "{")
      await assert.rejects(index.persistConfigPatch({autoRun:true}))
      assert.equal(fs.readFileSync(configPath, "utf8"), "{")
    } finally { fs.writeFileSync(configPath, saved) }
  })

  const info = {
    ses_live: { cost: 0.5, tokens: BUCKETS(100, 50, 0, 0, 0) },
  }
  const makeHost = (withSessionGet) => ({
    ...(withSessionGet
      ? {
          session: {
            get: async ({ sessionID }) => {
              if (info[sessionID]) return info[sessionID]
              throw new Error(`session not found: ${sessionID}`)
            },
            generate: async () => ({ text: "{}" }),
            context: async () => [],
          },
        }
      : {
          session: {
            generate: async () => ({ text: "{}" }),
            context: async () => [],
          },
        }),
    tool: { hook: async () => {}, transform: async () => {}, reload: async () => {} },
    event: { subscribe: async function* () {} },
    rpc: { register: async () => ({ dispose: async () => {} }) },
  })

  try {
    const built = await index.buildNightmare(makeHost(true), INSTANCE)

    await test("status.get hydrates existing history from host session.get", async () => {
      const reply = await built.rpcHandlers["status.get"]({ sessionID: "ses_live" })
      assert.equal(reply.ok, true)
      assert.equal(reply.status.cumulative.total, 150)
      assert.equal(reply.status.usage.source, "host")
      assert.equal(reply.status.budget.soft.used, 150)
      assert.equal(reply.status.budget.soft.exceeded, true)
      assert.equal(reply.status.budget.hard.exceeded, false)
    })

    await test("before-gate uses host totals; tool output text is never counted as usage", async () => {
      // Not exceeded yet (150 < 200 hard).
      await built.onEvent({ event: { type: "tool.execute.before", properties: { sessionID: "ses_live", tool: "bash" } } })
      // A 40k-char tool output used to add ~10k estimated tokens. It must not
      // move the counter at all on a host with session.get.
      await built.onEvent({
        event: {
          type: "tool.execute.after",
          properties: { sessionID: "ses_live", tool: "bash", output: "x".repeat(40000), result: "x".repeat(40000) },
        },
      })
      assert.equal(usage.getUsageStats("ses_live").tokens, 0)
      assert.equal(usage.getAuthoritativeUsage("ses_live").tokens, 150)
      assert.equal(budget.isKilled("ses_live"), false)

      // Live turn finishes: host cumulative jumps past the hard limit.
      info.ses_live = { cost: 0.7, tokens: BUCKETS(180, 80, 0, 0, 0) }
      await built.syncHostUsage("ses_live", true)
      await assert.rejects(
        built.onEvent({ event: { type: "tool.execute.before", properties: { sessionID: "ses_live", tool: "bash" } } }),
        /hard budget exceeded \(host tokens used=260\/200\)/,
      )
    })

    await test("missing host token object stays unknown and never fabricates a 0", async () => {
      info.ses_missing = { cost: 1 } // no tokens field
      const reply = await built.rpcHandlers["status.get"]({ sessionID: "ses_missing" })
      assert.equal(reply.status.cumulative, null)
      assert.equal(reply.status.usage.known, false)
      assert.equal(reply.status.budget.hard.known, false)
      assert.equal(reply.status.budget.hard.exceeded, false)
      // Gate stays open for unmeasured sessions.
      await built.onEvent({ event: { type: "tool.execute.before", properties: { sessionID: "ses_missing", tool: "bash" } } })
    })

    await test("host without session.get keeps the documented est. fallback", async () => {
      const legacy = await index.buildNightmare(makeHost(false), INSTANCE)
      await legacy.onEvent({
        event: {
          type: "tool.execute.after",
          properties: { sessionID: "ses_legacy", tool: "bash", output: "y".repeat(4000), result: "y".repeat(4000) },
        },
      })
      assert.equal(usage.getUsageStats("ses_legacy").tokens, 1000)
      const st = legacy.rpcHandlers["status.get"]
      const reply = await st({ sessionID: "ses_legacy" })
      assert.equal(reply.status.usage.source, "estimate")
      assert.equal(reply.status.cumulative, null)
      assert.match(budget.checkSoft({ limit: 100000, unit: "tokens" }, "ses_legacy").text, /est\. tokens used=1000/)
    })

    await test("exact numeric tool-event fields are still accepted as fallback data", async () => {
      const found = usage.extractUsageFromEvent({ tokens: 42, cost: 0.01 })
      assert.deepEqual(found, { tokens: 42, usd: 0.01, estimated: false, unknown: false })
      const textOnly = usage.extractUsageFromEvent({ output: "abcd" })
      assert.equal(textOnly.estimated, true)
      assert.equal(textOnly.tokens, 1)
    })
  await test("per-model usage aggregates by provider/model and sorts by total", () => {
    const msgs = [
      { type: "assistant", model: { providerID: "p", id: "m1" }, tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 2, write: 3 } }, cost: 0.5 },
      { type: "assistant", model: { providerID: "p", id: "m2" }, tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.25 },
      { type: "assistant", model: { providerID: "p", id: "m1" }, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.1 },
      { type: "user", text: "ignored" },
      { type: "assistant", model: { providerID: "", id: "x" } },
    ]
    const rows = usage.aggregateModelUsage(msgs)
    assert.equal(rows.length, 2)
    assert.equal(rows[0].modelID, "m2")
    assert.equal(rows[0].total, 100)
    assert.equal(rows[0].usd, 0.25)
    const m1 = rows.find((r) => r.modelID === "m1")
    assert.equal(m1.messages, 2)
    assert.equal(m1.total, 10 + 5 + 1 + 2 + 3 + 1 + 1)
    assert.ok(Math.abs(m1.usd - 0.6) < 1e-9)
    assert.deepEqual(usage.aggregateModelUsage("nope"), [])
    assert.deepEqual(usage.aggregateModelUsage(null), [])
  })

  await test("status snapshot carries per-model rows; unknown scan is empty + source none", () => {
    const base = {
      sessionID: "ses_models",
      soft: { limit: 1000, unit: "tokens" },
      hard: { limit: 2000, unit: "tokens" },
      warnAt: 0.7,
      forceAt: 0.9,
      action: "ask",
    }
    const one = { providerID: "p", modelID: "m", tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, total: 1, usd: 0.1, messages: 1 }
    const snap = rpc.buildStatusSnapshot({ ...base, models: [one], modelsSource: "host", modelsAt: 123 })
    assert.equal(snap.models.length, 1)
    assert.equal(snap.models[0].modelID, "m")
    assert.equal(snap.modelsSource, "host")
    assert.equal(snap.modelsAt, 123)
    const empty = rpc.buildStatusSnapshot(base)
    assert.deepEqual(empty.models, [])
    assert.equal(empty.modelsSource, "none")
    assert.equal(empty.modelsAt, null)
  })

  await test("settings patch validates mirrorModel + orchestratorPersona (refuse, never truncate)", () => {
    const ctx = { warnAt: 0.7, forceAt: 0.9, action: "ask" }
    const okPatch = rpc.validateSettingsPatch(
      { mirrorModel: " opencode-go/deepseek-v4.1-flash ", orchestratorPersona: "  只对 Orchestrator  " },
      ctx,
    )
    assert.equal(okPatch.mirrorModel, "opencode-go/deepseek-v4.1-flash")
    assert.equal(okPatch.orchestratorPersona, "只对 Orchestrator")
    const cleared = rpc.validateSettingsPatch({ mirrorModel: "" }, ctx)
    assert.equal(cleared.mirrorModel, null)
    const bad = rpc.validateSettingsPatch(
      { mirrorModel: "no-slash", orchestratorPersona: "x".repeat(4001) },
      ctx,
    )
    assert.equal(bad.mirrorModel, undefined)
    assert.equal(bad.orchestratorPersona, undefined)
    assert.equal(bad.rejected.length, 2)
  })

  await test("denylist scope: file-content tools are not scanned, shell tools still are", () => {
    const danger = "rm" + " -rf /"
    // write-style tool: content mentioning a dangerous command must pass.
    assert.equal(index.matchDenyReason(index.extractCommandText({ content: danger, path: "docs/x.md" }, "write")), null)
    assert.equal(index.matchDenyReason(index.extractCommandText({ content: danger }, "nightmare_repo_write")), null)
    // shell-style tool: the same text must be refused.
    assert.ok(index.matchDenyReason(index.extractCommandText({ command: danger }, "bash")))
    // unknown tool name stays conservative.
    assert.ok(index.matchDenyReason(index.extractCommandText({ text: danger })))
  })

  await test("denylist rm variants: quoted/braced home, trailing slash, split flags", () => {
    const blocked = [
      "rm -rf /",
      "rm -rf /*",
      "rm -rf -- /",
      'rm -rf "/"',
      "rm -rf ~",
      "rm -rf ~/",
      'rm -rf "$HOME"',
      'rm -rf "$HOME"/',
      "rm -rf ${HOME}",
      "rm -rf $HOME/",
      "rm -rf //",
      "rm -rf /./",
      "rm -r -f /",
      "rm -f -r /",
      "rm --recursive --force /",
      "sudo rm -rf /",
    ]
    for (const c of blocked) assert.ok(index.matchDenyReason(c), `expected block: ${c}`)

    const allowed = [
      "rm -rf ./dist",
      "rm -rf /tmp/cache",
      "rm -rf ~/project/tmp",
      "rm -f build.log",
      "ls ~/",
    ]
    for (const c of allowed) assert.equal(index.matchDenyReason(c), null, `expected pass: ${c}`)
  })

  // ---------------------------------------------------------------- persistence + invisible intake
  await test("settings.set with scope=global persists to the config file (survives reload)", async () => {
    const res = await built.rpcHandlers["settings.set"]({
      scope: "global",
      budgetSoft: { limit: 1234, unit: "tokens" },
      budgetHard: { limit: 4321, unit: "tokens" },
      context: { warnAt: 0.55, forceAt: 0.85, action: "compact" },
      subagentConcurrency: 3,
      disabledTools: ["question", "bash"],
    })
    assert.equal(res.ok, true)
    assert.equal(res.scope, "global")
    assert.equal(res.persisted, true)
    assert.ok(res.applied.includes("budget") && res.applied.includes("context"))
    assert.ok(res.applied.includes("subagentConcurrency"))
    assert.ok(res.applied.includes("disabledTools"))

    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"))
    assert.equal(raw.budget.soft.limit, 1234)
    assert.equal(raw.budget.hard.limit, 4321)
    assert.equal(raw.context.warnAt, 0.55)
    assert.equal(raw.context.action, "compact")
    assert.equal(raw.subagentConcurrency, 3)
    assert.deepEqual(raw.disabledTools, ["question", "bash"])

    // A reconnect = fresh loadConfig(); it must NOT be factory defaults.
    const reloaded = await index.loadConfig()
    assert.equal(reloaded.budget.soft.limit, 1234)
    assert.equal(reloaded.budget.hard.limit, 4321)
    assert.equal(reloaded.context.warnAt, 0.55)
    assert.equal(reloaded.context.forceAt, 0.85)
    assert.equal(reloaded.context.action, "compact")
    assert.equal(reloaded.subagentConcurrency, 3)
    assert.deepEqual(reloaded.disabledTools, ["question", "bash"])
  })

  await test("session settings are per-session and never persist to the config file", async () => {
    const fileBefore = fs.readFileSync(configPath, "utf8")
    const res = await built.rpcHandlers["settings.set"]({
      scope: "session",
      sessionID: "ses_a",
      budgetHard: { limit: 9999, unit: "tokens" },
      disabledTools: [],
    })
    assert.equal(res.ok, true)
    assert.equal(res.scope, "session")
    assert.equal(res.persisted, false)
    assert.equal(res.configPath, configPath)

    const sA = await built.rpcHandlers["settings.get"]({ sessionID: "ses_a", scope: "session" })
    const sB = await built.rpcHandlers["settings.get"]({ sessionID: "ses_b", scope: "session" })
    const glob = await built.rpcHandlers["settings.get"]({ scope: "global" })
    assert.equal(sA.snapshot.budget.hard.limit, 9999)
    assert.deepEqual(sA.snapshot.disabledTools, [])
    // A different/new session still sees the global defaults.
    assert.equal(sB.snapshot.budget.hard.limit, 4321)
    assert.deepEqual(sB.snapshot.disabledTools, ["question", "bash"])
    // Global snapshot ignores the session overlay.
    assert.equal(glob.snapshot.budget.hard.limit, 4321)
    assert.equal(fs.readFileSync(configPath, "utf8"), fileBefore)
  })

  await test("session settings and the off switch survive a rebuild (state file)", async () => {
    const before = await built.rpcHandlers["settings.get"]({
      sessionID: "ses_a",
      scope: "session",
    })
    assert.equal(before.snapshot.budget.hard.limit, 9999)

    const off = await built.rpcHandlers["session.set"]({
      sessionID: "ses_off",
      disabled: true,
    })
    assert.equal(off.disabled, true)

    const rebuilt = await index.buildNightmare(makeHost(true), INSTANCE)
    const after = await rebuilt.rpcHandlers["settings.get"]({
      sessionID: "ses_a",
      scope: "session",
    })
    assert.equal(after.snapshot.budget.hard.limit, 9999)
    assert.deepEqual(after.snapshot.disabledTools, [])
    assert.equal(index.isSessionDisabled("ses_off"), true)
    // New sessions still inherit the global defaults.
    const fresh = await rebuilt.rpcHandlers["settings.get"]({
      sessionID: "ses_fresh",
      scope: "session",
    })
    assert.equal(fresh.snapshot.budget.hard.limit, 4321)
  })

  await test("disabledTools: question is blocked by default and the list is user-editable", () => {
    assert.deepEqual(index.DEFAULT_CONFIG.disabledTools, ["question"])
    const ctx = { warnAt: 0.7, forceAt: 0.9, action: "ask" }
    assert.deepEqual(rpc.validateSettingsPatch({ disabledTools: [] }, ctx).disabledTools, [])
    assert.deepEqual(
      rpc.validateSettingsPatch({ disabledTools: [" question ", "question", "bash"] }, ctx).disabledTools,
      ["question", "bash"],
    )
    const bad = rpc.validateSettingsPatch({ disabledTools: ["a b"] }, ctx)
    assert.equal(bad.disabledTools, undefined)
    assert.equal(bad.rejected.length, 1)
    const notArray = rpc.validateSettingsPatch({ disabledTools: "question" }, ctx)
    assert.equal(notArray.disabledTools, undefined)
  })

  await test("subagent concurrency is a running cap (1..5), not a total cap", () => {
    const ctx = { warnAt: 0.7, forceAt: 0.9, action: "ask" }
    for (const n of [1, 2, 5]) {
      const ok = rpc.validateSettingsPatch({ subagentConcurrency: n }, ctx)
      assert.equal(ok.subagentConcurrency, n)
      assert.equal(ok.rejected.length, 0)
    }
    for (const bad of [0, 6, 2.5, -1]) {
      const v = rpc.validateSettingsPatch({ subagentConcurrency: bad }, ctx)
      assert.equal(v.subagentConcurrency, undefined)
      assert.equal(v.rejected.length, 1)
      assert.match(v.rejected[0], /1\.\.5/)
    }
  })

  await test("auto-run intake is injected into system context, never into visible prompt text", async () => {
    const hooks = {}
    const host2 = {
      session: {
        generate: async () => ({ text: "{}" }),
        context: async () => [],
        hook: async (name, cb) => { hooks[name] = cb },
      },
      tool: { hook: async () => {}, transform: async () => {}, reload: async () => {} },
      event: { subscribe: async function* () {} },
      rpc: { register: async () => ({ dispose: async () => {} }) },
    }
    const b2 = await index.buildNightmare(host2, path.join(os.tmpdir(), "opencode", "nightmare-run-inject"))
    await index.attachSessionHooks(host2, b2)
    assert.equal(b2.beginAutoRun("ses_inject"), true)

    const prompt = { text: "用户原文不要被改" }
    await hooks.prompt({ sessionID: "ses_inject", prompt })
    assert.equal(prompt.text, "用户原文不要被改")

    const system = []
    await hooks.context({ sessionID: "ses_inject", agent: "orchestrator", system })
    const joined = system.map((p) => p.text).join("\n")
    assert.match(joined, /run_nightmare 接收提示/)
    assert.match(joined, /at most 3 subagents may RUN at the same time/)
    assert.match(joined, /total number of subagents.*unlimited/)

    // one-shot: the next request must not repeat the intake (the concurrency
    // rule is intentionally present on every orchestrator request)
    const system2 = []
    await hooks.context({ sessionID: "ses_inject", agent: "orchestrator", system: system2 })
    const joined2 = system2.map((p) => p.text).join("\n")
    assert.doesNotMatch(joined2, /run_nightmare 接收提示/)
    assert.match(joined2, /concurrency limit/)
  })

  await test("auto-run intake is re-armed by each new user prompt until accept", async () => {
    const hooks = {}
    const host3 = {
      session: {
        generate: async () => ({ text: "{}" }),
        context: async () => [],
        hook: async (name, cb) => { hooks[name] = cb },
      },
      tool: { hook: async () => {}, transform: async () => {}, reload: async () => {} },
      event: { subscribe: async function* () {} },
      rpc: { register: async () => ({ dispose: async () => {} }) },
    }
    const b3 = await index.buildNightmare(host3, path.join(os.tmpdir(), "opencode", "nightmare-run-rearm"))
    await index.attachSessionHooks(host3, b3)
    assert.equal(b3.beginAutoRun("ses_rearm"), true)

    // Turn 1 is a greeting: the intake is delivered once, then a later internal
    // request in the SAME turn must not repeat it.
    await hooks.prompt({ sessionID: "ses_rearm", prompt: { text: "你好" } })
    const s1 = []
    await hooks.context({ sessionID: "ses_rearm", agent: "orchestrator", system: s1 })
    assert.match(s1.map((p) => p.text).join("\n"), /run_nightmare 接收提示/)
    const s1b = []
    await hooks.context({ sessionID: "ses_rearm", agent: "orchestrator", system: s1b })
    assert.doesNotMatch(s1b.map((p) => p.text).join("\n"), /run_nightmare 接收提示/)

    // Turn 2 is a NEW user prompt while the run is still `forked`: re-armed, so
    // the real requirement still receives the accept guidance.
    await hooks.prompt({ sessionID: "ses_rearm", prompt: { text: "帮我做个页面" } })
    const s2 = []
    await hooks.context({ sessionID: "ses_rearm", agent: "orchestrator", system: s2 })
    assert.match(s2.map((p) => p.text).join("\n"), /run_nightmare 接收提示/)
  })

  await test("context guidance reaches the model via system context (ask = model chooses)", async () => {
    const hooks = {}
    const host4 = {
      session: {
        generate: async () => ({ text: "{}" }),
        context: async () => [],
        hook: async (name, cb) => { hooks[name] = cb },
      },
      tool: { hook: async () => {}, transform: async () => {}, reload: async () => {} },
      event: { subscribe: async function* () {} },
      rpc: { register: async () => ({ dispose: async () => {} }) },
    }
    const b4 = await index.buildNightmare(host4, path.join(os.tmpdir(), "opencode", "nightmare-ctx-guidance"))
    await index.attachSessionHooks(host4, b4)

    // Earlier suites rewrote the shared config file; pin this session's
    // thresholds explicitly so the case is self-contained (action:"ask").
    await b4.rpcHandlers["settings.set"]({
      scope: "session",
      sessionID: "ses_ctx",
      context: { warnAt: 0.7, forceAt: 0.9, action: "ask" },
    })
    await b4.rpcHandlers["settings.set"]({
      scope: "session",
      sessionID: "ses_ctx2",
      context: { warnAt: 0.7, forceAt: 0.9, action: "ask" },
    })

    // No ratio reported yet → nothing invented.
    const s0 = []
    await hooks.context({ sessionID: "ses_ctx", agent: "worker", system: s0 })
    assert.equal(s0.length, 0)

    // force tier with action:"ask" → the model is told to choose.
    await b4.onEvent({
      event: { type: "tool.execute.before", properties: { sessionID: "ses_ctx", tool: "read", contextRatio: 0.95 } },
    })
    const s1 = []
    await hooks.context({ sessionID: "ses_ctx", agent: "worker", system: s1 })
    const j1 = s1.map((p) => p.text).join("\n")
    assert.match(j1, /past the force threshold/)
    assert.match(j1, /run \/compact/)

    // warn tier is injected once per crossing, then stays quiet.
    await b4.onEvent({
      event: { type: "tool.execute.before", properties: { sessionID: "ses_ctx2", tool: "read", contextRatio: 0.75 } },
    })
    const w1 = []
    await hooks.context({ sessionID: "ses_ctx2", agent: "worker", system: w1 })
    assert.match(w1.map((p) => p.text).join("\n"), /Narrow the scope now/)
    const w2 = []
    await hooks.context({ sessionID: "ses_ctx2", agent: "worker", system: w2 })
    assert.doesNotMatch(w2.map((p) => p.text).join("\n"), /Narrow the scope now/)
  })

  await test("agents injection replaces the foreign <Agents> block with the live registry", async () => {
    const hooks = {}
    const host5 = {
      agent: {
        list: async () => [
          { name: "orchestrator", mode: "primary", description: "entry point" },
          { name: "explorer", mode: "subagent", description: "fast recon" },
          { name: "oracle", mode: "all", description: "strategy advice" },
        ],
      },
      session: {
        generate: async () => ({ text: "{}" }),
        context: async () => [],
        hook: async (name, cb) => { hooks[name] = cb },
      },
      tool: { hook: async () => {}, transform: async () => {}, reload: async () => {} },
      event: { subscribe: async function* () {} },
      rpc: { register: async () => ({ dispose: async () => {} }) },
    }
    const b5 = await index.buildNightmare(host5, path.join(os.tmpdir(), "opencode", "nightmare-agents-inject"))
    await index.attachSessionHooks(host5, b5)

    const system = [{ type: "text", text: "You are Orchestrator.\n\n<Agents>\n- @explorer — old\n- @oracle — old\n</Agents>\n" }]
    await hooks.context({ sessionID: "ses_agents_inject", agent: "orchestrator", system })
    const text = system.map((p) => p.text).join("\n")
    assert.match(text, /`explorer` — fast recon/)
    assert.match(text, /`oracle` — strategy advice/)
    assert.doesNotMatch(text, /@explorer/)
    assert.doesNotMatch(text, /`orchestrator`/, "the agent we inject for is never listed as a target")

    // Subagents must NOT receive the delegation list: fixer/explorer cannot
    // delegate, and telling them otherwise invites refused calls.
    const subSystem = []
    await hooks.context({ sessionID: "ses_agents_inject", agent: "explorer", system: subSystem })
    const subText = subSystem.map((p) => p.text).join("\n")
    assert.doesNotMatch(subText, /Delegation targets available/)
  })

  await test("delegated child-session usage counts toward the parent budget row", async () => {
    const host6 = {
      session: {
        get: async ({ sessionID }) => {
          if (sessionID === "ses_parent_budget") return { cost: 0.1, tokens: BUCKETS(100, 0, 0, 0, 0) }
          throw new Error(`session not found: ${sessionID}`)
        },
        list: async () => ({
          data: [
            { id: "ses_parent_budget", parentID: null, tokens: BUCKETS(100, 0, 0, 0, 0), cost: 0.1 },
            { id: "ses_child_budget", parentID: "ses_parent_budget", tokens: BUCKETS(50, 0, 0, 0, 0), cost: 0.05 },
          ],
        }),
        generate: async () => ({ text: "{}" }),
        context: async () => [],
      },
      tool: { hook: async () => {}, transform: async () => {}, reload: async () => {} },
      event: { subscribe: async function* () {} },
      rpc: { register: async () => ({ dispose: async () => {} }) },
    }
    const b6 = await index.buildNightmare(host6, path.join(os.tmpdir(), "opencode", "nightmare-subtree-budget"))
    await b6.rpcHandlers["settings.set"]({
      scope: "session",
      sessionID: "ses_parent_budget",
      budgetSoft: { limit: 100000, unit: "tokens" },
      budgetHard: { limit: 200000, unit: "tokens" },
    })
    await b6.onEvent({
      event: { type: "tool.execute.before", properties: { sessionID: "ses_parent_budget", tool: "read" } },
    })
    const reply = await b6.rpcHandlers["status.get"]({ sessionID: "ses_parent_budget" })
    assert.equal(reply.ok, true)
    assert.equal(reply.status.usage.tokens, 150, "parent 100 + delegated child 50")
    assert.equal(reply.status.cumulative.total, 100, "cumulative stays the host's own snapshot")
    assert.equal(reply.status.subtree.tokens, 50)
  })

  await test("budget.reset clears the delegated subtree and survives a re-sync", async () => {
    const host7 = {
      session: {
        get: async ({ sessionID } = {}) => {
          if (sessionID === "ses_reset_sub") return { cost: 0.1, tokens: BUCKETS(100, 0, 0, 0, 0) }
          throw new Error(`session not found: ${sessionID}`)
        },
        list: async () => ({
          data: [
            { id: "ses_reset_sub", parentID: null, tokens: BUCKETS(100, 0, 0, 0, 0), cost: 0.1 },
            { id: "ses_reset_child", parentID: "ses_reset_sub", tokens: BUCKETS(50, 0, 0, 0, 0), cost: 0.05 },
          ],
        }),
        generate: async () => ({ text: "{}" }),
        context: async () => [],
      },
      tool: { hook: async () => {}, transform: async () => {}, reload: async () => {} },
      event: { subscribe: async function* () {} },
      rpc: { register: async () => ({ dispose: async () => {} }) },
    }
    const b7 = await index.buildNightmare(host7, path.join(os.tmpdir(), "opencode", "nightmare-budget-reset"))
    await b7.rpcHandlers["settings.set"]({
      scope: "session",
      sessionID: "ses_reset_sub",
      budgetSoft: { limit: 100000, unit: "tokens" },
      budgetHard: { limit: 200000, unit: "tokens" },
    })
    await b7.onEvent({
      event: { type: "tool.execute.before", properties: { sessionID: "ses_reset_sub", tool: "read" } },
    })
    const before = await b7.rpcHandlers["status.get"]({ sessionID: "ses_reset_sub" })
    assert.equal(before.status.usage.tokens, 150, "parent 100 + child 50 before the reset")

    const reset = await b7.rpcHandlers["budget.reset"]({ sessionID: "ses_reset_sub" })
    assert.equal(reset.ok, true)
    assert.equal(reset.used.tokens, 0, "reset response reports zero, not the pre-reset total")

    const after = await b7.rpcHandlers["status.get"]({ sessionID: "ses_reset_sub" })
    assert.equal(after.status.usage.tokens, 0)
    assert.equal(after.status.subtree.tokens, 0, "the delegated subtree was reset too")

    // A later tool call re-syncs host + subtree; the baseline must hold.
    await b7.onEvent({
      event: { type: "tool.execute.before", properties: { sessionID: "ses_reset_sub", tool: "read" } },
    })
    const again = await b7.rpcHandlers["status.get"]({ sessionID: "ses_reset_sub" })
    assert.equal(again.status.usage.tokens, 0, "the reset must not snap back on the next sync")
  })

  // ------------------------------------------------- first attach accounting

  const attachHost = (sessionID, childID, created, state) => {
    const row = (id, parentID, tokens, cost) => ({
      id, parentID, tokens: BUCKETS(tokens, 0, 0, 0, 0), cost,
    })
    return {
      session: {
        get: async ({ sessionID: sid } = {}) => {
          if (sid !== sessionID) throw new Error(`session not found: ${sid}`)
          const info = { cost: state.parentUsd, tokens: BUCKETS(state.parent, 0, 0, 0, 0) }
          const createdAt = state.created !== undefined ? state.created : created
          if (createdAt !== undefined) info.time = { created: createdAt }
          return info
        },
        list: async () => ({
          data: [
            row(sessionID, null, state.parent, state.parentUsd),
            ...(childID ? [row(childID, sessionID, state.child, state.childUsd)] : []),
          ],
        }),
        generate: async () => ({ text: "{}" }),
        context: async () => [],
      },
      tool: { hook: async () => {}, transform: async () => {}, reload: async () => {} },
      event: { subscribe: async function* () {} },
      rpc: { register: async () => ({ dispose: async () => {} }) },
    }
  }

  await test("first attach: pre-plugin host+child history is baselined once, deltas still count", async () => {
    const sid = "ses_hist_attach"
    const state = { parent: 100, parentUsd: 0.1, child: 50, childUsd: 0.05 }
    const host8 = attachHost(sid, "ses_hist_attach_child", Date.now() - 60_000, state)
    const b8 = await index.buildNightmare(host8, path.join(os.tmpdir(), "opencode", "nightmare-first-attach"))

    await b8.syncHostUsage(sid, true)
    await b8.syncSubtreeUsage(sid, true)
    const first = await b8.rpcHandlers["status.get"]({ sessionID: sid })
    assert.equal(first.status.usage.tokens, 0, "pre-plugin host history is not charged")
    assert.equal(first.status.cumulative.total, 100, "the host snapshot itself stays visible")
    assert.equal(usage.getSubtreeUsage(sid).tokens, 50, "historical child usage is measured, not lost")
    assert.equal(first.status.subtree.tokens, 0, "historical child usage is baselined too")

    const persisted = JSON.parse(fs.readFileSync(sessionStatePath, "utf8"))
    const seeded = persisted.sessions[sid].usageBaseline
    assert.equal(seeded.tokens, 100, "own host history is persisted as the baseline")
    assert.equal(seeded.subtreeTokens, 50, "historical child usage is baselined too")

    // Real post-attach spend still counts: parent +60, child +20.
    state.parent = 160
    state.parentUsd = 0.16
    state.child = 70
    state.childUsd = 0.07
    await b8.syncHostUsage(sid, true)
    await b8.syncSubtreeUsage(sid, true)
    const delta = await b8.rpcHandlers["status.get"]({ sessionID: sid })
    assert.equal(delta.status.usage.tokens, 80, "only post-attach parent + child deltas count")
    assert.equal(delta.status.subtree.tokens, 20, "post-attach child delta is charged")

    // Reload: persisted baseline is restored, never re-seeded to the larger total.
    state.parent = 200
    state.parentUsd = 0.2
    state.child = 90
    state.childUsd = 0.09
    const b8b = await index.buildNightmare(host8, path.join(os.tmpdir(), "opencode", "nightmare-first-attach-2"))
    await b8b.syncHostUsage(sid, true)
    await b8b.syncSubtreeUsage(sid, true)
    const reloaded = await b8b.rpcHandlers["status.get"]({ sessionID: sid })
    assert.equal(reloaded.status.usage.tokens, 140, "reload keeps the original baseline")
    const persistedAfter = JSON.parse(fs.readFileSync(sessionStatePath, "utf8"))
    assert.equal(persistedAfter.sessions[sid].usageBaseline.tokens, 100, "reload never resets the tracked baseline")
    assert.equal(persistedAfter.sessions[sid].usageBaseline.subtreeTokens, 50)
  })

  await test("setUsageBaseline restores explicit zero child totals over a stale nonzero one", () => {
    const sid = "ses_child_baseline_zero"
    usage.setUsageBaseline(sid, 10, 0.1, 5, 0.05)
    assert.equal(usage.getSubtreeBaseline(sid).tokens, 5)
    usage.setUsageBaseline(sid, 10, 0.1, 0, 0)
    assert.deepEqual(usage.getSubtreeBaseline(sid), { tokens: 0, usd: 0 })
  })

  await test("first attach: new sessions keep usage; legacy hosts without time keep counting", async () => {
    const newState = {
      parent: 40, parentUsd: 0.04, child: 0, childUsd: 0,
      created: Date.now() + 60_000,
    }
    const hostNew = attachHost("ses_new_attach", null, undefined, newState)
    const bn = await index.buildNightmare(hostNew, path.join(os.tmpdir(), "opencode", "nightmare-new-attach"))
    await bn.syncHostUsage("ses_new_attach", true)
    const fresh = await bn.rpcHandlers["status.get"]({ sessionID: "ses_new_attach" })
    assert.equal(fresh.status.usage.tokens, 40, "a session created after plugin start keeps its usage")
    const persistedNew = JSON.parse(fs.readFileSync(sessionStatePath, "utf8"))
    assert.equal(persistedNew.sessions["ses_new_attach"].usageBaseline.tokens, 0, "new sessions persist a zero baseline")
    assert.equal(persistedNew.sessions["ses_new_attach"].usageBaseline.subtreeTokens, 0)

    // On reload the session now predates the new plugin start; the zero
    // baseline must still make all of its accumulated spend count.
    newState.created = Date.now() - 1
    newState.parent = 90
    newState.parentUsd = 0.09
    const bn2 = await index.buildNightmare(hostNew, path.join(os.tmpdir(), "opencode", "nightmare-new-attach-2"))
    await bn2.syncHostUsage("ses_new_attach", true)
    await bn2.syncSubtreeUsage("ses_new_attach", true)
    const reloadedNew = await bn2.rpcHandlers["status.get"]({ sessionID: "ses_new_attach" })
    assert.equal(reloadedNew.status.usage.tokens, 90, "zero baseline keeps reload from forgiving new-session spend")

    const legacyState = { parent: 70, parentUsd: 0.07, child: 25, childUsd: 0.025 }
    const hostLegacy = attachHost("ses_legacy_attach", "ses_legacy_attach_child", undefined, legacyState)
    const bl = await index.buildNightmare(hostLegacy, path.join(os.tmpdir(), "opencode", "nightmare-legacy-attach"))
    await bl.syncHostUsage("ses_legacy_attach", true)
    await bl.syncSubtreeUsage("ses_legacy_attach", true)
    const legacy = await bl.rpcHandlers["status.get"]({ sessionID: "ses_legacy_attach" })
    assert.equal(legacy.status.usage.tokens, 95, "legacy host without time.created still counts host + children")
    const persistedLegacy = JSON.parse(fs.readFileSync(sessionStatePath, "utf8"))
    assert.equal(persistedLegacy.sessions["ses_legacy_attach"]?.usageBaseline, undefined)
  })

  await test("assesser rework ceiling follows settings RPC (global + per-session)", async () => {
    const b = await index.buildNightmare(makeHost(true), INSTANCE)
    const major = [{ id: "f1", severity: "major", detail: "boom" }]

    const seeded = await b.tools.nightmare_assess.execute({ findings: major }, { sessionID: "ses_ceiling_a" })
    assert.equal(seeded.fix?.maxRounds, 2, "factory default is 2")

    const g = await b.rpcHandlers["settings.set"]({ scope: "global", maxFixRounds: 5 })
    assert.equal(g.ok, true)
    assert.ok(g.applied.includes("maxFixRounds"), JSON.stringify(g.applied))
    const afterGlobal = await b.tools.nightmare_assess.execute({ findings: major }, { sessionID: "ses_ceiling_a" })
    assert.equal(afterGlobal.fix?.maxRounds, 5, "dynamic tool must pick up the global change")

    await b.rpcHandlers["settings.set"]({ scope: "session", sessionID: "ses_ceiling_b", maxFixRounds: 1 })
    const sessionScoped = await b.tools.nightmare_assess.execute({ findings: major }, { sessionID: "ses_ceiling_b" })
    const untouched = await b.tools.nightmare_assess.execute({ findings: major }, { sessionID: "ses_ceiling_c" })
    assert.equal(sessionScoped.fix?.maxRounds, 1)
    assert.equal(untouched.fix?.maxRounds, 5, "session override must not leak")

    const atCeiling = await b.tools.nightmare_assess.execute(
      { findings: major, fixRoundsUsed: 5 },
      { sessionID: "ses_ceiling_a" },
    )
    assert.equal(atCeiling.fix, undefined, "no fix task once the ceiling is reached")
    assert.match(atCeiling.note, /已达返工上限 5\/5/)

    const zero = await b.rpcHandlers["settings.set"]({ scope: "session", sessionID: "ses_ceiling_d", maxFixRounds: 0 })
    assert.ok(zero.applied.includes("maxFixRounds"))
    const never = await b.tools.nightmare_assess.execute({ findings: major }, { sessionID: "ses_ceiling_d" })
    assert.equal(never.fix, undefined)
    assert.match(never.note, /0\/0/)

    // Restore the shared config so later suites see the documented default.
    await b.rpcHandlers["settings.set"]({ scope: "global", maxFixRounds: 2 })
  })

  await test("assesser stops without rework when the hard budget is exhausted", async () => {
    const b = await index.buildNightmare(makeHost(true), INSTANCE)
    usage.recordUsage("ses_ceiling_broke", 5, 0)
    await b.rpcHandlers["settings.set"]({
      scope: "session",
      sessionID: "ses_ceiling_broke",
      budgetSoft: { limit: 1, unit: "tokens" },
      budgetHard: { limit: 1, unit: "tokens" },
    })
    const v = await b.tools.nightmare_assess.execute(
      { findings: [{ id: "f", severity: "major", detail: "x" }] },
      { sessionID: "ses_ceiling_broke" },
    )
    assert.equal(v.fix, undefined, "exhausted budget must not hand back a fix task")
    assert.match(v.note, /预算不足/)
  })

  await test("global persona persists and is re-seeded on a fresh build", async () => {
    const b2 = await index.buildNightmare(
      {
        session: { generate: async () => ({ text: "{}" }), context: async () => [], hook: async () => {} },
        tool: { hook: async () => {}, transform: async () => {}, reload: async () => {} },
        event: { subscribe: async function* () {} },
        rpc: { register: async () => ({ dispose: async () => {} }) },
      },
      path.join(os.tmpdir(), "opencode", "nightmare-persona"),
    )
    const persona = "你是一个简洁的助手；全局共享。"
    const set = await b2.tools.nightmare_persona_set.execute({ text: persona, scope: "global" }, { sessionID: "ses_p" })
    assert.equal(set.scope, "global")

    const reloaded = await index.loadConfig()
    assert.equal(reloaded.persona, persona)

    const b3 = await index.buildNightmare(
      {
        session: { generate: async () => ({ text: "{}" }), context: async () => [] },
        tool: { hook: async () => {}, transform: async () => {}, reload: async () => {} },
        event: { subscribe: async function* () {} },
        rpc: { register: async () => ({ dispose: async () => {} }) },
      },
      path.join(os.tmpdir(), "opencode", "nightmare-persona-2"),
    )
    const readBack = await b3.tools.nightmare_persona_get.execute({}, { sessionID: "ses_p" })
    assert.equal(readBack, persona)
  })

  } finally {
    delete process.env.NIGHTMARE_CONFIG
    delete process.env.NIGHTMARE_SESSION_STATE
    try {
      fs.rmSync(configPath, { force: true })
      fs.rmSync(sessionStatePath, { force: true })
    } catch {
      /* best-effort cleanup */
    }
    try {
      unlinkDirLink(path.join(OUT, "node_modules"))
      fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      /* best-effort cleanup */
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exitCode = 1
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err))
  process.exitCode = 1
})
