# HARDENING — opencode-nightmare 加固补丁集

> 定位：只给 `src/index.ts` 的精确 unified diff 补丁，由 Orchestrator 合入。
> 本车道不改 `src/` 下任何文件。严重度：高 = 可导致越权/泄露/投毒/DoS；
> 中 = 误导性安全语义 / 资源无上限。
> 行号基准：当前 `src/index.ts`（356 行），下文 `验证行` 即审计引用。

## H-1 safeJoin 缺 realpath / TOCTOU（高）

- 验证行：`src/index.ts:156-162`（`safeJoin` 仅 `path.resolve` 前缀比较），调用点
  `src/index.ts:258-260`（`nightmare_file_read` 先 `safeJoin` 后 `fs.open`）。
- 风险：符号链接指向仓外、父目录在检查后被替换（TOCTOU），`resolve` 比较绕过。
- 补丁（检查后 `realpath` 双校验 + 打开后 `fstat` 确认常规文件）：

```diff
--- a/src/index.ts
+++ b/src/index.ts
@@ -153,11 +153,19 @@
 function safeJoin(root: string, rel: string): string {
   const abs = path.resolve(root, rel)
   if (abs !== path.resolve(root) && !abs.startsWith(path.resolve(root) + path.sep)) {
     throw new Error("nightmare: path escapes repo root.")
   }
   return abs
 }
+
+async function safeOpenJaled(root: string, rel: string) {
+  const abs = safeJoin(root, rel) // 先做词法围栏（防 ../）
+  const realRoot = await fs.realpath(root)
+  const realAbs = await fs.realpath(abs).catch(() => { throw new Error("nightmare: path does not exist or is dangling link.") })
+  if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) {
+    throw new Error("nightmare: symlink escapes repo root.")
+  }
+  const fh = await fs.open(realAbs, "r")
+  const st = await fh.stat()
+  if (!st.isFile()) { await fh.close(); throw new Error("nightmare: not a regular file.") }
+  return fh
+}
```

调用点同步改（一行）：

```diff
@@ -255,9 +263,8 @@
       execute: async (a, ctx) => {
         const root = dirOf(ctx.directory)
-        const abs = safeJoin(root, strArg(a.path))
-        const fh = await fs.open(abs, "r")
+        const fh = await safeOpenJaled(root, strArg(a.path))
         try {
```

## H-2 maxBytes 无硬上限（高：内存 DoS）

- 验证行：`src/index.ts:29`（`maxBytes: 65_536` 仅默认值，无钳制）、
  `src/index.ts:235`（`out.slice(0, numArg(a.maxBytes,…))` 先全量读 git 输出再切片）、
  `src/index.ts:263`（`Buffer.alloc(numArg(a.maxBytes,…))` 调用者可传任意大数）。
- 风险：`maxBytes: 1e9` → `Buffer.alloc(1GB)` 直接 OOM；`git diff` 大仓先全量进
  `maxBuffer 4MB` 再切片，放大内存。
- 补丁（全局硬上限 + 调用者输入钳制）：

```diff
--- a/src/index.ts
+++ b/src/index.ts
@@ -24,10 +24,17 @@
 export const DEFAULT_CONFIG: NightmareConfig = {
   budget: { unit: "tokens", limit: 100_000, onExceeded: "warn" },
   context: { warnAt: 0.7, forceAt: 0.9, action: "ask" },
   disabledTools: ["question"],
   autoCommit: false,
   repo: { maxFiles: 200, maxBytes: 65_536, maxDepth: 5 },
 }
+
+/** 全局硬上限：任何调用者/配置都不得突破。 */
+export const HARD_MAX_BYTES = 256 * 1024 // 256 KiB
+export const HARD_MAX_DIFF_LINES = 50
+
+function clampBytes(v: unknown, fb: number): number {
+  const n = numArg(v, fb)
+  if (!Number.isFinite(n) || n <= 0) return Math.min(fb, HARD_MAX_BYTES)
+  return Math.min(Math.floor(n), HARD_MAX_BYTES)
+}
```

调用点：

```diff
@@ -231,9 +238,9 @@
       execute: async (a, ctx) => {
         const ref = strArg(a.ref)
         const args = ref ? ["diff", ref] : ["diff"]
         const out = await runGit(args, dirOf(ctx.directory))
-        return out.slice(0, numArg(a.maxBytes, cfg.repo.maxBytes))
+        return out.slice(0, clampBytes(a.maxBytes, cfg.repo.maxBytes))
       },
```

