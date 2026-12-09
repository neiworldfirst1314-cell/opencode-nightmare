// src/repoOps.ts — 仓库分支 / 文件读写 / CI 受限写入 + 凭证门（独立车道模块）。
// 由 Orchestrator 合入接线，本文件不自启动、不修改 src/index.ts。
// 风格对齐 src/index.ts：execFile 数组参数 + "--" 分隔 + 零运行时依赖，仅 Node 内置。
//
// 凭证铁律（强制）：
//   1. 用户凭证只从环境变量读取：GH_TOKEN / NIGHTMARE_GIT_TOKEN，内存短时使用；
//   2. 不硬编码、不落盘、不进日志、不拼进命令行参数（argv/ps 可见面禁止出现秘密）；
//   3. git 认证只走 env 通道：GIT_CONFIG_* env 注入 http.extraHeader，或 GIT_ASKPASS；
//   4. 每次写操作必须显式授权参数（confirm:true），并记录一条无秘密审计行。

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";

// ---------------------------------------------------------------- 配置（上限可配）

export interface RepoOpsLimits {
  /** 单次读上限（字节）。默认 65_536，与 index.ts repo.maxBytes 对齐。 */
  maxReadBytes: number;
  /** 单次写上限（字节）。默认 65_536，读写双上限。 */
  maxWriteBytes: number;
  /** 流式分块大小（字节）。默认 64 * 1024。 */
  chunkSize: number;
  /** 分支名最大长度。默认 128。 */
  maxBranchLen: number;
}

export const DEFAULT_REPO_OPS_LIMITS: RepoOpsLimits = {
  maxReadBytes: 65_536,
  maxWriteBytes: 65_536,
  chunkSize: 64 * 1024,
  maxBranchLen: 128,
};

export function resolveLimits(partial?: Partial<RepoOpsLimits>): RepoOpsLimits {
  const l: RepoOpsLimits = { ...DEFAULT_REPO_OPS_LIMITS, ...(partial ?? {}) };
  if (!Number.isFinite(l.maxReadBytes) || l.maxReadBytes <= 0) l.maxReadBytes = DEFAULT_REPO_OPS_LIMITS.maxReadBytes;
  if (!Number.isFinite(l.maxWriteBytes) || l.maxWriteBytes <= 0) l.maxWriteBytes = DEFAULT_REPO_OPS_LIMITS.maxWriteBytes;
  if (!Number.isFinite(l.chunkSize) || l.chunkSize <= 0) l.chunkSize = DEFAULT_REPO_OPS_LIMITS.chunkSize;
  l.chunkSize = Math.min(l.chunkSize, 256 * 1024); // 内存 guard：单块不放大
  return l;
}

// ---------------------------------------------------------------- 凭证门（只走 env，内存短时）

/** 允许的凭证环境变量名（按优先级）。 */
export const CREDENTIAL_ENV_NAMES = ["NIGHTMARE_GIT_TOKEN", "GH_TOKEN"] as const;

/** 只从环境变量取 token；返回后调用方不得打印、不得落盘、不得拼进 argv。 */
export function getGitTokenFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const k of CREDENTIAL_ENV_NAMES) {
    const v = env[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return null;
}

/** 日志脱敏：宁可误杀，不可泄露。 */
export function sanitizeForLog(s: string): string {
  return s.replace(/gh[op]_[A-Za-z0-9_]+/g, "[REDACTED]").replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
}

/**
 * git 认证 env 叠加层：token 只进 env，不进 argv。
 * 原理：git 读取 GIT_CONFIG_COUNT / GIT_CONFIG_KEY_* / GIT_CONFIG_VALUE_* 作为
 * 临时配置，等价于 -c http.extraHeader="Authorization: Bearer ***"，但避开了
 * 命令行参数（ps / 审计日志不可见）。无 token 时返回空对象（匿名模式）。
 */
export function gitAuthEnvOverlay(token: string | null): Record<string, string> {
  if (!token) return {};
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: "Authorization: Bearer " + token,
  };
}

// ---------------------------------------------------------------- 安全 exec（数组参数 + -- 分隔）

