import { promises as fs } from "node:fs"
import { applyCiConfig, bindRepoRoot, createBranch, getGitTokenFromEnv, listBranches, previewCiWrite, readFileScoped, verifyTargetRepo, writeFileScoped } from "../repoOps.js"
import type { CiTemplateName } from "../repoOps.js"
import { clampBytes } from "./config.js"
import type { NightmareConfig } from "./config.js"
import { numArg, sidOf, strArg } from "./contracts.js"
import type { EffectiveConfig, ToolGroup } from "./contracts.js"
import { disabledMessage, isDisabled } from "./policy.js"
import { execFile } from "node:child_process"
import * as path from "node:path"

const IGNORED = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", ".turbo", ".hg", ".svn", ".venv", "__pycache__"])

/** H-3: safe git revision whitelist — branch/tag/short-SHA only, no leading dash. */
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/\-]{0,127}$/
function sanitizeRef(ref: string): string | null {
  if (!ref) return null
  if (ref.startsWith("-") || ref.includes("..") || !REF_RE.test(ref)) return null
  return ref
}

function runGit(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr?.trim() || err.message))
      else resolve(stdout)
    })
  })
}

function safeJoin(root: string, rel: string): string {
  const abs = path.resolve(root, rel)
  if (abs !== path.resolve(root) && !abs.startsWith(path.resolve(root) + path.sep)) {
    throw new Error("nightmare: path escapes repo root.")
  }
  return abs
}

/** H-1: lexical fence + realpath double-check + regular-file assert (no TOCTOU symlink escape). */
async function safeOpenJailed(root: string, rel: string) {
  const abs = safeJoin(root, rel) // lexical fence (../)
  const realRoot = await fs.realpath(root)
  const realAbs = await fs.realpath(abs).catch(() => { throw new Error("nightmare: path does not exist or is dangling link.") })
  if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) {
    throw new Error("nightmare: symlink escapes repo root.")
  }
  const fh = await fs.open(realAbs, "r")
  const st = await fh.stat()
  if (!st.isFile()) { await fh.close(); throw new Error("nightmare: not a regular file.") }
  return fh
}

/** H-5: file listing with count/depth caps PLUS wall-clock deadline + visit cap; never follows symlinks. */
async function listFiles(root: string, maxFiles: number, maxDepth: number, deadlineMs = 5_000): Promise<string[]> {
  const out: string[] = []
  const deadline = Date.now() + Math.min(Math.max(deadlineMs, 1_000), 10_000)
  let visited = 0
  const MAX_VISITED = 5_000
  async function walk(dir: string, depth: number): Promise<void> {
    if (out.length >= maxFiles || depth > maxDepth || Date.now() > deadline || visited > MAX_VISITED) return
    let entries: import("node:fs").Dirent[]
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return }
    visited += entries.length
    for (const e of entries) {
      if (out.length >= maxFiles || Date.now() > deadline || visited > MAX_VISITED) break
      if (IGNORED.has(e.name)) continue
      if (e.isSymbolicLink()) continue // never follow symlinks (loop guard)
      const abs = path.join(dir, e.name)
      if (e.isDirectory()) await walk(abs, depth + 1)
      else if (e.isFile()) out.push(path.relative(root, abs))
    }
  }
  await walk(root, 0)
  return out
}
// ---------------------------------------------------------------- commit policy
/** Preview-only diff; never writes. Shown in confirm mode for human approval. */
export async function commitPreview(root: string): Promise<string> {
  const status = await runGit(["status", "--short"], root).catch((e: Error) => e.message)
  const diff = await runGit(["diff", "--stat"], root).catch((e: Error) => e.message)
  return `nightmare commit preview (no commit performed):\n${status}\n---\n${diff}`
}