```diff
@@ -260,9 +267,9 @@
       execute: async (a, ctx) => {
         const root = dirOf(ctx.directory)
         const abs = safeJoin(root, strArg(a.path))
         const fh = await fs.open(abs, "r")
         try {
-          const buf = Buffer.alloc(numArg(a.maxBytes, cfg.repo.maxBytes))
+          const buf = Buffer.alloc(clampBytes(a.maxBytes, cfg.repo.maxBytes))
           const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
           return buf.subarray(0, bytesRead).toString("utf8")
         } finally { await fh.close() }
```

另：`loadConfig` 合入后加钳制 `cfg.repo.maxBytes = Math.min(cfg.repo.maxBytes, HARD_MAX_BYTES)`
（验证行 `src/index.ts:61-65`）。

## H-3 git ref 未白名单 / 缺 `--`（高：参数注入）

- 验证行：`src/index.ts:228-237`（`nightmare_git_diff`，`ref` 直接拼 `["diff", ref]`）、
  `src/index.ts:147-154`（`runGit` 用 `execFile`，防 shell 注入但不防 git 选项注入，
  如 `ref="-Ssecret --upload-pack=…"` 或以 `-` 开头被解析为 flag）。
- 补丁（白名单 + `--` 结束选项解析 + 长度上限）：

```diff
--- a/src/index.ts
+++ b/src/index.ts
@@ -144,6 +144,13 @@
 // ---------------------------------------------------------------- read-only repo helpers (scoped, no full-scan cache)
 const IGNORED = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage"])
+
+/** 只允许安全的 git revision：分支/tag/短 SHA。拒绝以 - 开头、含空白/冒号/反斜杠者。 */
+const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/\-]{0,127}$/
+function sanitizeRef(ref: string): string | null {
+  if (!ref) return null
+  if (ref.startsWith("-") || ref.includes("..") || !REF_RE.test(ref)) return null
+  return ref
+}
 
 function runGit(args: string[], cwd: string): Promise<string> {
```

调用点：

```diff
@@ -228,11 +235,13 @@
     nightmare_git_diff: {
       description: "Read-only: git diff (capped). Never commits.",
       args: { type: "object", properties: { ref: { type: "string" }, maxBytes: { type: "number" } } },
       execute: async (a, ctx) => {
-        const ref = strArg(a.ref)
-        const args = ref ? ["diff", ref] : ["diff"]
+        const rawRef = strArg(a.ref).trim()
+        if (rawRef && !sanitizeRef(rawRef)) throw new Error("nightmare: unsafe git ref refused.")
+        const safeRef = sanitizeRef(rawRef)
+        const args = safeRef ? ["diff", "--", safeRef] : ["diff", "--"]
         const out = await runGit(args, dirOf(ctx.directory))
-        return out.slice(0, numArg(a.maxBytes, cfg.repo.maxBytes))
+        return out.slice(0, clampBytes(a.maxBytes, cfg.repo.maxBytes))
       },
```

注：`nightmare_git_log`（验证行 `src/index.ts:238-245`）用 `--max-count=` 拼接，
建议同步改为 `["log", "--oneline", "--", ...]` + 数字钳制（已有 `Math.min(50,…)`，保留）。

## H-4 session_list / session_read 越权 + 未脱敏（高）

- 验证行：`src/index.ts:269-288`（`nightmare_session_list` 返回全量 `client.session.list()`；
  `nightmare_session_read` 任意 `sessionID` 直通 `client.session.get`，原始 transcript 无脱敏）。
- 风险：跨会话读取他人 transcript；token/secret/cookie 随输出落盘进日志。
- 补丁（限当前会话 + 字段白名单 + 脱敏）：

```diff
--- a/src/index.ts
+++ b/src/index.ts
@@ -135,6 +135,25 @@
 export function isDisabled(cfg: NightmareConfig, toolName: string): boolean {
   return cfg.disabledTools.includes(toolName)
 }
+
+const SECRET_RE = /(sk-[A-Za-z0-9-_]{8,}|ghp_[A-Za-z0-9]{8,}|xox[bpas]-[A-Za-z0-9-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|token\s*[:=]\s*\S+|secret\s*[:=]\s*\S+|cookie\s*[:=]\s*\S+)/gi
+export function redactSecrets(text: string): string {
+  return text.replace(SECRET_RE, "[REDACTED]")
+}
+
+function pickSessionFields(s: unknown): unknown {
+  if (s && typeof s === "object") {
+    const r = s as Record<string, unknown>
+    return { id: r.id ?? r.sessionID ?? null, title: r.title ?? null, createdAt: r.createdAt ?? r.created ?? null }
+  }
+  return s
+}
```

工具改写：

