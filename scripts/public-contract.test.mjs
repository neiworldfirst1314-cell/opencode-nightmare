#!/usr/bin/env node
// public-contract.test.mjs — pins the plugin's published surface.
//
// Reference: `git show HEAD:src/index.ts` (the pre-change single entry). The
// expectations below are fixed from that reference, so this test does not read
// git, a sibling checkout, or the source text at runtime. It compiles the real
// entry with a TypeScript createProgram shim (same approach as
// scripts/fork-confirm-regression.test.mjs), loads it, and drives it through a
// host adapter:
//   1. default export is the OpenCode plugin definition; buildNightmare is exported.
//   2. public tool names + a canonical digest of every input schema are unchanged.
//   3. RPC id/method names and server command names are unchanged.
//   4. the host adapter's tool path really runs, and after `session.set
//      {disabled:true}` every other nightmare_* tool is refused while
//      nightmare_session_control still reports status. Re-enabling restores it.
//
// No network/provider call is allowed: global fetch is trapped and must stay
// at zero. The quota tool and Mirror are never invoked.
//
// Run: TMPDIR="$HOME/tmp" node scripts/public-contract.test.mjs
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const require = createRequire(path.join(REPO, "package.json"))
const ts = require("typescript")

// Old public tool registration order is not API, but the set is. Kept in the
// reference order for easy diffing; compared as a sorted set below.
const EXPECTED_TOOLS = [
  "nightmare_git_status",
  "nightmare_git_diff",
  "nightmare_git_log",
  "nightmare_file_list",
  "nightmare_file_read",
  "nightmare_session_list",
  "nightmare_session_read",
  "nightmare_sidebar",
  "nightmare_fork_view",
  "nightmare_branch_list",
  "nightmare_branch_create",
  "nightmare_repo_read",
  "nightmare_repo_write",
  "nightmare_ci_preview",
  "nightmare_ci_apply",
  "nightmare_commit_preview",
  "nightmare_assess",
  "nightmare_testflight",
  "nightmare_mirror",
  "nightmare_quota",
  "nightmare_run",
  "nightmare_session_control",
  "nightmare_todo_create",
  "nightmare_todo_list",
  "nightmare_todo_add",
  "nightmare_todo_status",
  "nightmare_todo_close",
  "nightmare_todo_fork",
  "nightmare_todo_rollback",
  "nightmare_persona_get",
  "nightmare_persona_set",
  "nightmare_prefs_get",
  "nightmare_prefs_append",
  "nightmare_prefs_merge",
  "nightmare_profile_distill",
  "nightmare_clock_set",
  "nightmare_clock_get",
  "nightmare_clock_clear",
]