/** H-7: commit message whitelist (single line, safe chars). */
const COMMIT_MSG_RE = /^[\w \-.:()#]{1,200}$/

/**
 * H-7: private-repo gate for the legacy autonomous commit path.
 * Reuses repoOps.verifyTargetRepo (gh isPrivate check, token via env inside).
 * Local-only repos (no origin remote) are allowed for pure-local commits.
 */
async function assertPrivateRepo(root: string): Promise<void> {
  bindRepoRoot(root)
  try {
    await verifyTargetRepo(root, { authToken: getGitTokenFromEnv() })
  } catch (e) {
    if ((e as Error).message.includes("无 origin 远端")) return
    throw e
  }
}

export function repositoryTools(cfg: NightmareConfig, effectiveCfg: EffectiveConfig, dirOf: (dir?: string) => string): ToolGroup {
  const tools: ToolGroup = {
    nightmare_git_status: {
      description: "Read-only: git status --short for the project.",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => runGit(["status", "--short", "--"], dirOf(ctx.directory)),
    },
    nightmare_git_diff: {
      description: "Read-only: git diff (capped, ref allowlisted). Never commits.",
      args: { type: "object", properties: { ref: { type: "string" }, maxBytes: { type: "number" } } },
      execute: async (a, ctx) => {
        // H-3: ref allowlist + option-terminator; H-2: byte clamp.
        // NOTE: ref goes BEFORE "--" (it is a commit, not a path).
        const rawRef = strArg(a.ref).trim()
        if (rawRef && !sanitizeRef(rawRef)) throw new Error("nightmare: unsafe git ref refused.")
        const safeRef = sanitizeRef(rawRef)
        const args = safeRef ? ["diff", safeRef, "--"] : ["diff", "--"]
        const out = await runGit(args, dirOf(ctx.directory))
        return out.slice(0, clampBytes(a.maxBytes, cfg.repo.maxBytes))
      },
    },
    nightmare_git_log: {
      description: "Read-only: git log --oneline (capped lines).",
      args: { type: "object", properties: { n: { type: "number" } } },
      execute: async (a, ctx) => {
        const n = Math.min(50, Math.max(1, Math.floor(numArg(a.n, 10))))
        return runGit(["log", "--oneline", "--max-count", String(n), "--"], dirOf(ctx.directory))
      },
    },
    nightmare_file_list: {
      description: "Scoped file listing (ignores node_modules/.git/dist, depth+count+time capped).",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => listFiles(dirOf(ctx.directory), cfg.repo.maxFiles, cfg.repo.maxDepth),
    },
    nightmare_file_read: {
      description: "Read-only single file read (byte-capped, root-jailed, symlink-checked).",
      args: {
        type: "object",
        properties: { path: { type: "string" }, maxBytes: { type: "number" } },
        required: ["path"],
      },
      execute: async (a, ctx) => {
        const root = dirOf(ctx.directory)
        const fh = await safeOpenJailed(root, strArg(a.path)) // H-1
        try {
          const buf = Buffer.alloc(clampBytes(a.maxBytes, cfg.repo.maxBytes)) // H-2
          const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
          return buf.subarray(0, bytesRead).toString("utf8")
        } finally { await fh.close() }
      },
    },
    nightmare_branch_list: {
      description: "Read-only: list local+remote branch names (allowlisted, capped at 200).",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => listBranches(dirOf(ctx.directory), { authToken: getGitTokenFromEnv() }),
    },
    nightmare_branch_create: {
      description: "Create a branch (requires confirm:true + private-repo check + audit).",
      args: {
        type: "object",
        properties: {
          name: { type: "string" }, baseRef: { type: "string" },
          confirm: { type: "boolean" }, reason: { type: "string" },
        },
        required: ["name", "confirm"],
      },
      execute: async (a, ctx) => {
        const root = dirOf(ctx.directory)
        bindRepoRoot(root)
        return createBranch(root, strArg(a.name), {
          baseRef: typeof a.baseRef === "string" && a.baseRef ? a.baseRef : undefined,
          auth: { confirm: a.confirm === true, reason: typeof a.reason === "string" ? a.reason : undefined },
          authToken: getGitTokenFromEnv(), // env-only credential, never argv/disk/log
        })
      },
    },
    nightmare_repo_read: {
      description: "Scoped file read inside repo root (realpath-checked, byte-capped).",
      args: {
        type: "object",
        properties: { path: { type: "string" }, maxBytes: { type: "number" } },
        required: ["path"],
      },
      execute: async (a, ctx) => readFileScoped(dirOf(ctx.directory), strArg(a.path), {
        maxBytes: clampBytes(a.maxBytes, cfg.repo.maxBytes),
      }),
    },
    nightmare_repo_write: {
      description: "Scoped file write inside repo root (requires confirm:true + private-repo check + audit).",
      args: {
        type: "object",
        properties: {
          path: { type: "string" }, content: { type: "string" },
          confirm: { type: "boolean" }, reason: { type: "string" },
        },
        required: ["path", "content", "confirm"],
      },
      execute: async (a, ctx) => {
        const root = dirOf(ctx.directory)
        bindRepoRoot(root)
        return writeFileScoped(root, strArg(a.path), strArg(a.content), {
          auth: { confirm: a.confirm === true, reason: typeof a.reason === "string" ? a.reason : undefined },
          authToken: getGitTokenFromEnv(), // env-only credential, never argv/disk/log
        })
      },
    },
    nightmare_ci_preview: {
      description: "Render restricted CI template + preview diff (read-only, never writes).",
      args: {
        type: "object",
        properties: {
          template: { type: "string", enum: ["node-ci"] },
          nodeVersion: { type: "string", enum: ["18", "20", "22"] },
        },
        required: ["template"],
      },
      execute: async (a, ctx) => {
        const t = strArg(a.template)
        if (t !== "node-ci") throw new Error("nightmare: CI template not in allowlist (only: node-ci).")
        const template: CiTemplateName = t
        const nv = strArg(a.nodeVersion)
        return previewCiWrite(dirOf(ctx.directory), template, {
          ...(nv === "18" || nv === "20" || nv === "22" ? { nodeVersion: nv } : {}),
        })
      },
    },
    nightmare_ci_apply: {
      description: "Write restricted CI template to fixed path (requires confirm:true + private-repo check + audit).",
      args: {
        type: "object",
        properties: {
          template: { type: "string", enum: ["node-ci"] },
          nodeVersion: { type: "string", enum: ["18", "20", "22"] },
          confirm: { type: "boolean" }, reason: { type: "string" },
        },
        required: ["template", "confirm"],
      },
      execute: async (a, ctx) => {
        const root = dirOf(ctx.directory)
        bindRepoRoot(root)
        const t = strArg(a.template)
        if (t !== "node-ci") throw new Error("nightmare: CI template not in allowlist (only: node-ci).")
        const template: CiTemplateName = t
        const nv = strArg(a.nodeVersion)
        return applyCiConfig(root, {
          template,
          ...(nv === "18" || nv === "20" || nv === "22" ? { vars: { nodeVersion: nv } } : {}),
          auth: { confirm: a.confirm === true, reason: typeof a.reason === "string" ? a.reason : undefined },
          authToken: getGitTokenFromEnv(), // env-only credential, never argv/disk/log
        })
      },
    },
    // Commit strategy: default builds expose preview only. Autonomous commit exists
    // solely when autoCommit:true AND budget/disabled gates pass.
    nightmare_commit_preview: {
      description: "Show git status+diffstat for approval. Never commits.",
      args: { type: "object", properties: {} },
      execute: async (_a, ctx) => commitPreview(dirOf(ctx.directory)),
    },
  }
  if (cfg.autoCommit) {
    tools.nightmare_commit = {
      description: "Commit staged changes only (never add -A). Requires private-repo check. Gated by budget + disabledTools.",
      args: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
      execute: async (a, ctx) => {
        // H-7: staged-only, no `git add -A`. No local budget check: the
        // before-gate already refuses hard-killed sessions (incl. commit).
        if (isDisabled(effectiveCfg(sidOf(ctx as { sessionID?: string })), "nightmare_commit")) {
          throw new Error(disabledMessage("nightmare_commit"))
        }
        const msg = strArg(a.message).trim()
        if (!msg) throw new Error("nightmare: empty commit message refused.")
        if (!COMMIT_MSG_RE.test(msg)) throw new Error("nightmare: commit message contains unsafe characters.")
        const root = dirOf(ctx.directory)
        await assertPrivateRepo(root)
        const staged = await runGit(["diff", "--cached", "--name-only", "--"], root)
        if (!staged.trim()) throw new Error("nightmare: nothing staged — stage explicit files first (never add -A).")
        if (/\.env(\.|$)|secrets?|credentials?|\.pem$|\.key$/im.test(staged)) {
          throw new Error("nightmare: staged files look secret-bearing — commit refused.")
        }
        return runGit(["commit", "-m", msg, "--"], root)
      },
    }
  }
  return tools
}
