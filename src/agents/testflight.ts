// src/agents/testflight.ts — 测试代理（Testflight lane，只读 + 执行测试命令）。
//
// 职责：专门跑各类测试，不写业务代码。
//   suites: typecheck（tsc）/ smoke（npm test）/ smoke-dryrun（冒烟脚本 --dry-run）/ security-grep（密钥 grep 脱敏检查）/ browser（Playwright，可选，需显式点名 + 配置启用才跑，绝不自动跑）。
// 输出机读报告：{ suite, pass, fail, log }（browser 另有 skipped/reason）。
//
// 约束：只读 + 执行测试命令（allowlist 外一律拒绝）；输出截断 + 脱敏；
// 无常驻、无定时器；仅 Node 内置（child_process/fs/path），零运行时依赖。

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------- 类型

/** 测试套件名（机读报告 suite 字段；browser 仅显式点名 + 配置启用才跑，绝不自动跑）。 */
export type TestflightSuite = "typecheck" | "smoke" | "smoke-dryrun" | "security-grep" | "browser";

/** 机读测试报告。fail 为失败项清单（空 = 全过）；log 已脱敏 + 截断。browser 跳过时 skipped=true + reason 说明，不报错。 */
export interface TestflightReport {
  suite: TestflightSuite;
  /** 是否通过（harness 自身不可用也记为 false，fail 首项标 harness-error；browser 跳过记 pass:false + skipped:true）。 */
  pass: boolean;
  /** 失败项清单；通过/跳过时为空数组。 */
  fail: string[];
  /** 脱敏 + 截断后的执行日志（含命令回显首行）。 */
  log: string;
  /** 仅 browser 套件：true = 未执行已跳过（未启用/无用例/无 playwright/无浏览器）。 */
  skipped?: boolean;
  /** 仅 browser 套件：跳过原因（机读短语）。 */
  reason?: string;
}

export interface TestflightOptions {
  /** 单命令超时 ms（默认 60_000，上限 120_000，低内存 guard；browser 默认 120_000）。 */
  timeoutMs?: number;
}

/**
 * browser 套件配置（对应 NightmareConfig `testflight.browser`）。
 * enabled 必须显式 true 才会执行；testDir 为用户指定测试目录（缺省自动沿用仓库既有用例）；
 * files 为 preselect 白名单：只跑其中列出的用例文件（相对路径）。
 */
export interface TestflightBrowserConfig {
  enabled?: boolean;
  testDir?: string;
  files?: string[];
}

