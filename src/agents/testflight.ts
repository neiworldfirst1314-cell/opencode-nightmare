// src/agents/testflight.ts — 测试代理（Testflight lane，只读 + 执行测试命令）。
//
// 职责：专门跑各类测试，不写业务代码。
//   suites: typecheck（tsc）/ smoke（npm test）/ smoke-dryrun（冒烟脚本 --dry-run）/ security-grep（密钥 grep 脱敏检查）。
// 输出机读报告：{ suite, pass, fail, log }。
//
// 约束：只读 + 执行测试命令（allowlist 外一律拒绝）；输出截断 + 脱敏；
// 无常驻、无定时器；仅 Node 内置（child_process/fs/path），零运行时依赖。

import { execFile } from "node:child_process";

// ---------------------------------------------------------------- 类型

/** 测试套件名（机读报告 suite 字段）。 */
export type TestflightSuite = "typecheck" | "smoke" | "smoke-dryrun" | "security-grep";

/** 机读测试报告。fail 为失败项清单（空 = 全过）；log 已脱敏 + 截断。 */
export interface TestflightReport {
  suite: TestflightSuite;
  /** 是否通过（harness 自身不可用也记为 false，fail 首项标 harness-error）。 */
  pass: boolean;
  /** 失败项清单；通过时为空数组。 */
  fail: string[];
  /** 脱敏 + 截断后的执行日志（含命令回显首行）。 */
  log: string;
}

export interface TestflightOptions {
  /** 单命令超时 ms（默认 60_000，上限 120_000，低内存 guard）。 */
  timeoutMs?: number;
}

/** 日志上限（字符）：超出截断并打标记。 */
export const TESTFLIGHT_LOG_MAX = 8_192;
/** 失败项上限（低内存 guard）。 */
export const TESTFLIGHT_FAIL_MAX = 50;

// ---------------------------------------------------------------- 脱敏（与 index.ts 同规则，本地复刻以避免运行时循环依赖）

