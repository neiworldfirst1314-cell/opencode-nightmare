#!/usr/bin/env node
// agents-quota-subtree.test.mjs — pure-function coverage for the three
// modules added for the 2.5.1 lane:
//
//   src/agents-injection.ts — render the live registry into <Agents> and
//                             replace the OMO hard-coded block.
//   src/subtree-usage.ts    — sum a session plus every descendant session.
//   src/quota-live.ts       — normalize `{baseURL}/usage` payloads and read
//                             provider targets out of opencode.json.
//
// No host, no RPC, no network: transpile each module and call it directly.
//
// Run: node scripts/agents-quota-subtree.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const OUT = path.join(os.tmpdir(), "opencode", "nightmare-agents-quota-test")
const require = createRequire(path.join(REPO, "package.json"))
const ts = require("typescript")

function transpile(file, outName) {
  const source = fs.readFileSync(path.join(REPO, "src", file), "utf8")
  const result = ts.transpileModule(source, {
    fileName: file,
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
    throw new Error(`${file} transpile failed:\n${text}`)
  }
  fs.writeFileSync(path.join(OUT, outName), result.outputText)
}

function compile() {
  fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  fs.mkdirSync(OUT, { recursive: true })
  transpile("agents-injection.ts", "agents-injection.mjs")
  transpile("subtree-usage.ts", "subtree-usage.mjs")
  transpile("quota-live.ts", "quota-live.mjs")
}

const load = (name) => import(pathToFileURL(path.join(OUT, name)).href)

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

async function main() {
  compile()
  const agentsMod = await load("agents-injection.mjs")
  const subtreeMod = await load("subtree-usage.mjs")
  const quotaMod = await load("quota-live.mjs")

  // ------------------------------------------------------------ agents
  await test("renderAgentsSection lists only delegatable agents, self excluded", () => {
    const section = agentsMod.renderAgentsSection([
      { name: "orchestrator", description: "entry", mode: "primary" },
      { name: "explorer", description: "  Fast   codebase   search.  ", mode: "subagent" },
      { name: "oracle", description: "Strategy advisor", mode: "all" },
      { name: "hidden-one", description: "x", mode: "subagent", hidden: true },
      { name: "self-agent", description: "me", mode: "subagent" },
      { name: "", description: "no name", mode: "subagent" },
    ], { self: "self-agent" })
    assert.match(section, /^<Agents>/)
    assert.match(section, /<\/Agents>$/)
    assert.match(section, /`explorer` — Fast codebase search\./)
    assert.match(section, /`oracle` — Strategy advisor/)
    assert.doesNotMatch(section, /orchestrator/)
    assert.doesNotMatch(section, /hidden-one/)
    assert.doesNotMatch(section, /self-agent/)
    assert.doesNotMatch(section, /no name/)
  })

  await test("renderAgentsSection caps the list and the description", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      name: `a${i}`,
      description: "d".repeat(500),
      mode: "subagent",
    }))
    const section = agentsMod.renderAgentsSection(many, { maxAgents: 3, maxDescription: 20 })
    assert.equal((section.match(/^- `/gm) ?? []).length, 3)
    assert.ok(section.includes("…"), "long description must be clipped with an ellipsis")
    assert.ok(!section.includes("d".repeat(21)))
  })

  await test("renderAgentsSection returns empty when nothing is delegatable", () => {
    assert.equal(agentsMod.renderAgentsSection([{ name: "solo", mode: "primary" }]), "")
    assert.equal(agentsMod.renderAgentsSection([]), "")
  })

  await test("replaceAgentsSection swaps an OMO-shaped block only", () => {
    const omo = "<Role>You are Orchestrator</Role>\n\n<Agents>\n- @explorer — recon\n- @oracle — advice\n</Agents>\n\n<Workflow>x</Workflow>"
    const next = agentsMod.replaceAgentsSection(omo, "<Agents>\n- `explorer` — live\n</Agents>")
    assert.ok(next)
    assert.match(next, /- `explorer` — live/)
    assert.doesNotMatch(next, /@explorer/)
    assert.match(next, /<Workflow>x<\/Workflow>/, "text outside the block is untouched")
    assert.match(next, /<Role>You are Orchestrator<\/Role>/)
  })

  await test("replaceAgentsSection accepts OMO's bare @name lines (no bullet)", () => {
    const bare = "<Agents>\n@explorer — recon\n@oracle — advice\n</Agents>"
    const next = agentsMod.replaceAgentsSection(bare, "<Agents>\n- `explorer` — live\n</Agents>")
    assert.ok(next)
    assert.match(next, /`explorer` — live/)
    assert.doesNotMatch(next, /@explorer/)
  })

  await test("replaceAgentsSection ignores an unrelated <Agents> mention", () => {
    const text = "Use the <Agents> tag somewhere in prose."
    assert.equal(agentsMod.replaceAgentsSection(text, "<Agents>\n- `x`\n</Agents>"), null)
    assert.equal(agentsMod.replaceAgentsSection("no blocks here", "<Agents>\n- `x`\n</Agents>"), null)
  })

  await test("injectAgentsSection replaces when present, appends otherwise", () => {
    const section = "<Agents>\n- `explorer` — live\n</Agents>"
    const replaceSystem = [{ type: "text", text: "<Agents>\n- @explorer — old\n</Agents>" }]
    const replaced = agentsMod.injectAgentsSection(replaceSystem, [], { section })
    assert.deepEqual(replaced, { replaced: 1, appended: false })
    assert.match(replaceSystem[0].text, /`explorer` — live/)

    const appendSystem = [{ type: "text", text: "plain prompt" }]
    const appended = agentsMod.injectAgentsSection(appendSystem, [], { section })
    assert.deepEqual(appended, { replaced: 0, appended: true })
    assert.equal(appendSystem.length, 2)
    assert.equal(appendSystem[1].text, section)

    const emptySystem = []
    const none = agentsMod.injectAgentsSection(emptySystem, [], { section: "" })
    assert.deepEqual(none, { replaced: 0, appended: false })
    assert.equal(emptySystem.length, 0)
  })

  // ----------------------------------------------------------- subtree
  await test("subtreeUsage sums root plus every descendant", () => {
    const sessions = [
      { id: "root", parentID: null, tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 100, write: 2 } }, cost: 0.5 },
      { id: "child-a", parentID: "root", tokens: { input: 7, output: 3 }, cost: 0.25 },
      { id: "child-b", parentID: "root", tokens: { input: 1 }, cost: 0.05 },
      { id: "grand", parentID: "child-a", tokens: { output: 100 }, cost: 1 },
      { id: "unrelated", parentID: "other", tokens: { input: 9999 }, cost: 99 },
    ]
    const totals = subtreeMod.subtreeUsage("root", sessions)
    assert.equal(totals.tokens, 118 + 10 + 1 + 100)
    assert.equal(totals.sessions, 4)
    assert.ok(Math.abs(totals.usd - 1.8) < 1e-9)
    assert.equal(totals.childTokens, 10 + 1 + 100)
    assert.ok(Math.abs(totals.childUsd - 1.3) < 1e-9)
  })

  await test("subtreeUsage includeRoot:false skips the root's own spend", () => {
    const sessions = [
      { id: "root", tokens: { input: 10 }, cost: 1 },
      { id: "child", parentID: "root", tokens: { input: 5 }, cost: 0.5 },
    ]
    const totals = subtreeMod.subtreeUsage("root", sessions, { includeRoot: false })
    assert.equal(totals.tokens, 5)
    assert.equal(totals.sessions, 1)
    assert.equal(totals.childTokens, 5)
  })

  await test("subtreeUsage survives a parent cycle and unknown roots", () => {
    const cyclic = [
      { id: "a", parentID: "b", tokens: { input: 1 } },
      { id: "b", parentID: "a", tokens: { input: 2 } },
      { id: "c", parentID: "b", tokens: { input: 4 } },
    ]
    const totals = subtreeMod.subtreeUsage("a", cyclic)
    assert.equal(totals.tokens, 7)
    assert.equal(totals.sessions, 3)
    assert.deepEqual(subtreeMod.subtreeUsage("ghost", cyclic), {
      tokens: 0,
      usd: 0,
      sessions: 0,
      childTokens: 0,
      childUsd: 0,
    })
  })

  await test("subtreeUsage treats missing token fields as no measurement", () => {
    const sessions = [{ id: "root" }, { id: "child", parentID: "root", tokens: null, cost: null }]
    const totals = subtreeMod.subtreeUsage("root", sessions)
    assert.equal(totals.tokens, 0)
    assert.equal(totals.usd, 0)
    assert.equal(totals.sessions, 2)
  })

  // ------------------------------------------------------------- quota
  await test("providersFromConfig keeps only providers with baseURL + apiKey", () => {
    const targets = quotaMod.providersFromConfig({
      provider: {
        daseinai: { options: { baseURL: "https://api.daseinai.xyz/v1/", apiKey: "sk-x" } },
        nokey: { options: { baseURL: "https://x.test/v1" } },
        nourl: { options: { apiKey: "sk-y" } },
        bad: { options: { baseURL: "file:///etc/passwd", apiKey: "sk-z" } },
        empty: {},
      },
    })
    assert.equal(targets.length, 1)
    assert.equal(targets[0].providerId, "daseinai")
    assert.equal(targets[0].baseURL, "https://api.daseinai.xyz/v1")
    assert.equal(targets[0].apiKey, "sk-x")
  })

  await test("normalizeUsagePayload reads the DaseinAI /usage shape", () => {
    const provider = quotaMod.normalizeUsagePayload("daseinai", {
      isValid: true,
      mode: "unrestricted",
      planName: "Plus 订阅组",
      unit: "USD",
      remaining: 31.5483906,
      subscription: {
        weekly_limit_usd: 100,
        weekly_usage_usd: 68.4516094,
        monthly_limit_usd: null,
        monthly_usage_usd: 254.81,
        weekly_window_start: "2026-12-05T23:43:09Z",
      },
      usage: { today: { total_tokens: 10046151, actual_cost: 20.7811869, requests: 93 } },
    }, "2026-12-12T00:00:00Z")
    assert.equal(provider.ok, true)
    assert.equal(provider.remaining, 31.5483906)
    assert.equal(provider.unit, "USD")
    assert.equal(provider.plan, "Plus 订阅组")
    assert.equal(provider.valid, true)
    assert.deepEqual(provider.weekly, { used: 68.4516094, limit: 100, resetAt: "2026-12-05T23:43:09Z" })
    assert.equal(provider.monthly.used, 254.81)
    assert.equal(provider.monthly.limit, undefined)
    assert.deepEqual(provider.today, { tokens: 10046151, cost: 20.7811869, requests: 93 })
  })

  await test("normalizeUsagePayload prefers balance when both are present", () => {
    const provider = quotaMod.normalizeUsagePayload("claude", { balance: 209.05, remaining: 200 }, "t")
    assert.equal(provider.balance, 209.05)
    assert.equal(provider.remaining, 200)
  })

  await test("normalizeUsagePayload refuses a payload with no usable fields", () => {
    const provider = quotaMod.normalizeUsagePayload("x", { isValid: true, mode: "unrestricted" }, "t")
    assert.equal(provider.ok, false)
    assert.match(provider.error, /no balance\/quota fields/)
    assert.equal(quotaMod.normalizeUsagePayload("x", null, "t").ok, false)
  })

  await test("normalizeUsagePayload never emits undefined keys (RPC JSON safety)", () => {
    const provider = quotaMod.normalizeUsagePayload("x", {
      remaining: 1,
      subscription: { weekly_usage_usd: 5, weekly_limit_usd: 10 },
      usage: { today: { total_tokens: 7 } },
    }, "t")
    // An explicit `undefined` property is not a JSON value; the RPC schema
    // rejects the whole reply with "Expected JSON value at [live]".
    assert.deepEqual(Object.keys(provider.weekly).sort(), ["limit", "used"])
    assert.deepEqual(Object.keys(provider.today), ["tokens"])
    assert.deepEqual(Object.keys(provider).sort(), ["fetchedAt", "ok", "providerId", "remaining", "today", "weekly"])
    const encoded = JSON.parse(JSON.stringify(provider))
    assert.equal(encoded.weekly.resetAt, undefined)
  })

  await test("redactLiveError strips API keys and long tokens", () => {
    const redacted = quotaMod.redactLiveError("failed with sk-abcdef1234567890 and Bearer abcdefghijklmnopqrstuvwxyz")
    assert.doesNotMatch(redacted, /sk-abcdef1234567890/)
    assert.doesNotMatch(redacted, /Bearer abcdefghijklmnopqrstuvwxyz/)
    assert.ok(redacted.length <= 240)
  })

  await test("fetchLiveQuota marks an unreachable provider as unavailable", async () => {
    const out = await quotaMod.fetchLiveQuota(
      [{ providerId: "dead", baseURL: "http://127.0.0.1:1/v1", apiKey: "sk-dead" }],
      { timeoutMs: 800 },
    )
    assert.equal(out.length, 1)
    assert.equal(out[0].providerId, "dead")
    assert.equal(out[0].ok, false)
    assert.equal(typeof out[0].error, "string")
    assert.doesNotMatch(out[0].error, /sk-dead/)
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exitCode = 1
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err))
  process.exitCode = 1
})
