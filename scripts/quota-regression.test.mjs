#!/usr/bin/env node
// quota-regression.test.mjs — focused fixture test for the read-only quota
// cache report (src/quota.ts). No OpenCode instance, no quota plugin runtime,
// no network: fixtures emulate the on-disk shape of
// @slkiser/opencode-quota@5.0.3 under ~/.cache/opencode/quota-provider-state.
//
// Covered:
//  1. resolveQuotaStateDir: env override > XDG_CACHE_HOME > platform cache dir
//     (win32 LOCALAPPDATA/APPDATA, POSIX ~/.cache), all via node:path.
//  2. newest timestamp per providerId wins (numeric and ISO-string timestamps).
//  3. invalid JSON / missing providerId / missing result.entries ignored.
//  4. case-insensitive provider filter + honest no-match message.
//  5. balance/budget/quota rows first; percent + right + value formatting.
//  6. true age is always shown; >6h adds [stale] without hiding the age.
//  7. empty cache dir = honest "run /quota once", never fake zeros.
//  8. missing/unreadable cache dir = honest message, execute never throws.
//  9. json:true stable shape { stateDir, providers }; missing fields omitted.
// 10. real v5 schemas: quantity(decimal+unit) and kind-less percent entries.
// 11. credential-like strings are redacted defensively.
//
// Run: node scripts/quota-regression.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const OUT = path.join(os.tmpdir(), "opencode", "nightmare-quota-test")
const require = createRequire(path.join(REPO, "package.json"))
const ts = require("typescript")

const NOW = Date.now()

function compile() {
  fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  fs.mkdirSync(OUT, { recursive: true })
  // quota.ts re-exports src/quota-rows.ts at runtime (the TUI bundle shares it),
  // so both must be emitted. package.json makes the .js copy ESM.
  fs.writeFileSync(path.join(OUT, "package.json"), JSON.stringify({ type: "module" }))

  const emit = (outName, srcName) => {
    const source = fs.readFileSync(path.join(REPO, "src", srcName), "utf8")
    const result = ts.transpileModule(source, {
      fileName: srcName,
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
      throw new Error(`${srcName} transpile failed:\n${text}`)
    }
    fs.writeFileSync(path.join(OUT, outName), result.outputText)
  }

  emit("quota-rows.js", "quota-rows.ts")
  emit("quota.mjs", "quota.ts")
}

const load = () => import(pathToFileURL(path.join(OUT, "quota.mjs")).href)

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

// ---------------------------------------------------------------- fixtures

function resetDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function writeRaw(dir, name, raw) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), raw)
}

function writeJson(dir, name, value) {
  writeRaw(dir, name, JSON.stringify(value))
}

function cacheRecord(providerId, timestamp, entries) {
  return {
    version: 3,
    packageVersion: "5.0.3",
    providerId,
    timestamp,
    result: { attempted: true, entries, errors: [] },
  }
}

function balanceEntry(name, value, resultType = "balance") {
  return { name, kind: "value", value, accounting: { resultType } }
}

// ---------------------------------------------------------------- main