function runGitSafe(
  args: string[],
  cwd: string,
  opts: { authToken?: string | null; timeoutMs?: number } = {},
): Promise<string> {
  const token = opts.authToken ?? null;
  const env = token ? { ...process.env, ...gitAuthEnvOverlay(token) } : { ...process.env };
  // token 只存在于 env，不会出现在 args；此处绝不记录 token。
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, timeout: opts.timeoutMs ?? 15_000, maxBuffer: 4 * 1024 * 1024, env }, (err, stdout, stderr) => {
      if (err) reject(new Error(sanitizeForLog((stderr as string)?.trim() || err.message)));
      else resolve(stdout as string);
    });
  });
}

function runGhSafe(
  args: string[],
  cwd: string,
  opts: { authToken?: string | null; timeoutMs?: number } = {},
): Promise<string> {
  const token = opts.authToken ?? null;
  // gh 自动读取 GH_TOKEN env；显式透传但不拼进 argv。
  const env = { ...process.env };
  if (token && !env.GH_TOKEN && !env.NIGHTMARE_GIT_TOKEN) env.GH_TOKEN = token;
  return new Promise((resolve, reject) => {
    execFile("gh", args, { cwd, timeout: opts.timeoutMs ?? 15_000, maxBuffer: 2 * 1024 * 1024, env }, (err, stdout, stderr) => {
      if (err) reject(new Error(sanitizeForLog((stderr as string)?.trim() || err.message)));
      else resolve(stdout as string);
    });
  });
}

// ---------------------------------------------------------------- 分支名校验（白名单）

const BRANCH_RE = /^[A-Za-z0-9/_.-]+$/;

/** 分支/ref 白名单：只允许 [A-Za-z0-9/_.-]，且禁止 "--" 与 ".."。 */
export function isValidBranchName(name: unknown): boolean {
  if (typeof name !== "string" || name.length === 0 || name.length > DEFAULT_REPO_OPS_LIMITS.maxBranchLen) return false;
  if (!BRANCH_RE.test(name)) return false;
  if (name.includes("--") || name.includes("..")) return false;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".lock")) return false;
  if (name.includes("//")) return false;
  return true;
}

export function assertValidBranchName(name: unknown): asserts name is string {
  if (!isValidBranchName(name)) {
    throw new Error(
      'nightmare: 非法分支名（只允许 [A-Za-z0-9/_.-]，且禁止 "--"、".."）。示例：feature/login-v2。',
    );
  }
}

// ---------------------------------------------------------------- 目标仓库校验（显式 root 参数，无全局可变绑定）
//
// 历史兼容说明：bindRepoRoot / getBoundRepoRoot 保留导出签名，调用方无需改代码。
// 现不再维护模块全局 boundRepoRoot；bindRepoRoot 退化为纯校验函数（绝对路径→
// resolve 后返回，无副作用）；getBoundRepoRoot 恒返回 null（兼容旧判空逻辑）；
// assertBound 仅校验本次传入的 cwd/root 为绝对路径。真正的写前门仍是
// verifyTargetRepo 的 origin + private 双校验 + 各操作的 resolveInRoot 实链门。

/** 兼容校验函数：只校验绝对路径并返回 resolve 结果，不再绑定全局。 */
export function bindRepoRoot(root: string): string {
  if (typeof root !== "string" || !path.isAbsolute(root)) {
    throw new Error("nightmare: bindRepoRoot 需要绝对路径。");
  }
  return path.resolve(root);
}

/** 兼容保留：恒返回 null（已无全局绑定，调用方判空逻辑保持可用）。 */
export function getBoundRepoRoot(): string | null {
  return null;
}

function assertBound(cwd: string): string {
  if (typeof cwd !== "string" || cwd.length === 0 || !path.isAbsolute(cwd)) {
    throw new Error("nightmare: 目标路径须为绝对路径，写操作拒绝。");
  }
  return path.resolve(cwd);
}

export interface PrivateCheck {
  ok: boolean;
  isPrivate: boolean | null;
  remote: string;
  detail: string;
}

/**
 * 写前校验：已绑定仓库根 + private 属性。
 * 顺序：git remote get-url origin → gh repo view --json isPrivate（token 走 env）。
 * 任何一步失败即拒绝，并提示用户提供私库 URL（不泄露远端细节到审计外）。
 */