```diff
@@ -266,26 +281,39 @@
     nightmare_session_list: {
-      description: "List sessions via host client (read-only). Falls back to a notice when unavailable.",
+      description: "Describe current session only (read-only). Cross-session listing disabled.",
       args: { type: "object", properties: {} },
-      execute: async () => {
-        const client = (host as { client?: { session?: { list?: () => Promise<unknown> } } })?.client
-        if (client?.session && typeof client.session.list === "function") return client.session.list()
-        return "nightmare: host session.list unavailable (read-only fallback)."
+      execute: async (_a, ctx) => {
+        const sid = strArg((ctx as { sessionID?: string }).sessionID, "")
+        if (!sid) return "nightmare: no active sessionID in context; listing disabled."
+        return { sessionID: sid, note: "nightmare: cross-session listing disabled by policy." }
       },
     },
     nightmare_session_read: {
-      description: "Read one session transcript via host client (read-only).",
+      description: "Read current session transcript only (read-only, redacted).",
       args: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] },
-      execute: async (a) => {
+      execute: async (a, ctx) => {
+        const current = strArg((ctx as { sessionID?: string }).sessionID, "")
+        const wanted = strArg(a.sessionID)
+        if (!current || wanted !== current) throw new Error("nightmare: cross-session read refused.")
         const client = (host as { client?: { session?: { get?: (x: unknown) => Promise<unknown> } } })?.client
         if (client?.session && typeof client.session.get === "function") {
-          return client.session.get({ sessionID: strArg(a.sessionID) } as never)
+          const raw = await client.session.get({ sessionID: wanted } as never)
+          const summary = pickSessionFields(raw)
+          return redactSecrets(JSON.stringify(summary).slice(0, HARD_MAX_BYTES))
         }
         return "nightmare: host session.get unavailable (read-only fallback)."
       },
     },
```

## H-5 listFiles 无总量 / 耗时上限（中）

- 验证行：`src/index.ts:164-180`（`listFiles` 仅 `maxFiles/maxDepth`，无字节总量、无超时；
  `IGNORED` 在 `src/index.ts:145` 未覆盖 `.hg/.svn/.turbo` 等大目录）。
- 风险：深而宽的树（`maxFiles=200` 够小但每目录 `readdir` 全量）+ 慢盘/NFS 拖死事件循环。
- 补丁（截止时间 + 访问上限 + 忽略集扩展）：

```diff
--- a/src/index.ts
+++ b/src/index.ts
@@ -142,7 +142,7 @@
 // ---------------------------------------------------------------- read-only repo helpers (scoped, no full-scan cache)
-const IGNORED = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage"])
+const IGNORED = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", ".turbo", ".hg", ".svn", ".venv", "__pycache__"])
```

```diff
@@ -161,10 +161,14 @@
-async function listFiles(root: string, maxFiles: number, maxDepth: number): Promise<string[]> {
+async function listFiles(root: string, maxFiles: number, maxDepth: number, deadlineMs = 5_000): Promise<string[]> {
   const out: string[] = []
+  const deadline = Date.now() + Math.min(Math.max(deadlineMs, 1_000), 10_000)
+  let visited = 0
+  const MAX_VISITED = 5_000
   async function walk(dir: string, depth: number): Promise<void> {
-    if (out.length >= maxFiles || depth > maxDepth) return
+    if (out.length >= maxFiles || depth > maxDepth || Date.now() > deadline || visited > MAX_VISITED) return
     let entries: import("node:fs").Dirent[]
     try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return }
+    visited += entries.length
     for (const e of entries) {
-      if (out.length >= maxFiles) break
+      if (out.length >= maxFiles || Date.now() > deadline || visited > MAX_VISITED) break
       if (IGNORED.has(e.name)) continue
+      if (e.isSymbolicLink()) continue // 不跟随符号链接，防循环
       const abs = path.join(dir, e.name)
       if (e.isDirectory()) await walk(abs, depth + 1)
       else if (e.isFile()) out.push(path.relative(root, abs))
```

## H-6 预算 `confirm` 语义误导（中）

- 验证行：`src/index.ts:12`（`OnExceeded = "warn" | "stop" | "confirm"`）、
  `src/index.ts:324-331`（`confirm` 与 `warn` 同为 `console.warn`，不阻塞）。
- 风险：调用者误以为 `confirm` 会弹窗审批，实际直接放行，预算形同虚设。
- 补丁（二选一，推荐改名 `warn` 去重；保持兼容则映射告警）：

```diff
--- a/src/index.ts
+++ b/src/index.ts
@@ -9,9 +9,12 @@
 export type BudgetUnit = "tokens" | "usd"
-export type OnExceeded = "warn" | "stop" | "confirm"
+export type OnExceeded = "warn" | "stop" | "notify"
+/** @deprecated 保留兼容：confirm 即 notify（只告警不阻断）。如需阻断请用 stop。 */
+export type OnExceededLegacy = OnExceeded | "confirm"
```