async function main() {
  compile()
  const quota = await load()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nightmare-quota-test-"))
  const prevEnv = process.env.NIGHTMARE_QUOTA_STATE_DIR
  const useStateDir = (dir) => {
    process.env.NIGHTMARE_QUOTA_STATE_DIR = dir
    return dir
  }
  const tool = quota.createQuotaTool()

  try {
    // 1 ---------------------------------------------------------------- paths
    await test("resolveQuotaStateDir: override > XDG > platform cache (win32/POSIX)", () => {
      const override = path.join(root, "override")
      assert.equal(
        quota.resolveQuotaStateDir({ NIGHTMARE_QUOTA_STATE_DIR: override }, "linux"),
        path.resolve(override),
      )

      const xdg = path.join(root, "xdg")
      assert.equal(
        quota.resolveQuotaStateDir({ XDG_CACHE_HOME: xdg }, "linux"),
        path.join(xdg, "opencode", "quota-provider-state"),
      )

      const home = path.join(root, "home")
      assert.equal(
        quota.resolveQuotaStateDir({ HOME: home }, "linux"),
        path.join(home, ".cache", "opencode", "quota-provider-state"),
      )

      const localAppData = path.join(root, "local")
      assert.equal(
        quota.resolveQuotaStateDir({ LOCALAPPDATA: localAppData }, "win32"),
        path.join(localAppData, "opencode", "quota-provider-state"),
      )

      const appData = path.join(root, "roaming")
      assert.equal(
        quota.resolveQuotaStateDir({ APPDATA: appData }, "win32"),
        path.join(appData, "opencode", "quota-provider-state"),
      )
    })

    // 2 -------------------------------------------------------- newest wins
    await test("readQuotaState: newest timestamp per providerId wins (number or ISO string)", () => {
      const dir = resetDir(path.join(root, "newest"))
      writeJson(
        dir,
        "p-old.json",
        cacheRecord("provider-a", NOW - 3_600_000, [balanceEntry("slot", "OLD")]),
      )
      writeJson(
        dir,
        "p-new.json",
        cacheRecord("provider-a", new Date(NOW - 60_000).toISOString(), [
          balanceEntry("slot", "NEW"),
        ]),
      )

      const state = quota.readQuotaState(dir, { now: NOW })
      assert.equal(state.providers.length, 1)
      assert.equal(state.providers[0].providerId, "provider-a")
      assert.equal(state.providers[0].entries[0].value, "NEW")
      assert.equal(state.providers[0].timestamp, NOW - 60_000)
      assert.equal(state.providers[0].ageMs, 60_000)
    })

    // 3 -------------------------------------------------- invalid files ignored
    await test("readQuotaState: invalid JSON/shape is ignored and counted, not thrown", () => {
      const dir = resetDir(path.join(root, "invalid"))
      writeRaw(dir, "broken.json", "{ not json")
      writeJson(dir, "missing-provider.json", { timestamp: NOW, result: { entries: [] } })
      writeJson(dir, "missing-entries.json", { providerId: "x", timestamp: NOW, result: {} })
      writeRaw(dir, "ignored.txt", "not json")
      writeJson(
        dir,
        "valid.json",
        cacheRecord("provider-ok", NOW, [balanceEntry("ok", "$1.00")]),
      )

      const state = quota.readQuotaState(dir, { now: NOW })
      assert.equal(state.exists, true)
      assert.equal(state.scannedFiles, 4)
      assert.equal(state.skippedFiles, 3)
      assert.deepEqual(
        state.providers.map((p) => p.providerId),
        ["provider-ok"],
      )
    })

    // 4 ------------------------------------------------------ provider filter
    await test("formatQuotaReport: provider filter is case-insensitive; no-match is honest", async () => {
      const dir = useStateDir(resetDir(path.join(root, "filter")))
      writeJson(dir, "alpha.json", cacheRecord("alpha", NOW, [balanceEntry("a", "$1")]))
      writeJson(dir, "beta.json", cacheRecord("beta", NOW, [balanceEntry("b", "$2")]))

      const hit = await tool.execute({ provider: "ALP" })
      assert.ok(hit.includes("Provider: alpha"), hit)
      assert.ok(!hit.includes("Provider: beta"), hit)
      assert.equal(hit.includes("$2"), false)

      const miss = await tool.execute({ provider: "gamma" })
      assert.ok(miss.includes('No quota provider matched "gamma"'), miss)
      assert.ok(miss.includes("alpha, beta"), miss)
      assert.ok(!miss.includes("0.00"), miss)
    })

    // 5 ---------------------------------------------------------- formatting
    await test("format: balance/budget/quota first; percent + right + value rendered", () => {
      const dir = resetDir(path.join(root, "format"))
      const entries = [
        balanceEntry("usage last", "601123566", "usage"),
        balanceEntry("spend last", "$444.66", "spend"),
        {
          name: "Weekly quota",
          group: "Go",
          percentRemaining: 100,
          resetTimeIso: "2026-12-14T00:00:00.000Z",
          accounting: { resultType: "quota" },
        },
        {
          name: "Weekly budget",
          group: "ProviderB",
          kind: "percent",
          percentRemaining: 56.9266375,
          right: "$43.0733625/$100",
          accounting: { resultType: "budget" },
        },
        { name: "Balance", kind: "value", value: "$42.82054873", accounting: { resultType: "balance" } },
      ]
      writeJson(dir, "fmt.json", cacheRecord("fmt", NOW, entries))

      const text = quota.formatQuotaReport(quota.readQuotaState(dir, { now: NOW }))
      const at = (tag) => text.indexOf(`[${tag}]`)
      assert.ok(at("balance") >= 0, text)
      assert.ok(at("budget") >= 0, text)
      assert.ok(at("quota") >= 0, text)
      assert.ok(at("spend") >= 0, text)
      assert.ok(at("usage") >= 0, text)
      assert.ok(at("balance") < at("budget"), text)
      assert.ok(at("budget") < at("quota"), text)
      assert.ok(at("quota") < at("spend"), text)
      assert.ok(at("spend") < at("usage"), text)

      assert.ok(text.includes("56.93% left"), text)
      assert.ok(text.includes("($43.0733625/$100)"), text)
      assert.ok(text.includes("$42.82054873"), text)
      assert.ok(text.includes("resets 2026-12-14T00:00:00.000Z"), text)
    })

    // 6 ---------------------------------------------------------------- stale
    await test("format: always true age; >6h adds [stale] without hiding the age", () => {
      const dir = resetDir(path.join(root, "stale"))
      writeJson(dir, "old.json", cacheRecord("old-provider", NOW - 7 * 3_600_000, [balanceEntry("o", "$1")]))
      writeJson(dir, "fresh.json", cacheRecord("fresh-provider", NOW - 3 * 60_000, [balanceEntry("f", "$2")]))

      const text = quota.formatQuotaReport(quota.readQuotaState(dir, { now: NOW }))
      assert.ok(text.includes("7h ago [stale]"), text)
      assert.ok(text.includes("3m ago"), text)
      assert.equal(text.includes("3m ago [stale]"), false)
    })

    // 7 ---------------------------------------------------------------- empty
    await test("empty cache dir: explicit honest message, no fake zeros", async () => {
      const dir = useStateDir(resetDir(path.join(root, "empty")))
      const text = await tool.execute({})
      assert.ok(text.includes("No quota cache files"), text)
      assert.ok(text.includes("Run /quota once"), text)
      assert.equal(text.includes("0%"), false)
      assert.equal(text.includes("0.00"), false)

      const state = quota.readQuotaState(dir)
      assert.equal(state.exists, true)
      assert.equal(state.scannedFiles, 0)
      assert.deepEqual(state.providers, [])
    })

    // 8 -------------------------------------------------------------- missing
    await test("missing/unreadable cache dir: honest message, execute never throws", async () => {
      const missing = useStateDir(path.join(root, "does-not-exist"))
      const missingText = await tool.execute({})
      assert.ok(missingText.includes("No quota cache directory"), missingText)
      assert.ok(missingText.includes("Run /quota once"), missingText)

      const fileAsDir = path.join(root, "file-as-dir")
      writeRaw(root, "file-as-dir", "not a directory")
      useStateDir(fileAsDir)
      const fileText = await tool.execute({})
      assert.ok(fileText.includes("No quota cache directory"), fileText)
    })

    // 9 ------------------------------------------------------------ json shape
    await test("json:true: stable { stateDir, providers }; missing fields omitted (no fake 0)", async () => {
      const dir = useStateDir(resetDir(path.join(root, "json")))
      writeJson(
        dir,
        "jsonp.json",
        cacheRecord("jsonp", undefined, [
          { name: "No metric", accounting: { resultType: "balance" } },
          { name: "Real zero", percentRemaining: 0, accounting: { resultType: "quota" } },
        ]),
      )

      const parsed = JSON.parse(await tool.execute({ json: true }))
      assert.deepEqual(Object.keys(parsed).sort(), ["providers", "stateDir"])
      assert.equal(parsed.stateDir, dir)
      assert.equal(parsed.providers.length, 1)

      const provider = parsed.providers[0]
      assert.equal(provider.providerId, "jsonp")
      assert.equal(provider.timestamp, null)
      assert.equal(provider.ageMs, null)

      const [noMetric, realZero] = provider.entries
      assert.deepEqual(noMetric, { name: "No metric", resultType: "balance" })
      assert.equal("value" in noMetric, false)
      assert.equal("percentRemaining" in noMetric, false)
      assert.equal(realZero.percentRemaining, 0)

      const text = await tool.execute({})
      assert.ok(text.includes("age unknown"), text)
      assert.ok(text.includes("0% left"), text) // genuine provider-reported zero
      assert.equal(text.includes("No metric:"), false) // no composed 0 for missing fields
    })

    // 10 --------------------------------------------------- real v5 schemas
    await test("real v5 schema: quantity decimal+unit and kind-less percent normalize", async () => {
      const dir = useStateDir(resetDir(path.join(root, "v5")))
      writeJson(
        dir,
        "deepseek.json",
        cacheRecord("deepseek", NOW, [
          {
            kind: "quantity",
            accounting: { resultType: "balance" },
            name: "deepseek-cny-total-balance",
            group: "DeepSeek",
            quantity: { decimal: "36.04", unit: { kind: "currency", code: "CNY" } },
          },
        ]),
      )
      writeJson(
        dir,
        "opencode-go.json",
        cacheRecord("opencode-go", NOW, [
          {
            accounting: { resultType: "quota" },
            name: "[OpenCode Go] Weekly",
            group: "[OpenCode Go]",
            label: "Weekly:",
            percentRemaining: 88,
            resetTimeIso: "2026-12-14T00:00:00.000Z",
          },
        ]),
      )

      const state = quota.readQuotaState(dir, { now: NOW })
      const deepseek = state.providers.find((p) => p.providerId === "deepseek")
      const go = state.providers.find((p) => p.providerId === "opencode-go")
      assert.ok(deepseek && go, "both providers present")
      assert.equal(deepseek.entries[0].value, "36.04 CNY")
      assert.equal(deepseek.entries[0].kind, "quantity")
      assert.equal(deepseek.entries[0].resultType, "balance")
      assert.equal(go.entries[0].kind, "percent")
      assert.equal(go.entries[0].percentRemaining, 88)
      assert.equal(go.entries[0].value, undefined)

      const text = await tool.execute({})
      assert.ok(text.includes("36.04 CNY"), text)
      assert.ok(text.includes("88% left"), text)
      assert.ok(text.includes("resets 2026-12-14T00:00:00.000Z"), text)
    })

    // 11 ------------------------------------------------------------ redaction
    await test("defensive redaction: token-like cache strings never surface", async () => {
      const dir = useStateDir(resetDir(path.join(root, "redact")))
      writeJson(
        dir,
        "leaky.json",
        cacheRecord("leaky", NOW, [balanceEntry("leaky", "sk-abcdefghijklmnop1234")]),
      )

      const text = await tool.execute({})
      assert.ok(text.includes("[redacted]"), text)
      assert.equal(text.includes("sk-abcdefghijklmnop1234"), false)

      const parsed = JSON.parse(await tool.execute({ json: true }))
      assert.equal(parsed.providers[0].entries[0].value, "[redacted]")
    })
  await test("sidebar rows: capped providers, primary metric + true age, no fake zeros", async () => {
    const { quotaSidebarRows } = await load()

    const missing = quotaSidebarRows({ exists: false, providers: [] })
    assert.equal(missing.length, 1)
    assert.equal(missing[0].tone, "muted")
    assert.ok(missing[0].value.includes("/quota"), missing[0].value)

    const empty = quotaSidebarRows({ exists: true, providers: [] })
    assert.equal(empty.length, 1)
    assert.ok(empty[0].value.includes("empty"), empty[0].value)

    const summary = {
      exists: true,
      providers: [
        {
          providerId: "alpha",
          ageMs: 5 * 60 * 1000,
          entries: [
            { percentRemaining: 56.9, resultType: "budget" },
            { value: "$42.82", resultType: "balance" },
          ],
        },
        {
          providerId: "beta",
          ageMs: 7 * 60 * 60 * 1000,
          entries: [{ percentRemaining: 100, resultType: "quota" }],
        },
        { providerId: "gamma", ageMs: null, entries: [] },
        { providerId: "delta", ageMs: null, entries: [{ value: "1" }] },
      ],
    }

    const rows = quotaSidebarRows(summary)
    assert.equal(rows.length, 4) // 3 providers + "+1 more"
    // balance outranks budget → the balance value is the primary metric
    assert.equal(rows[0].label, "alpha")
    assert.ok(rows[0].value.startsWith("$42.82"), rows[0].value)
    assert.ok(rows[0].value.includes("5m"), rows[0].value)
    assert.equal(rows[0].tone, "normal")

    // percent-only primary; >6h age is marked stale and toned as a warning
    assert.equal(rows[1].tone, "warning")
    assert.ok(rows[1].value.includes("stale"), rows[1].value)
    assert.ok(rows[1].value.includes("100% left"), rows[1].value)
    assert.ok(rows[1].value.includes("7h"), rows[1].value)

    // no displayable fields → honest copy, never a fabricated 0
    assert.equal(rows[2].tone, "muted")
    assert.equal(rows[2].value, "no values")

    assert.ok(rows[3].value.startsWith("+1 more"), rows[3].value)

    // cap is honoured and never exceeds QUOTA_SIDEBAR_MAX
    const capped = quotaSidebarRows(summary, { max: 1 })
    assert.equal(capped[0].label, "alpha")
    assert.ok(capped[1].value.startsWith("+3 more"), capped[1].value)
    assert.equal(quotaSidebarRows(summary, { max: 99 }).filter((r) => r.label !== "").length, 3)
  })

  } finally {
    if (prevEnv === undefined) delete process.env.NIGHTMARE_QUOTA_STATE_DIR
    else process.env.NIGHTMARE_QUOTA_STATE_DIR = prevEnv
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      /* best-effort cleanup */
    }
    try {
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
