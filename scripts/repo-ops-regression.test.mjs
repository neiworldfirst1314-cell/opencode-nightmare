#!/usr/bin/env node
// repo-ops-regression.test.mjs — adversarial checks for the repo root jail.
//
// Claims under test (docs/REPO_OPS.md §matrix R1–R4):
//   - lexical ".." never escapes the root;
//   - a symlinked directory or file that resolves outside the root is refused
//     (read AND write);
//   - a symlink that stays inside the root still works;
//   - every write needs explicit confirm:true;
//   - read honours maxBytes and reports truncation;
//   - branch names reject "--"/".."/leading dash.
//
// Run: node scripts/repo-ops-regression.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const OUT = path.join(os.tmpdir(), "opencode", "nightmare-repo-ops-test")
const require = createRequire(path.join(REPO, "package.json"))
const ts = require("typescript")

// ---------------------------------------------------------------- harness

const LINK_PRIVILEGE_CODES = new Set(["EPERM", "EACCES", "UNKNOWN"])

class Skip extends Error {}

/**
 * Create a fixture symlink on platforms that may refuse the privilege.
 * Junctions need no Developer Mode for directories; file symlinks still do.
 * A refusal skips only the symlink-escape scenarios — it never weakens them
 * (no hard-link/copy substitute, which would change what is being asserted).
 */
function trySymlink(src, dest, kind) {
  const preferred = process.platform === "win32" && kind === "dir" ? "junction" : kind
  const fallback = preferred === "junction" ? "dir" : "junction"
  try {
    fs.symlinkSync(src, dest, preferred)
    return true
  } catch (first) {
    if (!LINK_PRIVILEGE_CODES.has(first && first.code)) throw first
    try {
      fs.symlinkSync(src, dest, fallback)
      return true
    } catch (second) {
      console.warn(
        `skip ${kind} symlink fixture ${dest}: ` +
          `${first.code || first.message}/${second.code || second.message}`,
      )
      console.warn("  Windows: enable Developer Mode or run this suite in WSL")
      return false
    }
  }
}

function compile() {
  fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  fs.mkdirSync(OUT, { recursive: true })
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    outDir: OUT,
    rootDir: path.join(REPO, "src"),
    strict: true,
    skipLibCheck: true,
    types: ["node"],
    noEmit: false,
  }
  const program = ts.createProgram([path.join(REPO, "src/repoOps.ts")], options)
  const diagnostics = ts.getPreEmitDiagnostics(program)
  if (diagnostics.length > 0) {
    for (const d of diagnostics.slice(0, 10)) console.error(ts.flattenDiagnosticMessageText(d.messageText, "\n"))
    throw new Error(`typecheck failed with ${diagnostics.length} diagnostic(s)`)
  }
  if (program.emit().emitSkipped) throw new Error("emit skipped")
}

let passed = 0
let failed = 0
let skipped = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (err) {
    if (err instanceof Skip) {
      skipped += 1
      console.log(`skip ${name} (${err.message})`)
      return
    }
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(err && err.stack ? err.stack : String(err))
  }
}