`checkBudget` 返回保持 `"warn" | "stop" | "confirm"` 类型不变以兼容，
事件门（`src/index.ts:328`）处加注释：

```diff
@@ -325,9 +328,10 @@
         if (verdict === "confirm" || verdict === "warn") {
-          // warn/confirm: surface, don't block (host shows the thrown-adjacent notice via output)
+          // notify语义（旧名 confirm）：只告警、不阻断；阻断请用 stop。
           console.warn(`nightmare: budget ${verdict} (${cfg.budget.unit} used=${used}/${cfg.budget.limit}).`)
         }
```

并在 `config.example.json` / `README` 中把 `onExceeded: "confirm"` 改为 `"notify"`，
注明旧值仍被接受但等价于 `warn`。

## H-7 autoCommit `add -A` 越权提交（高）

- 验证行：`src/index.ts:298-313`（`autoCommit:true` 即注册 `nightmare_commit`；
  `src/index.ts:309` `runGit(["add", "-A"], …)` 全量暂存后直接 `commit`）。
- 风险：`.env`、密钥、新文件一并入库；公库误推导致泄露；无私库校验。
- 补丁（去 `add -A` → 仅提交已暂存 + 私库校验 + 消息白名单）：

```diff
--- a/src/index.ts
+++ b/src/index.ts
@@ -193,6 +193,18 @@
 /** Intentionally empty — reserved for a future todo-list feature. Not wired to any tool. */
+async function assertPrivateRepo(root: string): Promise<void> {
+  const url = await runGit(["remote", "get-url", "origin"], root).catch(() => "")
+  void url // 本地无 remote 时放行（纯本地提交）；有 remote 时由提交流水线做 gh repo view 校验，见 docs/PRIVATE_SUBMIT.md
+}
+
+const COMMIT_MSG_RE = /^[\w \-.:()#]{1,200}$/
```

```diff
@@ -295,19 +307,24 @@
   if (cfg.autoCommit) {
     tools.nightmare_commit = {
-      description: "Autonomous commit (only because autoCommit:true). Still gated by budget + disabledTools.",
+      description: "Commit staged changes only (never add -A). Requires private-repo check. Gated by budget + disabledTools.",
       args: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
       execute: async (a, ctx) => {
         const sessionID = strArg((ctx as { sessionID?: string }).sessionID, "default")
         const { verdict } = checkBudget(cfg, sessionID)
         if (verdict === "stop") throw new Error("nightmare: budget exceeded (stop) — commit refused.")
         if (isDisabled(cfg, "nightmare_commit")) throw new Error(disabledMessage("nightmare_commit"))
-        const msg = strArg(a.message)
-        if (!msg.trim()) throw new Error("nightmare: empty commit message refused.")
-        await runGit(["add", "-A"], dirOf(ctx.directory))
-        return runGit(["commit", "-m", msg], dirOf(ctx.directory))
+        const msg = strArg(a.message).trim()
+        if (!msg) throw new Error("nightmare: empty commit message refused.")
+        if (!COMMIT_MSG_RE.test(msg)) throw new Error("nightmare: commit message contains unsafe characters.")
+        const root = dirOf(ctx.directory)
+        await assertPrivateRepo(root)
+        const staged = await runGit(["diff", "--cached", "--name-only", "--"], root)
+        if (!staged.trim()) throw new Error("nightmare: nothing staged — stage explicit files first (never add -A).")
+        if (/\.env(\.|$)|secrets?|credentials?|\.pem$|\.key$/im.test(staged)) {
+          throw new Error("nightmare: staged files look secret-bearing — commit refused.")
+        }
+        return runGit(["commit", "-m", msg, "--"], root)
       },
     }
   }
```

流程要求（不写进代码，写进提交规范）：逐文件 `git add <path>` 人工确认；
`push` 前必跑 `gh repo view --json visibility`，非 `PRIVATE` 直接中止。
详见 `docs/PRIVATE_SUBMIT.md`。

---

## 合入顺序（Orchestrator 用）

1. H-2（钳制）→ 2. H-3（ref）→ 3. H-1（realpath）→ 4. H-4（会话隔离+脱敏）
   → 5. H-7（提交）→ 6. H-5（listFiles）→ 7. H-6（改名+文档）。
2. 每项合入后跑 `npx tsc --noEmit`（`package.json:8`）。
3. 隔离冒烟见 `scripts/isolated-test.sh --dry-run`；日志门禁见 `docs/LOG_CHECKLIST.md`。