// SHA-256 of a recursive key-sorted canonical JSON encoding of each tool's
// `input` schema, taken from the HEAD reference. This pins required arrays,
// property names/types/enums/defaults and additionalProperties together.
const EXPECTED_SCHEMA_DIGESTS = {
  nightmare_git_status: "efddc7bd8bbcef73a14eb1ace1ffdaec81e518ef1e13c1e9271d0b8acb694a49",
  nightmare_git_diff: "26814395c0219bf9329e63c2475e415454db36a51a85f2a7c778aa4cee3beb82",
  nightmare_git_log: "d50c7ab76859c7bee16a1f090bb84ae1b89a80e2230933a6d286437f2907891d",
  nightmare_file_list: "efddc7bd8bbcef73a14eb1ace1ffdaec81e518ef1e13c1e9271d0b8acb694a49",
  nightmare_file_read: "411a23adcdc54225f5fbcdb77e2af2635d210b63de9797cd3312b985be018e1e",
  nightmare_session_list: "efddc7bd8bbcef73a14eb1ace1ffdaec81e518ef1e13c1e9271d0b8acb694a49",
  nightmare_session_read: "0fc938a76a2bc546ceba98fe18194b2a5bc549bece7ed599e19a53a26af3b79b",
  nightmare_sidebar: "18282092ce4c7d65394c7b27d739243790e9e1dfc9626613bba2606373c12144",
  nightmare_fork_view: "efddc7bd8bbcef73a14eb1ace1ffdaec81e518ef1e13c1e9271d0b8acb694a49",
  nightmare_branch_list: "efddc7bd8bbcef73a14eb1ace1ffdaec81e518ef1e13c1e9271d0b8acb694a49",
  nightmare_branch_create: "e26452481c8b70b63bb7bbb461aecb4e6c09ff9200390878559e7040f923bf65",
  nightmare_repo_read: "411a23adcdc54225f5fbcdb77e2af2635d210b63de9797cd3312b985be018e1e",
  nightmare_repo_write: "af49a1714c9ceaf4759e99a338d68888b92d3ce293457b3754d65d90c5e37831",
  nightmare_ci_preview: "b1461c162c5bc6bb9b79b0b661c8791a3fcf951007e4180c3329504c9f06b05c",
  nightmare_ci_apply: "88591c31360c311b213f585c98c79a48c84ebc71eb4a452bbdd093bbc6e133ca",
  nightmare_commit_preview: "efddc7bd8bbcef73a14eb1ace1ffdaec81e518ef1e13c1e9271d0b8acb694a49",
  nightmare_assess: "7b5fb01f4dce30b3dcf264c5b5f5ac6698854c0c7de728c6d50b8e8abe8b3bc7",
  nightmare_testflight: "c9068d5a031bf7bad3c1281013569c143a1c6ef4d6b7b1432203ce1a39f86af9",
  nightmare_mirror: "a451331004d45f553e6bfb1d91f707881ef1fd3d6ed15cd32d830e6a4ebfb01c",
  nightmare_quota: "a85ee7be420f02e4e8ae0b56ddc5496027aafcbf8962d228f9bfd4a1fba4c4e2",
  nightmare_run: "9c22085ee79be13d00b282e977916edf9b44a61a05069b4b95b8a766ddb270fa",
  nightmare_session_control: "56be8636459d08aa0b4137888f4d47ce2ae9dc2db43f715e68c570ded321d1f4",
  nightmare_todo_create: "52fd23c22cd9f7c7779692cdb1769ab69d0a63b85dfd1c5bce96fde6c4d78524",
  nightmare_todo_list: "efddc7bd8bbcef73a14eb1ace1ffdaec81e518ef1e13c1e9271d0b8acb694a49",
  nightmare_todo_add: "2a669efc62a24ebfe5b8c6ae180eb995e22baaaebf98793f36890b0aacb07ebc",
  nightmare_todo_status: "119788dc07462f989b468aa672e9d1d1d568b59a905ef91f5c0bef0f3de03fcb",
  nightmare_todo_close: "efddc7bd8bbcef73a14eb1ace1ffdaec81e518ef1e13c1e9271d0b8acb694a49",
  nightmare_todo_fork: "e3ce408a5f726609a27eecba74d1f9f1197828ba31e77068822f0fd6a8350bcc",
  nightmare_todo_rollback: "efddc7bd8bbcef73a14eb1ace1ffdaec81e518ef1e13c1e9271d0b8acb694a49",
  nightmare_persona_get: "efddc7bd8bbcef73a14eb1ace1ffdaec81e518ef1e13c1e9271d0b8acb694a49",
  nightmare_persona_set: "dd55d2f60c08ee9f0fa9184e81a0bb94ccd73f1ea78dc4b02cad39419f774cf8",
  nightmare_prefs_get: "efddc7bd8bbcef73a14eb1ace1ffdaec81e518ef1e13c1e9271d0b8acb694a49",
  nightmare_prefs_append: "6ef0876550c841a5e8a32e2b9c0f453d15e6bd56369dff154f9c14a3021cceaf",
  nightmare_prefs_merge: "d03f699332b2f0c984855f3ad9112193f4a7797dd22823d4e1c3043a2cac2cda",
  nightmare_profile_distill: "ae47400e27791ba87a19bdca2a0d8ce4e34dc3c3a1e543478b480a27dc0f8e03",
  nightmare_clock_set: "00bd964fef95e67c9733ffb2bbb1716f8913adb079268a6e15f0b5b6ffe62627",
  nightmare_clock_get: "81c9c5b435649b02506aabd82a11768ded72cdfc8445a84efd790f36941aa9d3",
  nightmare_clock_clear: "18282092ce4c7d65394c7b27d739243790e9e1dfc9626613bba2606373c12144",
}

const EXPECTED_RPC_METHODS = [
  "settings.get",
  "settings.set",
  "status.get",
  "fork.view",
  "session.set",
  "clock.set",
  "clock.clear",
  "tools.list",
  "budget.reset",
  "quota.get",
  "mirror.trigger",
]