async function main() {
  compile()
  const ops = await import(pathToFileURL(path.join(OUT, "repoOps.js")).href)

  const base = fs.mkdtempSync(path.join(os.tmpdir(), "nightmare-repo-"))
  const root = path.join(base, "root")
  const outside = path.join(base, "outside")
  fs.mkdirSync(root, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  fs.mkdirSync(path.join(root, "sub"), { recursive: true })
  fs.writeFileSync(path.join(root, "ok.txt"), "hello world")
  fs.writeFileSync(path.join(root, "sub", "inner.txt"), "inner")
  fs.writeFileSync(path.join(outside, "secret.txt"), "TOP SECRET")
  // Fixture links: junctions for directories where symlinks need a privilege.
  const dirLink = trySymlink(outside, path.join(root, "link"), "dir")
  const fileLink = trySymlink(path.join(outside, "secret.txt"), path.join(root, "leak.txt"), "file")
  const insideLink = dirLink && trySymlink(path.join(root, "sub"), path.join(root, "inside"), "dir")

  const read = (rel, opts) => ops.readFileScoped(root, rel, opts)
  const write = (rel, content, opts = {}) =>
    ops.writeFileScoped(root, rel, content, { auth: { confirm: true }, skipRepoVerify: true, ...opts })

  await test("reads a normal file and reports its path/bytes", async () => {
    const r = await read("ok.txt")
    assert.equal(r.content, "hello world")
    assert.equal(r.bytes, 11)
    assert.equal(r.truncated, false)
    // repoOps returns path.relative(...): compare separator-agnostically.
    assert.equal(path.normalize(r.path), path.join("ok.txt"))
  })

  await test("maxBytes truncates and says so", async () => {
    const r = await read("ok.txt", { maxBytes: 5 })
    assert.equal(r.content, "hello")
    assert.equal(r.truncated, true)
  })

  await test("lexical '..' cannot escape the root", async () => {
    await assert.rejects(read(path.join("..", "outside", "secret.txt")), /路径越界/)
    await assert.rejects(read(["sub", "..", "..", "outside", "secret.txt"].join(path.sep)), /路径越界/)
    await assert.rejects(write(path.join("..", "pwn.txt"), "x"), /路径越界/)
  })

  await test("symlinked directory outside the root is refused for read and write", async () => {
    if (!dirLink) throw new Skip("directory symlinks unavailable")
    await assert.rejects(read(path.join("link", "secret.txt")), /symlink 越界/)
    await assert.rejects(write(path.join("link", "pwn.txt"), "x"), /symlink 越界/)
  })

  await test("symlinked file outside the root is refused", async () => {
    if (!fileLink) throw new Skip("file symlinks unavailable")
    await assert.rejects(read("leak.txt"), /symlink 越界/)
  })

  await test("symlink that stays inside the root still works", async () => {
    if (!insideLink) throw new Skip("inside-root symlink unavailable")
    const r = await read(path.join("inside", "inner.txt"))
    assert.equal(r.content, "inner")
  })

  await test("every write requires explicit confirm:true", async () => {
    await assert.rejects(
      ops.writeFileScoped(root, "nope.txt", "x", { auth: { confirm: false }, skipRepoVerify: true }),
      /缺少显式授权/,
    )
    await assert.rejects(
      ops.writeFileScoped(root, "nope.txt", "x", { auth: undefined, skipRepoVerify: true }),
      /缺少显式授权/,
    )
  })

  await test("confirmed write lands in a new nested dir", async () => {
    const rel = path.join("new", "dir", "file.txt")
    const r = await write(rel, "written")
    assert.equal(fs.readFileSync(path.join(root, rel), "utf8"), "written")
    assert.equal(r.bytes, 7)
    assert.match(r.audit, /op=file\.write/)
  })

  await test("write over the byte budget is refused", async () => {
    const big = "x".repeat(ops.DEFAULT_REPO_OPS_LIMITS.maxWriteBytes + 1)
    await assert.rejects(write("big.txt", big), /写入超限/)
  })

  await test("branch whitelist rejects '--', '..', leading dash and odd chars", () => {
    for (const bad of ["--force", "a..b", "/abs", "trail/", "a//b", "a b", "a;b", "x.lock", "日本"]) {
      assert.equal(ops.isValidBranchName(bad), false, `should reject ${bad}`)
    }
    for (const ok of ["feature/login-v2", "fix_1.2", "release/2026.12"]) {
      assert.equal(ops.isValidBranchName(ok), true, `should accept ${ok}`)
    }
  })

  await test("audit log redacts tokens", () => {
    const line = ops.recordAudit({ op: "file.write", target: "x", reason: "Bearer abc123 ghp_ABCDEFGH12345" })
    assert.doesNotMatch(line, /abc123|ABCDEFGH12345/)
    assert.match(line, /\[REDACTED\]/)
  })

  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""}`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : String(e))
  process.exit(1)
})