export async function verifyTargetRepo(
  cwd: string,
  opts: { authToken?: string | null } = {},
): Promise<PrivateCheck> {
  assertBound(cwd);
  const token = opts.authToken ?? getGitTokenFromEnv();
  let remote = "";
  try {
    remote = (await runGitSafe(["remote", "get-url", "origin"], cwd, { authToken: token })).trim();
  } catch {
    throw new Error(
      "nightmare: 目标仓库校验失败（无 origin 远端），写操作拒绝。请提供已授权的私库 URL 并确认已绑定仓库根后再试。",
    );
  }
  try {
    const raw = await runGhSafe(["repo", "view", "--json", "isPrivate", "--jq", ".isPrivate"], cwd, { authToken: token });
    const isPrivate = raw.trim() === "true";
    if (!isPrivate) {
      throw new Error(
        "nightmare: 目标仓库非 private（或可见性未知），写操作拒绝。请提供私库 URL（gh repo view 确认 isPrivate=true）后再试。",
      );
    }
    return { ok: true, isPrivate: true, remote, detail: "private confirmed via gh repo view" };
  } catch (e) {
    if (e instanceof Error && e.message.includes("非 private")) throw e;
    throw new Error(
      "nightmare: 目标仓库 private 属性校验失败（gh repo view 不可用或认证不足），写操作拒绝。请提供私库 URL 并确认 GH_TOKEN/NIGHTMARE_GIT_TOKEN 已注入后再试。",
    );
  }
}

// ---------------------------------------------------------------- 路径门（root 内 + realpath 防 symlink 越界）

export interface IsWithinPathOptions {
  /** 大小写不敏感比较。默认：process.platform === "win32"（Windows 路径不区分大小写）。 */
  caseInsensitive?: boolean;
  /** 路径分隔符。默认 path.sep；仅接受单字符 "/" 或 "\\"。 */
  sep?: string;
}

/**
 * 纯字符串边界判定：child 是否等于 parent 或位于 parent 之下。
 *
 * 语义：
 * - 两侧先去尾部多余分隔符（lone root "/" / "C:\" 保留为根）；
 * - child === parent（可含大小写折叠），或 child 以 parent + sep 开头（parent 已是根时直接前缀）；
 * - sep 为 "\\" 时同时把 "/" 视为分隔符（Windows API 两者等价），便于混合写法；
 * - 任一侧出现 ".." 段一律返回 false（fail-closed）；调用方须传 resolve 后的绝对路径。
 *
 * 约束：不访问文件系统、不调用 path.resolve/path.normalize；不做 8.3 短名、UNC
 * 共享别名、`\\?\` 前缀的等价换算（这些场景请先 realpath 归一）。
 * 单测可用 win32 风格字符串：`isWithinPath("c:\\repo\\src", "C:\\Repo", { caseInsensitive: true, sep: "\\" })`。
 */
export function isWithinPath(child: string, parent: string, opts: IsWithinPathOptions = {}): boolean {
  if (typeof child !== "string" || typeof parent !== "string") return false;
  if (child.length === 0 || parent.length === 0) return false;
  const sep = opts.sep ?? path.sep;
  if (sep !== "/" && sep !== "\\") return false;
  const caseInsensitive = opts.caseInsensitive ?? process.platform === "win32";

  const normalize = (p: string): string => {
    const s = sep === "\\" ? p.replace(/\//g, "\\") : p;
    let end = s.length;
    while (end > 0 && s[end - 1] === sep) end -= 1;
    if (end === 0) return sep; // 纯分隔符输入 → 该文件系统根
    const out = s.slice(0, end);
    // 盘符根 "C:\"：尾部隔符被剥掉后补回，保持根形态
    if (end < s.length && sep === "\\" && out.length === 2 && /^[A-Za-z]:$/.test(out)) return out + sep;
    return out;
  };

  const normChild = normalize(child);
  const normParent = normalize(parent);
  const hasDotDot = (p: string): boolean => p.split(sep).some((seg) => seg === "..");
  if (hasDotDot(normChild) || hasDotDot(normParent)) return false;

  const fold = (p: string): string => (caseInsensitive ? p.toLowerCase() : p);
  const c = fold(normChild);
  const par = fold(normParent);
  if (c === par) return true;
  const prefix = par.endsWith(sep) ? par : par + sep;
  return c.startsWith(prefix);
}

function joinLexical(root: string, rel: string): string {
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, rel);
  if (!isWithinPath(abs, absRoot)) {
    throw new Error("nightmare: 路径越界（root 外），拒绝。");
  }
  return abs;
}

function isBoundaryError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.includes("路径越界") || msg.includes("symlink 越界");
}

