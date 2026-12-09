#!/usr/bin/env node
// windows-path.test.mjs — pure-string checks for isWithinPath (root-jail boundary rule).
//
// Claims:
//   - Windows paths compare case-insensitively by default on win32 (unit-tested via
//     explicit `{ caseInsensitive: true, sep: "\\" }` so it also runs on Linux);
//   - trailing separators are ignored, lone roots ("/" and "C:\") keep working;
//   - sibling dirs sharing a string prefix (C:\Repo vs C:\Repo2) are NOT inside;
//   - any ".." segment is refused fail-closed (callers pass resolved absolute paths);
//   - POSIX remains case-sensitive.
//
// Run: node scripts/windows-path.test.mjs
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "..")
const OUT = path.join(os.tmpdir(), "opencode", "nightmare-windows-path-test")
const require = createRequire(path.join(REPO, "package.json"))
const ts = require("typescript")

function compile() {
  fs.rmSync(OUT, { recursive: true, force: true })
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
function test(name, fn) {
  try {
    fn()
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
  const { isWithinPath } = await import(pathToFileURL(path.join(OUT, "repoOps.js")).href)
  const WIN = { caseInsensitive: true, sep: "\\" }
  const POSIX = { caseInsensitive: false, sep: "/" }

  // ---------------- win32 semantics (strings only, runs on any platform)

  test("win32: case-insensitive child under root is inside", () => {
    assert.equal(isWithinPath("c:\\repo\\src\\a", "C:\\Repo", WIN), true)
    assert.equal(isWithinPath("C:\\REPO\\SRC", "c:\\repo", WIN), true)
  })

  test("win32: equal paths, with or without trailing separators", () => {
    assert.equal(isWithinPath("c:\\repo", "C:\\Repo", WIN), true)
    assert.equal(isWithinPath("C:\\Repo\\", "C:\\Repo", WIN), true)
    assert.equal(isWithinPath("C:\\Repo", "C:\\Repo\\", WIN), true)
    assert.equal(isWithinPath("C:\\Repo\\\\", "C:\\Repo", WIN), true)
  })

  test("win32: internal/trailing separators do not break containment", () => {
    assert.equal(isWithinPath("C:\\Repo\\src\\", "C:\\Repo", WIN), true)
    assert.equal(isWithinPath("C:\\Repo\\\\src\\\\a", "C:\\Repo", WIN), true)
  })

  test("win32: sibling with shared prefix is NOT inside", () => {
    assert.equal(isWithinPath("C:\\Repo2", "C:\\Repo", WIN), false)
    assert.equal(isWithinPath("C:\\Repo2\\src\\a", "C:\\Repo", WIN), false)
    assert.equal(isWithinPath("C:\\Repo.backup\\x", "C:\\Repo", WIN), false)
  })

  test("win32: '..' escape attempt is refused fail-closed", () => {
    assert.equal(isWithinPath("C:\\Repo\\..\\Outside\\secret.txt", "C:\\Repo", WIN), false)
    assert.equal(isWithinPath("C:\\Repo\\..", "C:\\Repo", WIN), false)
    assert.equal(isWithinPath("C:\\Repo\\sub\\..\\..\\Outside", "C:\\Repo", WIN), false)
    assert.equal(isWithinPath("C:\\Repo\\x", "C:\\Repo\\..\\Other", WIN), false)
  })

  test("win32: '...' is a normal name, not a '..' segment", () => {
    assert.equal(isWithinPath("C:\\Repo\\...\\a", "C:\\Repo", WIN), true)
  })

  test("win32: forward/backslash mix is accepted", () => {
    assert.equal(isWithinPath("c:/Repo/src/a", "C:\\Repo", WIN), true)
    assert.equal(isWithinPath("C:\\Repo\\src\\a", "C:/Repo", WIN), true)
    assert.equal(isWithinPath("C:/Repo2", "C:\\Repo", WIN), false)
    assert.equal(isWithinPath("C:/Repo/../Outside", "C:\\Repo", WIN), false)
  })

  test("win32: drive root keeps working", () => {
    assert.equal(isWithinPath("C:\\", "C:\\", WIN), true)
    assert.equal(isWithinPath("C:\\Repo\\a", "C:\\", WIN), true)
    assert.equal(isWithinPath("c:\\x", "C:/", WIN), true)
    assert.equal(isWithinPath("D:\\Repo", "C:\\", WIN), false)
  })

  test("win32: opting out of case folding restores exact comparison", () => {
    assert.equal(isWithinPath("c:\\repo\\src", "C:\\Repo", { caseInsensitive: false, sep: "\\" }), false)
    assert.equal(isWithinPath("C:\\Repo\\src", "C:\\Repo", { caseInsensitive: false, sep: "\\" }), true)
  })

  test("win32: relative-looking child is not inside an absolute root", () => {
    assert.equal(isWithinPath("Repo\\src", "C:\\Repo", WIN), false)
    assert.equal(isWithinPath("", "C:\\Repo", WIN), false)
  })

  // ---------------- POSIX semantics (case-sensitive)

  test("posix: subpath is inside, sibling and case variants are not", () => {
    assert.equal(isWithinPath("/repo/sub", "/repo", POSIX), true)
    assert.equal(isWithinPath("/repo/sub/x.txt", "/repo/", POSIX), true)
    assert.equal(isWithinPath("/repo", "/repo", POSIX), true)
    assert.equal(isWithinPath("/repo/", "/repo", POSIX), true)
    assert.equal(isWithinPath("/repo2", "/repo", POSIX), false)
    assert.equal(isWithinPath("/RepoSrc", "/repo", POSIX), false)
    assert.equal(isWithinPath("./repo/sub", "/repo", POSIX), false)
  })

  test("posix: '..' escape attempt is refused fail-closed", () => {
    assert.equal(isWithinPath("/repo/../etc/passwd", "/repo", POSIX), false)
    assert.equal(isWithinPath("/repo/sub/../../etc", "/repo", POSIX), false)
  })

  test("posix: root '/' keeps working", () => {
    assert.equal(isWithinPath("/", "/", POSIX), true)
    assert.equal(isWithinPath("/etc/passwd", "/", POSIX), true)
  })

  // ---------------- platform defaults (native path shapes)

  test("default opts use native sep and process.platform case rule", () => {
    const root = path.join(path.resolve(os.tmpdir()), "nightmare-native-root")
    assert.equal(isWithinPath(path.join(root, "sub", "a"), root), true)
    assert.equal(isWithinPath(root, root + path.sep), true)
    assert.equal(isWithinPath(root + "2", root), false)
    if (process.platform === "win32") {
      assert.equal(isWithinPath(path.join(root, "SUB").toLowerCase(), root), true)
    } else {
      assert.equal(isWithinPath(root.toUpperCase(), root), false)
    }
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : String(e))
  process.exit(1)
})