const SECRET_RE =
  /(sk-[A-Za-z0-9-_]{8,}|ghp_[A-Za-z0-9]{8,}|xox[bpas]-[A-Za-z0-9-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|token\s*[:=]\s*\S+|secret\s*[:=]\s*\S+|cookie\s*[:=]\s*\S+|Bearer\s+\S+|gh[op]_[A-Za-z0-9_]+)/gi;

/** 日志脱敏：宁可误杀，不可泄露。 */
export function redactTestflightLog(s: string): string {
  return s.replace(SECRET_RE, "[REDACTED]");
}

function truncLog(s: string): string {
  if (s.length <= TESTFLIGHT_LOG_MAX) return s;
  return s.slice(0, TESTFLIGHT_LOG_MAX) + `\n…(truncated, total chars=${s.length})`;
}

// ---------------------------------------------------------------- 安全 exec（数组参数，绝无 shell 拼接）

interface ExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

function runCmd(cmd: string, args: readonly string[], cwd: string, timeoutMs: number): Promise<ExecResult> {
  const timeout = Math.min(Math.max(timeoutMs || 60_000, 1_000), 120_000);
  return new Promise((resolve) => {
    execFile(cmd, [...args], { cwd, timeout, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const code = typeof (err as { code?: unknown }).code === "number"
          ? (err as { code: number }).code
          : 1;
        resolve({ ok: false, code, stdout: String(stdout ?? ""), stderr: String((err as Error).message ?? stderr ?? "") });
      } else {
        resolve({ ok: true, code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      }
    });
  });
}

function toReport(suite: TestflightSuite, cmdLine: string, r: ExecResult, fail: string[]): TestflightReport {
  const log = truncLog(redactTestflightLog(`$ ${cmdLine}\n${r.stdout}${r.stderr ? `\n--- stderr ---\n${r.stderr}` : ""}`.slice(0, TESTFLIGHT_LOG_MAX * 2)));
  return { suite, pass: r.ok && fail.length === 0, fail: fail.slice(0, TESTFLIGHT_FAIL_MAX), log };
}

// ---------------------------------------------------------------- 各套件（只读 + 执行测试命令，不写业务代码）

/** typecheck：npm run typecheck（--if-present，无脚本即通过并注明）。 */
export async function runTypecheck(root: string, opts: TestflightOptions = {}): Promise<TestflightReport> {
  const args = ["run", "typecheck", "--if-present"] as const;
  const r = await runCmd("npm", args, root, opts.timeoutMs ?? 60_000);
  if (!r.ok && /not found|ENOENT/i.test(r.stderr)) {
    return { suite: "typecheck", pass: false, fail: ["harness-error: npm unavailable"], log: truncLog(redactTestflightLog(r.stderr)) };
  }
  return toReport("typecheck", "npm run typecheck --if-present", r, r.ok ? [] : ["typecheck failed (see log)"]);
}

/** smoke：npm test --if-present（只读执行，不管业务写什么，测试自身行为与本代理无关）。 */
export async function runSmoke(root: string, opts: TestflightOptions = {}): Promise<TestflightReport> {
  const r = await runCmd("npm", ["test", "--if-present"], root, opts.timeoutMs ?? 60_000);
  if (!r.ok && /not found|ENOENT/i.test(r.stderr)) {
    return { suite: "smoke", pass: false, fail: ["harness-error: npm unavailable"], log: truncLog(redactTestflightLog(r.stderr)) };
  }
  return toReport("smoke", "npm test --if-present", r, r.ok ? [] : ["smoke tests failed (see log)"]);
}

const SCRIPT_NAME_RE = /^[A-Za-z0-9:_-]{1,64}$/;

/**
 * smoke-dryrun：冒烟脚本 dry-run。只允许 package.json 风格的脚本名
 * （白名单字符），以 `npm run <script> -- --dry-run` 执行，不加其他参数。
 */
export async function runSmokeDryRun(root: string, script: string, opts: TestflightOptions = {}): Promise<TestflightReport> {
  if (!SCRIPT_NAME_RE.test(script)) {
    return { suite: "smoke-dryrun", pass: false, fail: [`refused: illegal script name "${script.slice(0, 64)}"`], log: "nightmare testflight: 脚本名不在白名单（[A-Za-z0-9:_-]{1,64}），拒绝执行。" };
  }
  const r = await runCmd("npm", ["run", script, "--", "--dry-run"], root, opts.timeoutMs ?? 60_000);
  if (!r.ok && /not found|ENOENT/i.test(r.stderr)) {
    return { suite: "smoke-dryrun", pass: false, fail: ["harness-error: npm unavailable"], log: truncLog(redactTestflightLog(r.stderr)) };
  }
  return toReport("smoke-dryrun", `npm run ${script} -- --dry-run`, r, r.ok ? [] : [`smoke-dryrun "${script}" failed (see log)`]);
}

const SECRET_GREP_RE = "sk-[A-Za-z0-9-_]{8,}|ghp_[A-Za-z0-9]{8,}|xox[bpas]-[A-Za-z0-9-]{8,}|BEGIN [A-Z ]*PRIVATE KEY";

/**
 * security-grep：密钥脱敏检查（只读）。
 * `git grep -n -E -i <pattern> -- .`：命中即 fail（输出按行截断 50 行并脱敏）；
 * 无命中（git grep exit 1）即 pass；非 git 仓库/无 git 时记 harness-error。
 */
export async function runSecurityGrep(root: string, opts: TestflightOptions = {}): Promise<TestflightReport> {
  const r = await runCmd(
    "git",
    ["grep", "-n", "-E", "-i", SECRET_GREP_RE, "--", "."],
    root,
    opts.timeoutMs ?? 30_000,
  );
  // git grep：exit 0 = 有命中，exit 1 = 无命中（通过），其他 = harness 问题。
  if (r.ok) {
    const hits = r.stdout.split("\n").filter(Boolean).slice(0, TESTFLIGHT_FAIL_MAX);
    return {
      suite: "security-grep",
      pass: false,
      fail: hits.map((h) => h.slice(0, 200)),
      log: truncLog(redactTestflightLog(`$ git grep -n -E -i <secret-pattern> -- .\n${hits.join("\n")}\n(${hits.length} hit(s) shown, values redacted)`)),
    };
  }
  if (r.code === 1) {
    return { suite: "security-grep", pass: true, fail: [], log: "$ git grep -n -E -i <secret-pattern> -- .\nno matches (pass)" };
  }
  return {
    suite: "security-grep",
    pass: false,
    fail: ["harness-error: git grep unavailable (not a repo or git missing)"],
    log: truncLog(redactTestflightLog(r.stderr || "git grep failed")),
  };
}

/** 按套件名单步调度（allowlist 之外直接拒绝，不执行）。 */
export async function runSuite(
  root: string,
  suite: TestflightSuite | string,
  opts: TestflightOptions & { script?: string } = {},
): Promise<TestflightReport> {
  switch (suite) {
    case "typecheck": return runTypecheck(root, opts);
    case "smoke": return runSmoke(root, opts);
    case "smoke-dryrun": return runSmokeDryRun(root, opts.script ?? "smoke", opts);
    case "security-grep": return runSecurityGrep(root, opts);
    default:
      return {
        suite: "security-grep",
        pass: false,
        fail: [`refused: unknown suite "${String(suite).slice(0, 64)}"`],
        log: "nightmare testflight: suite 不在 allowlist（typecheck/smoke/smoke-dryrun/security-grep），拒绝执行。",
      };
  }
}

/** 汇总：全部 pass 才算 pass；fail 合并去重（上限内）；log 拼接各套件首行。 */
export function summarizeTestflight(reports: TestflightReport[]): { pass: boolean; fail: string[]; log: string } {
  const reps = Array.isArray(reports) ? reports : [];
  const fail: string[] = [];
  for (const r of reps) {
    for (const f of r.fail) {
      if (fail.length >= TESTFLIGHT_FAIL_MAX) break;
      const line = `[${r.suite}] ${f}`.slice(0, 256);
      if (!fail.includes(line)) fail.push(line);
    }
  }
  const lines = reps.map((r) => `${r.suite}: ${r.pass ? "PASS" : "FAIL"}`);
  return {
    pass: reps.length > 0 && reps.every((r) => r.pass),
    fail,
    log: `nightmare testflight summary: ${reps.length} suite(s) — ${lines.join(", ") || "none"}.`,
  };
}

// ---------------------------------------------------------------- 工具定义工厂（Orchestrator 粘贴接线用，本模块不自注册）

export interface TestflightToolDef {
  description: string;
  args: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  execute: (args: Record<string, unknown>, ctx: { directory?: string; sessionID?: string }) => Promise<unknown>;
}

/**
 * 生成 nightmare_testflight 工具定义：只跑测试，不写业务代码。
 * root 取执行上下文目录（dirOf）；suite 走 allowlist；输出机读报告。
 */
export function createTestflightTool(
  resolveRoot: (ctxDir?: string) => string,
): TestflightToolDef {
  return {
    description: "测试代理：只跑测试（typecheck/smoke/smoke-dryrun/security-grep），不写业务代码，输出机读报告 {suite,pass,fail,log}。",
    args: {
      type: "object",
      properties: {
        suite: { type: "string", enum: ["typecheck", "smoke", "smoke-dryrun", "security-grep"] },
        script: { type: "string" },
      },
      required: ["suite"],
    },
    execute: async (a, ctx) => {
      const root = resolveRoot(ctx?.directory);
      const suite = String(a.suite ?? "");
      const script = typeof a.script === "string" ? a.script : undefined;
      return runSuite(root, suite as TestflightSuite, { script });
    },
  };
}

// ---------------------------------------------------------------- 接线说明（Orchestrator 合入 src/index.ts，见 docs/AGENTS.md）
export const TESTFLIGHT_WIRING_NOTE =
  "Orchestrator 合入点：src/index.ts NightmarePlugin tools 表追加 nightmare_testflight（createTestflightTool 产物，resolveRoot 注入为 dirOf）。门控复用既有 disabledTools/budget，不另起。";