/** 解析 symlink 后二次校验，确保真实路径仍在 root 内。越界/异常一律原样抛出，禁止回退词法路径。 */
async function resolveInRoot(root: string, rel: string): Promise<string> {
  if (typeof rel !== "string" || rel.length === 0) throw new Error("nightmare: 路径为空，拒绝。");
  const abs = joinLexical(root, rel); // 词法越界在此直接抛出
  const dir = path.dirname(abs);
  let realDir: string;
  try {
    realDir = await fs.realpath(dir);
  } catch (e) {
    if (isBoundaryError(e)) throw e; // symlink 越界不得当“不存在”处理
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return abs; // 父目录不存在（新建文件）：词法校验已通过
    throw e;
  }
  const realAbs = path.join(realDir, path.basename(abs));
  const absRoot = path.resolve(root);
  let realRoot = absRoot;
  try {
    realRoot = await fs.realpath(absRoot);
  } catch (e) {
    if (isBoundaryError(e)) throw e;
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
    /* root 不存在则用词法根 */
  }
  if (!isWithinPath(realAbs, realRoot)) {
    throw new Error("nightmare: symlink 越界（realpath 落在 root 外），拒绝。");
  }
  // 文件自身若已存在且是 symlink，解析后再验一次；仅 ENOENT（不存在）回退，其余原样抛出。
  try {
    const realSelf = await fs.realpath(abs);
    if (!isWithinPath(realSelf, realRoot)) {
      throw new Error("nightmare: symlink 越界（文件实链落在 root 外），拒绝。");
    }
    return realSelf;
  } catch (e) {
    if (isBoundaryError(e)) throw e;
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return realAbs;
    throw e;
  }
}

// ---------------------------------------------------------------- 文件读写（双上限 + 分块/流式，上限可配）

export interface FileReadResult {
  path: string;
  bytes: number;
  truncated: boolean;
  content: string;
}

/** 分块流式读：按 chunkSize 切片，累计不超过 maxReadBytes。 */
export async function readFileScoped(
  root: string,
  rel: string,
  opts: { maxBytes?: number; limits?: Partial<RepoOpsLimits> } = {},
): Promise<FileReadResult> {
  const limits = resolveLimits(opts.limits);
  const maxBytes = opts.maxBytes ?? limits.maxReadBytes;
  const abs = await resolveInRoot(root, rel);
  const st = await fs.stat(abs).catch(() => {
    throw new Error("nightmare: 文件不存在或不可读，拒绝。");
  });
  if (!st.isFile()) throw new Error("nightmare: 非普通文件，拒绝读取。");
  const fh = await fs.open(abs, "r");
  try {
    const out: Buffer[] = [];
    let total = 0;
    let truncated = false;
    const size = Math.min(limits.chunkSize, maxBytes);
    for (;;) {
      const buf = Buffer.alloc(Math.min(size, maxBytes - total));
      if (buf.length === 0) {
        truncated = true;
        break;
      }
      const { bytesRead } = await fh.read(buf, 0, buf.length, total);
      if (bytesRead === 0) break;
      out.push(buf.subarray(0, bytesRead));
      total += bytesRead;
      if (total >= maxBytes) {
        // 探测是否还有剩余字节
        const probe = Buffer.alloc(1);
        const r = await fh.read(probe, 0, 1, total);
        if (r.bytesRead > 0) truncated = true;
        break;
      }
    }
    return { path: path.relative(path.resolve(root), abs), bytes: total, truncated, content: Buffer.concat(out).toString("utf8") };
  } finally {
    await fh.close();
  }
}

export interface WriteAuth {
  /** 显式授权：必须为 true，否则拒绝一切写操作。 */
  confirm: boolean;
  /** 可选事由，进入审计行（无秘密）。 */
  reason?: string;
}

function assertWriteAuth(auth: WriteAuth | undefined, what: string): void {
  if (!auth || auth.confirm !== true) {
    throw new Error(`nightmare: 写操作 "${what}" 缺少显式授权（confirm:true），拒绝。先 preview，确认后再试。`);
  }
}

export interface FileWriteResult {
  path: string;
  bytes: number;
  audit: string;
}