/** runSuite/runBrowser 透传参数（browser 仅显式 suite=browser + browser.enabled=true 才跑）。 */
export interface TestflightSuiteOptions extends TestflightOptions {
  script?: string;
  testDir?: string;
  files?: string[];
  browser?: TestflightBrowserConfig;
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

/**
 * browser（Playwright，可选套件）：仅调用方显式点名 suite=browser 且
 * TestflightBrowserConfig.enabled===true 才执行；绝不自动跑（汇总/管线不默认带它）。
 * 执行：`npx -y playwright test [targets]`（execFile 数组参数，无 shell 拼接）。
 * 缺用例 / playwright 未安装 / 浏览器缺失一律 `{pass:false, skipped:true, reason}`，不报错；
 * 输出脱敏 + 截断复用 toReport；targets 只取 preselect 白名单允许的用例文件。
 */
const BROWSER_TESTDIR_RE = /^[A-Za-z0-9_./-]{1,128}$/;
const BROWSER_FILE_RE = /^[A-Za-z0-9_./-]{1,128}\.(spec|test)\.(ts|js|mjs|tsx|jsx)$/;
/** 缺省沿用仓库既有用例：首个存在的目录即用（全不存在 → skipped）。 */
const BROWSER_DEFAULT_DIRS = ["tests/browser", "tests/e2e", "e2e", "tests", "playwright"] as const;
const BROWSER_MISSING_RE = /executable (doesn't|does not) exist|has not been downloaded|please run.*playwright.*install|browser .* (not found|not installed|missing)/i;

function skippedBrowser(reason: string): TestflightReport {
  return {
    suite: "browser",
    pass: false,
    fail: [],
    log: truncLog(`$ npx -y playwright test\nskipped: ${reason}`),
    skipped: true,
    reason,
  };
}

function isSafeBrowserTarget(s: string, re: RegExp): boolean {
  return re.test(s) && !s.includes("..") && !s.startsWith("/") && !s.startsWith(".");
}

export async function runBrowser(
  root: string,
  opts: TestflightSuiteOptions = {},
): Promise<TestflightReport> {
  const cfg = opts.browser ?? {};
  // 门控 1：配置未显式启用 → 跳过（不报错，绝不自动跑）。
  if (cfg.enabled !== true) {
    return skippedBrowser("browser suite disabled (testflight.browser.enabled!=true)");
  }
  const timeoutMs = opts.timeoutMs ?? 120_000;

  // 目标解析：preselect 白名单只跑配置允许的用例文件。
  const preselect = Array.isArray(cfg.files) ? cfg.files.filter((f) => typeof f === "string") : [];
  const requested = Array.isArray(opts.files) ? opts.files.filter((f) => typeof f === "string") : [];
  let targets: string[] = [];
  if (preselect.length > 0) {
    for (const f of preselect) {
      if (!isSafeBrowserTarget(f, BROWSER_FILE_RE)) {
        return {
          suite: "browser",
          pass: false,
          fail: [`refused: illegal preselect entry "${f.slice(0, 64)}"`],
          log: "nightmare testflight: browser preselect 白名单含非法路径，拒绝执行。",
        };
      }
    }
    if (requested.length > 0) {
      for (const f of requested) {
        if (!preselect.includes(f)) {
          return {
            suite: "browser",
            pass: false,
            fail: [`refused: file "${f.slice(0, 64)}" not in browser preselect whitelist`],
            log: "nightmare testflight: browser 用例不在 preselect 白名单，拒绝执行。",
          };
        }
      }
      targets = requested;
    } else {
      targets = preselect;
    }
  } else if (requested.length > 0) {
    for (const f of requested) {
      if (!isSafeBrowserTarget(f, BROWSER_FILE_RE)) {
        return {
          suite: "browser",
          pass: false,
          fail: [`refused: illegal test file "${f.slice(0, 64)}"`],
          log: "nightmare testflight: browser 用例文件名不在白名单（[A-Za-z0-9_./-]{1,128}.(spec|test).(ts|js|mjs|tsx|jsx)），拒绝执行。",
        };
      }
    }
    targets = requested;
  } else {
    // 无 files → 用测试目录：用户指定 > 配置指定 > 自动沿用仓库既有用例。
    const dir = opts.testDir ?? cfg.testDir;
    if (typeof dir === "string" && dir.length > 0) {
      if (!isSafeBrowserTarget(dir, BROWSER_TESTDIR_RE)) {
        return {
          suite: "browser",
          pass: false,
          fail: [`refused: illegal testDir "${dir.slice(0, 64)}"`],
          log: "nightmare testflight: browser 测试目录不在白名单，拒绝执行。",
        };
      }
      if (!existsSync(join(root, dir))) {
        return skippedBrowser(`no playwright test dir "${dir}" (nothing to run)`);
      }
      targets = [dir];
    } else {
      const hit = BROWSER_DEFAULT_DIRS.find((d) => existsSync(join(root, d)));
      if (!hit) {
        return skippedBrowser("no playwright test dir (tests/browser|tests/e2e|e2e|tests|playwright all missing)");
      }
      targets = [hit];
    }
  }

  // 门控 2：playwright 未安装 → 跳过（--no-install 探测，绝不触发安装）。
  const probe = await runCmd("npx", ["--no-install", "playwright", "--version"], root, 30_000);
  if (!probe.ok) {
    return skippedBrowser("playwright not installed (npx --no-install playwright --version failed)");
  }

  // 执行：npx -y playwright test [targets]（-y 仅免交互，缺包已在上步拦截，不会装包）。
  const r = await runCmd("npx", ["-y", "playwright", "test", ...targets], root, timeoutMs);
  const combined = `${r.stdout}\n${r.stderr}`;
  // 门控 3：浏览器二进制缺失 → 跳过，不记为测试失败。
  if (!r.ok && BROWSER_MISSING_RE.test(combined)) {
    return skippedBrowser("playwright browsers missing (run `npx playwright install` manually; skipped without error)");
  }
  return toReport("browser", `npx -y playwright test ${targets.join(" ")}`, r, r.ok ? [] : ["browser tests failed (see log)"]);
}

/** 按套件名单步调度（allowlist 之外直接拒绝，不执行；browser 需显式点名 + browser.enabled=true，见 runBrowser）。 */
export async function runSuite(
  root: string,
  suite: TestflightSuite | string,
  opts: TestflightSuiteOptions = {},
): Promise<TestflightReport> {
  switch (suite) {
    case "typecheck": return runTypecheck(root, opts);
    case "smoke": return runSmoke(root, opts);
    case "smoke-dryrun": return runSmokeDryRun(root, opts.script ?? "smoke", opts);
    case "security-grep": return runSecurityGrep(root, opts);
    case "browser": return runBrowser(root, opts);
    default:
      return {
        suite: "security-grep",
        pass: false,
        fail: [`refused: unknown suite "${String(suite).slice(0, 64)}"`],
        log: "nightmare testflight: suite 不在 allowlist（typecheck/smoke/smoke-dryrun/security-grep/browser），拒绝执行。",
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
 * browser 为可选套件：仅显式 suite=browser 且 browser.enabled=true 才跑（见 runBrowser），绝不自动跑。
 */
export function createTestflightTool(
  resolveRoot: (ctxDir?: string) => string,
  browser?: TestflightBrowserConfig,
): TestflightToolDef {
  return {
    description: "测试代理：只跑测试（typecheck/smoke/smoke-dryrun/security-grep/browser[可选，需配置启用+显式点名]），不写业务代码，输出机读报告 {suite,pass,fail,log}（browser 跳过时另带 skipped/reason）。",
    args: {
      type: "object",
      properties: {
        suite: { type: "string", enum: ["typecheck", "smoke", "smoke-dryrun", "security-grep", "browser"] },
        script: { type: "string" },
        testDir: { type: "string" },
        files: { type: "array", items: { type: "string" } },
      },
      required: ["suite"],
    },
    execute: async (a, ctx) => {
      const root = resolveRoot(ctx?.directory);
      const suite = String(a.suite ?? "");
      const script = typeof a.script === "string" ? a.script : undefined;
      const testDir = typeof a.testDir === "string" ? a.testDir : undefined;
      const files = Array.isArray(a.files) ? (a.files as unknown[]).filter((f): f is string => typeof f === "string") : undefined;
      return runSuite(root, suite as TestflightSuite, { script, testDir, files, browser });
    },
  };
}

// ---------------------------------------------------------------- 接线说明（Orchestrator 合入 src/index.ts，见 docs/AGENTS.md）
export const TESTFLIGHT_WIRING_NOTE =
  "Orchestrator 合入点：src/index.ts NightmarePlugin tools 表追加 nightmare_testflight（createTestflightTool 产物，resolveRoot 注入为 dirOf，第二参注入 NightmareConfig.testflight.browser，未配即默认禁用）。门控复用既有 disabledTools/budget，不另起。browser 绝不自动跑：仅显式 suite=browser + testflight.browser.enabled=true 才执行，否则 skipped。";