const EXPECTED_COMMANDS = [
  "nightmare_settings_global",
  "nightmare_stop",
  "nightmare_quota",
  "budget-refresh",
]

// Readable spot checks on top of the digest: the safety-critical required
// inputs must stay exactly what callers were promised.
const REQUIRED_SPOT_CHECKS = {
  nightmare_file_read: ["path"],
  nightmare_repo_write: ["path", "content", "confirm"],
  nightmare_branch_create: ["name", "confirm"],
  nightmare_ci_apply: ["template", "confirm"],
  nightmare_run: ["op"],
  nightmare_session_control: ["op"],
  nightmare_todo_status: ["id", "status"],
  nightmare_persona_set: ["text"],
  nightmare_prefs_append: ["key", "value"],
  nightmare_profile_distill: ["op"],
}

const LINK_PRIVILEGE_CODES = new Set(["EPERM", "EACCES", "UNKNOWN"])

function linkNodeModules(src, dest) {
  const preferred = process.platform === "win32" ? "junction" : "dir"
  const fallback = preferred === "junction" ? "dir" : "junction"
  try {
    fs.symlinkSync(src, dest, preferred)
  } catch (first) {
    if (!LINK_PRIVILEGE_CODES.has(first && first.code)) throw first
    fs.symlinkSync(src, dest, fallback)
  }
}

function unlinkDirLink(link) {
  let st
  try {
    st = fs.lstatSync(link)
  } catch {
    return
  }
  if (!st.isSymbolicLink()) return
  try {
    fs.unlinkSync(link)
  } catch (e) {
    if (process.platform !== "win32") throw e
    fs.rmdirSync(link)
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

function schemaDigest(schema) {
  return createHash("sha256").update(canonicalJson(schema)).digest("hex")
}

/**
 * Compile only the real entry and its imported local modules (no tui lane)
 * into `outDir`, exactly like the other regression tests do.
 */
function compile(outDir) {
  fs.mkdirSync(outDir, { recursive: true })
  linkNodeModules(path.join(REPO, "node_modules"), path.join(outDir, "node_modules"))
  // The emitted files are ESM; make that explicit even on older Node where
  // syntax detection is unavailable.
  fs.writeFileSync(path.join(outDir, "package.json"), '{"type":"module"}\n')
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    outDir,
    rootDir: path.join(REPO, "src"),
    strict: true,
    skipLibCheck: true,
    types: ["node"],
    typeRoots: [path.join(REPO, "node_modules", "@types")],
    esModuleInterop: true,
    noEmit: false,
  }
  const program = ts.createProgram([path.join(REPO, "src", "index.ts")], options)
  const diagnostics = ts.getPreEmitDiagnostics(program)
  if (diagnostics.length > 0) {
    for (const d of diagnostics.slice(0, 10)) {
      console.error(ts.flattenDiagnosticMessageText(d.messageText, "\n"))
    }
    throw new Error(`typecheck failed with ${diagnostics.length} diagnostic(s)`)
  }
  if (program.emit().emitSkipped) throw new Error("emit skipped")
}

function makeHost(workDir) {
  const tools = new Map()
  const commands = []
  const sessionHooks = new Map()
  const prompts = []
  let rpcDef = null
  let rpcHandlers = null

  const editor = {
    add: (def) => {
      assert.equal(typeof def?.name, "string", "host add(): tool name")
      assert(!tools.has(def.name), `duplicate tool registration: ${def.name}`)
      tools.set(def.name, def)
    },
    // Needed if settings.set refreshes the dynamic assess/mirror defs.
    list: () => [...tools.values()].map((def) => ({ id: def.name, name: def.name })),
    update: (id, mutate) => {
      const current = tools.get(id)
      assert(current, `host update(): unknown tool ${id}`)
      const next = { ...current }
      mutate(next)
      tools.set(id, next)
    },
  }

  const toolHooks = new Map()
  const ctx = {
    location: { directory: workDir },
    tool: {
      transform: async (cb) => cb(editor),
      hook: async (name, cb) => toolHooks.set(name, cb),
    },
    command: {
      transform: async (cb) => cb({ add: (def) => commands.push(def) }),
    },
    rpc: {
      register: async (def, handlers) => {
        rpcDef = def
        rpcHandlers = handlers
        return { dispose: async () => {} }
      },
    },
    // An empty stream: eventDrain exits immediately, no timers/polling.
    event: { subscribe: async () => (async function* () {})() },
    session: {
      hook: async (name, cb) => {
        sessionHooks.set(name, cb)
      },
      prompt: async (input) => {
        prompts.push(input)
      },
      list: async () => [],
    },
    agent: { list: async () => [] },
  }

  return {
    ctx,
    tools,
    commands,
    sessionHooks,
    toolHooks,
    prompts,
    get rpcDef() {
      return rpcDef
    },
    get rpcHandlers() {
      return rpcHandlers
    },
  }
}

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

const savedEnv = new Map()
function setEnv(key, value) {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  process.env[key] = value
}
function clearNightmareEnv() {
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith("NIGHTMARE_")) continue
    savedEnv.set(key, process.env[key])
    delete process.env[key]
  }
}
function restoreEnv() {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
}