/** 分块流式写：content 按 chunkSize 切片写入，写前验双上限 + 授权 + 仓库校验。 */
export async function writeFileScoped(
  root: string,
  rel: string,
  content: string,
  opts: { auth: WriteAuth; limits?: Partial<RepoOpsLimits>; skipRepoVerify?: boolean; authToken?: string | null },
): Promise<FileWriteResult> {
  assertWriteAuth(opts.auth, `write:${rel}`);
  const limits = resolveLimits(opts.limits);
  const byteLen = Buffer.byteLength(content, "utf8");
  if (byteLen > limits.maxWriteBytes) {
    throw new Error(
      `nightmare: 写入超限（${byteLen} > maxWriteBytes=${limits.maxWriteBytes}），拒绝。请拆分写入或上调上限。`,
    );
  }
  if (!opts.skipRepoVerify) await verifyTargetRepo(root, { authToken: opts.authToken });
  // 预校验（词法 + 实链）：失败即抛，不继续。
  const preAbs = await resolveInRoot(root, rel);
  await fs.mkdir(path.dirname(preAbs), { recursive: true });
  // 双校验收敛 TOCTOU：mkdir 后、open 前紧贴再验一次，取最新实链路径打开。
  const abs = await resolveInRoot(root, rel);
  const fh = await fs.open(abs, "w");
  try {
    // 打开后确认常规文件（防 symlink/目录/fifo 替换）。
    const st = await fh.stat();
    if (!st.isFile()) throw new Error("nightmare: 非普通文件，拒绝写入。");
    const buf = Buffer.from(content, "utf8");
    for (let off = 0; off < buf.length; off += limits.chunkSize) {
      await fh.write(buf.subarray(off, off + limits.chunkSize));
    }
  } finally {
    await fh.close();
  }
  const audit = recordAudit({ op: "file.write", target: sanitizeForLog(rel), bytes: byteLen, reason: opts.auth.reason });
  return { path: path.relative(path.resolve(root), abs), bytes: byteLen, audit };
}

// ---------------------------------------------------------------- 分支操作