async function main() {
  const originalCwd = process.cwd()
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightmare-public-contract-"))
  const workDir = path.join(outDir, "work")
  fs.mkdirSync(workDir, { recursive: true })
  fs.writeFileSync(path.join(workDir, "sentinel.txt"), "contract\n")

  const savedFetch = globalThis.fetch
  let networkCalls = 0
  let cleanup = null
  try {
    compile(outDir)

    // Hermetic runtime: no user config/session state, no quota targets, no
    // provider probe. All writes stay under the unique mkdtemp directory.
    clearNightmareEnv()
    setEnv("NIGHTMARE_CONFIG", path.join(workDir, "nightmare.config.json"))
    fs.writeFileSync(
      process.env.NIGHTMARE_CONFIG,
      `${JSON.stringify({ quotaLive: false, autoRun: false }, null, 2)}\n`,
    )
    setEnv("NIGHTMARE_SESSION_STATE", path.join(workDir, "session-state.json"))
    setEnv("XDG_CONFIG_HOME", path.join(workDir, "xdg-config"))
    setEnv("XDG_STATE_HOME", path.join(workDir, "xdg-state"))
    setEnv("XDG_CACHE_HOME", path.join(workDir, "xdg-cache"))
    setEnv("NIGHTMARE_OPENCODE_CONFIG", path.join(workDir, "no-opencode.json"))
    setEnv("NIGHTMARE_QUOTA_STATE_DIR", path.join(workDir, "quota-state"))

    globalThis.fetch = async () => {
      networkCalls += 1
      throw new Error("public-contract.test: network is forbidden")
    }
    process.chdir(workDir)

    const mod = await import(pathToFileURL(path.join(outDir, "index.js")).href)

    await test("entry exports buildNightmare and the default plugin definition", async () => {
      assert.equal(typeof mod.buildNightmare, "function")
      assert.equal(typeof mod.default, "object")
      assert.equal(mod.default.id, "opencode-nightmare")
      assert.equal(typeof mod.default.setup, "function")
    })

    const host = makeHost(workDir)
    cleanup = await mod.default.setup(host.ctx)

    await test("public tool names are unchanged", async () => {
      assert.deepEqual(
        [...host.tools.keys()].sort(),
        [...EXPECTED_TOOLS].sort(),
      )
      assert.equal(host.tools.size, EXPECTED_TOOLS.length)
      for (const def of host.tools.values()) {
        assert.equal(typeof def.description, "string")
        assert(def.description.length > 0, `empty description: ${def.name}`)
        assert.equal(typeof def.execute, "function")
      }
    })

    await test("every tool input schema matches the canonical digest", async () => {
      for (const name of EXPECTED_TOOLS) {
        const def = host.tools.get(name)
        assert(def, `missing tool: ${name}`)
        assert.equal(schemaDigest(def.input), EXPECTED_SCHEMA_DIGESTS[name], `schema drift: ${name}`)
      }
    })

    await test("safety-critical required inputs are unchanged", async () => {
      for (const [name, required] of Object.entries(REQUIRED_SPOT_CHECKS)) {
        const input = host.tools.get(name)?.input
        assert(input, `missing tool: ${name}`)
        assert.deepEqual(input.required, required, `required drift: ${name}`)
      }
      assert.equal(host.tools.get("nightmare_quota").input.additionalProperties, false)
      assert.equal(host.tools.get("nightmare_quota").input.required, undefined)
    })

    await test("RPC id and method names are unchanged", async () => {
      assert(host.rpcDef, "ctx.rpc.register was not called")
      assert.equal(host.rpcDef.id, "opencode-nightmare")
      assert.deepEqual(Object.keys(host.rpcDef.methods).sort(), [...EXPECTED_RPC_METHODS].sort())
      assert(host.rpcHandlers, "RPC handlers were not registered")
      for (const method of EXPECTED_RPC_METHODS) {
        assert.equal(typeof host.rpcHandlers[method], "function", `missing RPC handler: ${method}`)
        assert(host.rpcDef.methods[method]?.input, `missing RPC input schema: ${method}`)
        assert(host.rpcDef.methods[method]?.output, `missing RPC output schema: ${method}`)
      }
      assert.deepEqual(host.rpcDef.methods["session.set"].input.required, ["disabled"])
      assert.deepEqual(host.rpcDef.methods["clock.set"].input.required, ["sessionID"])
      assert.equal(host.rpcDef.methods["settings.set"].input.additionalProperties, false)
    })

    await test("server command names are unchanged", async () => {
      assert.deepEqual(host.commands.map((c) => c.name).sort(), [...EXPECTED_COMMANDS].sort())
      for (const command of host.commands) {
        assert.equal(typeof command.description, "string")
        assert(command.description.length > 0, `empty command description: ${command.name}`)
        assert.equal(typeof command.execute, "function")
      }
    })

    await test("host adapter executes a tool, and session disable refuses other tools", async () => {
      const sessionID = "public-contract-session"
      const call = async (name, input) => host.tools.get(name).execute(input, { sessionID })

      const before = await call("nightmare_file_list", {})
      assert.equal(typeof before.content, "string")
      assert(JSON.parse(before.content).includes("sentinel.txt"), "file_list did not run in the adapter work dir")

      const off = await host.rpcHandlers["session.set"]({ sessionID, disabled: true })
      assert.equal(off.ok, true)
      assert.equal(off.disabled, true)

      await assert.rejects(
        () => call("nightmare_file_list", {}),
        /plugin is disabled for session/,
      )

      const status = await call("nightmare_session_control", { op: "status" })
      const statusValue = JSON.parse(status.content)
      assert.equal(statusValue.sessionID, sessionID)
      assert.equal(statusValue.disabled, true)

      const on = await host.rpcHandlers["session.set"]({ sessionID, disabled: false })
      assert.equal(on.ok, true)
      assert.equal(on.disabled, false)
      const after = await call("nightmare_file_list", {})
      assert(JSON.parse(after.content).includes("sentinel.txt"))
    })

    await test("locked host gate accepts status and user reset, then enforces the next budget", async () => {
      const sessionID = "budget-contract"
      const before = (tool = "nightmare_file_list", input = {}) =>
        host.toolHooks.get("execute.before")({ sessionID, tool, input })
      mod.recordUsage(sessionID, 250000, 0)
      await assert.rejects(before(), /hard budget exceeded/)
      await before("nightmare_session_control", { op: "status" })
      await assert.rejects(before("nightmare_session_control", { op: "disable" }), /already terminated/)
      await host.commands.find(c => c.name === "budget-refresh").execute({ sessionID })
      await before()
      mod.recordUsage(sessionID, 210000, 0)
      await assert.rejects(before(), /hard budget exceeded/)
      await assert.rejects(before(), /already terminated/)
      // A second worker writes the refreshed baseline without sharing JS maps.
      const file = process.env.NIGHTMARE_SESSION_STATE
      const state = JSON.parse(fs.readFileSync(file, "utf8"))
      state.sessions[sessionID].usageBaseline.tokens = 460000
      fs.writeFileSync(`${file}.other`, JSON.stringify(state))
      fs.renameSync(`${file}.other`, file)
      await before()
    })

    await test("no network/provider call was attempted", async () => {
      assert.equal(networkCalls, 0)
    })
  } finally {
    try {
      await cleanup?.()
    } catch {
      /* cleanup is best effort */
    }
    process.chdir(originalCwd)
    if (savedFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = savedFetch
    restoreEnv()
    unlinkDirLink(path.join(outDir, "node_modules"))
    fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exitCode = 1
}

await main()