export async function listBranches(root: string, opts: { authToken?: string | null } = {}): Promise<string[]> {
  // 只读：列举本地 + 远端分支名（清洗后返回）。选项须在 -- 之前。
  const out = await runGitSafe(["branch", "--list", "--all", "--"], root, { authToken: opts.authToken ?? null });
  return out
    .split("\n")
    .map((l) => l.replace(/^[\s*+]+/, "").trim().replace(/^remotes\//, ""))
    .filter((l) => Boolean(l) && !l.includes("->"))
    .slice(0, 200);
}

export interface BranchCreateResult {
  branch: string;
  audit: string;
}

/** 创建分支：名校验 + ref 白名单 + 显式授权 + 仓库校验。git 用 execFile 数组参数。 */
export async function createBranch(
  root: string,
  name: string,
  opts: { baseRef?: string; auth: WriteAuth; authToken?: string | null } = {} as never,
): Promise<BranchCreateResult> {
  assertValidBranchName(name);
  assertWriteAuth(opts.auth, `branch:${String(name)}`);
  if (opts.baseRef !== undefined) assertValidBranchName(opts.baseRef); // ref 白名单
  await verifyTargetRepo(root, { authToken: opts.authToken });
  const token = opts.authToken ?? getGitTokenFromEnv();
  const args = opts.baseRef
    ? ["branch", "--", name, opts.baseRef]
    : ["branch", "--", name];
  await runGitSafe(args, root, { authToken: token }).catch((e: Error) => {
    throw new Error(`nightmare: 创建分支失败：${sanitizeForLog(e.message)}`);
  });
  const audit = recordAudit({ op: "branch.create", target: name, reason: opts.auth.reason });
  return { branch: name, audit };
}

// ---------------------------------------------------------------- CI 受限模板（固定路径 + preview→confirm）

/** CI 只允许写入此固定路径。 */
export const CI_TARGET_PATH = ".github/workflows/nightmare-ci.yml";

/** 受限模板 allowlist：key → 模板文件名（config/ci-templates 下）。不接受任意路径。 */
export const ALLOWED_CI_TEMPLATES = {
  "node-ci": "node-ci.yml",
} as const;

export type CiTemplateName = keyof typeof ALLOWED_CI_TEMPLATES;

export interface CiRenderVars {
  /** 受限变量：仅允许以下枚举。 */
  nodeVersion?: "18" | "20" | "22";
}

function renderCiTemplate(name: CiTemplateName, vars: CiRenderVars = {}): string {
  // 模板本体在 config/ci-templates/*.yml；此处内嵌同源渲染（离线可用），以文件为准。
  const node = vars.nodeVersion ?? "20";
  if (!["18", "20", "22"].includes(node)) throw new Error("nightmare: 非法 nodeVersion（仅允许 18/20/22）。");
  if (name === "node-ci") {
    return [
      `# nightmare restricted CI template: node-ci (node ${node})`,
      `# 生成器：src/repoOps.ts。禁止手写 workflow 直写，只能经此模板落盘。`,
      `name: nightmare-ci`,
      `on:`,
      `  push:`,
      `    branches: ["**"]`,
      `  pull_request:`,
      `jobs:`,
      `  build:`,
      `    runs-on: ubuntu-latest`,
      `    steps:`,
      `      - uses: actions/checkout@v4`,
      `      - uses: actions/setup-node@v4`,
      `        with:`,
      `          node-version: "${node}"`,
      `          cache: npm`,
      `      - run: npm ci || npm install`,
      `      - run: npm run typecheck --if-present`,
      `      - run: npm test --if-present`,
      ``,
    ].join("\n");
  }
  throw new Error(`nightmare: 未知 CI 模板 "${String(name)}"（仅允许：${Object.keys(ALLOWED_CI_TEMPLATES).join(", ")}）。`);
}

export interface CiPreview {
  target: string;
  template: CiTemplateName;
  content: string;
  /** preview diff：旧内容 vs 新内容的行级简示（只读，不写盘）。 */
  diffPreview: string;
}

function simpleDiffPreview(oldText: string, newText: string, maxLines = 60): string {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  const out: string[] = [`--- a/${CI_TARGET_PATH}`, `+++ b/${CI_TARGET_PATH}`];
  const n = Math.max(a.length, b.length);
  let shown = 0;
  for (let i = 0; i < n && shown < maxLines; i++) {
    if (a[i] !== b[i]) {
      if (i < a.length) {
        out.push(`-${a[i]}`);
        shown++;
      }
      if (i < b.length && shown < maxLines) {
        out.push(`+${b[i]}`);
        shown++;
      }
    }
  }
  if (n > maxLines && shown >= maxLines) out.push(`... (truncated, total new lines=${b.length})`);
  return out.join("\n");
}

/** 步骤 1（只读）：渲染模板 + 输出 preview diff，不写盘。 */
export async function previewCiWrite(
  root: string,
  template: CiTemplateName,
  vars: CiRenderVars = {},
): Promise<CiPreview> {
  if (!(template in ALLOWED_CI_TEMPLATES)) {
    throw new Error(`nightmare: CI 模板不在 allowlist 内，拒绝（仅允许：${Object.keys(ALLOWED_CI_TEMPLATES).join(", ")}）。`);
  }
  const content = renderCiTemplate(template, vars);
  const abs = await resolveInRoot(root, CI_TARGET_PATH);
  let old = "";
  try {
    old = await fs.readFile(abs, "utf8");
  } catch { old = ""; }
  return { target: CI_TARGET_PATH, template, content, diffPreview: simpleDiffPreview(old, content) };
}

export interface CiApplyResult {
  target: string;
  bytes: number;
  audit: string;
}

/** 步骤 2（写）：必须先 preview，再凭显式 confirm:true 落盘到固定路径。 */
export async function applyCiConfig(
  root: string,
  opts: { template: CiTemplateName; vars?: CiRenderVars; auth: WriteAuth; limits?: Partial<RepoOpsLimits>; authToken?: string | null },
): Promise<CiApplyResult> {
  assertWriteAuth(opts.auth, `ci:${String(opts.template)}`);
  const preview = await previewCiWrite(root, opts.template, opts.vars);
  const res = await writeFileScoped(root, CI_TARGET_PATH, preview.content, {
    auth: opts.auth,
    limits: opts.limits,
  });
  return { target: res.path, bytes: res.bytes, audit: res.audit };
}

// ---------------------------------------------------------------- 审计（无秘密环形日志）

export interface AuditEntry {
  op: string;
  target: string;
  bytes?: number;
  reason?: string;
}

const AUDIT_RING: string[] = [];
const AUDIT_MAX = 200;

export function recordAudit(e: AuditEntry): string {
  const line = `[${new Date().toISOString()}] op=${e.op} target=${sanitizeForLog(e.target)}` +
    (typeof e.bytes === "number" ? ` bytes=${e.bytes}` : "") +
    (e.reason ? ` reason=${sanitizeForLog(e.reason).slice(0, 120)}` : "");
  AUDIT_RING.push(line);
  if (AUDIT_RING.length > AUDIT_MAX) AUDIT_RING.shift();
  return line;
}

export function recentAudits(n = 20): string[] {
  return AUDIT_RING.slice(-Math.max(1, Math.min(n, AUDIT_MAX)));
}

// ---------------------------------------------------------------- 接线片段（由 Orchestrator 合入 src/index.ts）
//
// Orchestrator 将以下 6 个工具定义并入 NightmarePlugin 的 tools 表（示例键名保持
// nightmare_ 前缀）。本文件只导出纯函数；host 接线层（budget/disabledTools 门控）
// 仍由 src/index.ts 统一负责，不要在此另起门控。

export interface RepoOpsToolDef {
  description: string;
  args: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  execute: (args: Record<string, unknown>, ctx: { directory?: string; sessionID?: string }) => Promise<unknown>;
}

/**
 * 接线表示例（Orchestrator 合入用，不在本模块内自动注册）：
 *
 * ```ts
 * import {
 *   listBranches, createBranch, readFileScoped, writeFileScoped,
 *   previewCiWrite, applyCiConfig, bindRepoRoot,
 * } from "./repoOps";
 *
 * // 在 NightmarePlugin 的 tools 表中追加：
 * tools.nightmare_branch_list = {
 *   description: "列举分支（只读，白名单校验）。",
 *   args: { type: "object", properties: {} },
 *   execute: async (_a, ctx) => listBranches(dirOf(ctx.directory)),
 * };
 * tools.nightmare_branch_create = {
 *   description: "创建分支（需 confirm:true + 私库校验 + 审计）。",
 *   args: { type: "object", properties: {
 *     name: { type: "string" }, baseRef: { type: "string" },
 *     confirm: { type: "boolean" }, reason: { type: "string" } }, required: ["name", "confirm"] },
 *   execute: async (a, ctx) => createBranch(dirOf(ctx.directory), String(a.name), {
 *     baseRef: typeof a.baseRef === "string" ? a.baseRef : undefined,
 *     auth: { confirm: a.confirm === true, reason: typeof a.reason === "string" ? a.reason : undefined },
 *   }),
 * };
 * tools.nightmare_repo_read = {
 *   description: "root 内文件读（realpath 防越界，字节上限）。",
 *   args: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
 *   execute: async (a, ctx) => readFileScoped(dirOf(ctx.directory), String(a.path)),
 * };
 * tools.nightmare_repo_write = {
 *   description: "root 内文件写（需 confirm:true + 私库校验 + 审计）。",
 *   args: { type: "object", properties: {
 *     path: { type: "string" }, content: { type: "string" },
 *     confirm: { type: "boolean" }, reason: { type: "string" } }, required: ["path", "content", "confirm"] },
 *   execute: async (a, ctx) => writeFileScoped(dirOf(ctx.directory), String(a.path), String(a.content), {
 *     auth: { confirm: a.confirm === true, reason: typeof a.reason === "string" ? a.reason : undefined },
 *   }),
 * };
 * tools.nightmare_ci_preview = {
 *   description: "CI 模板 preview diff（只读，不写盘）。",
 *   args: { type: "object", properties: { template: { type: "string", enum: ["node-ci"] } }, required: ["template"] },
 *   execute: async (a, ctx) => previewCiWrite(dirOf(ctx.directory), "node-ci", {}),
 * };
 * tools.nightmare_ci_apply = {
 *   description: "CI 模板落盘到固定路径（需 confirm:true + 私库校验 + 审计）。",
 *   args: { type: "object", properties: {
 *     template: { type: "string", enum: ["node-ci"] },
 *     confirm: { type: "boolean" }, reason: { type: "string" } }, required: ["template", "confirm"] },
 *   execute: async (a, ctx) => applyCiConfig(dirOf(ctx.directory), {
 *     template: "node-ci", auth: { confirm: a.confirm === true,
 *       reason: typeof a.reason === "string" ? a.reason : undefined },
 *   }),
 * };
 * ```
 */
export const REPO_OPS_WIRING_NOTE =
  "Orchestrator 合入点：src/index.ts NightmarePlugin tools 表，键名见上方注释示例。门控复用既有 disabledTools/budget，不另起。";
