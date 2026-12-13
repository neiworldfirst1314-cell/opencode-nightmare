import { checkHard, checkSoft } from "../budget.js"
import type { NightmareConfig } from "./config.js"

// ---------------------------------------------------------------- budget gates (dual-track, delegates to budget.ts)
//
// Soft = reference only (warn, never throws). Hard = kill (sticky marker +
// throw; refuses everything including commit). No confirm path exists.
export function isDualBudgetOk(cfg: NightmareConfig, sessionID: string): boolean {
  if (checkHard(cfg.budget.hard, sessionID).exceeded) return false
  return !checkSoft(cfg.budget.soft, sessionID).exceeded
}

/**
 * Hard-track-only sufficiency for fix/refine decisions (Assesser pipeline).
 * Soft-exceeded MUST NOT block rework: soft is reference-only for ordinary
 * tools (warn, never throw) and stays that way; fix/refine look at hard only.
 */
export function isHardBudgetOk(cfg: NightmareConfig, sessionID: string): boolean {
  return !checkHard(cfg.budget.hard, sessionID).exceeded
}

/**
 * Adapt the dual tracks to the { verdict, used } shape the Assesser probe
 * expects: hard-exceeded → "stop", soft-exceeded → "warn", else "ok".
 * (Read-only mapping; checkHard may arm the sticky marker as a side effect,
 * same as the after-gate — never throws here.)
 */
export function dualProbeVerdict(
  cfg: NightmareConfig,
  sessionID: string,
): { verdict: "ok" | "warn" | "stop"; used: number } {
  const hard = checkHard(cfg.budget.hard, sessionID)
  if (hard.exceeded) return { verdict: "stop", used: hard.used }
  const soft = checkSoft(cfg.budget.soft, sessionID)
  return { verdict: soft.exceeded ? "warn" : "ok", used: soft.used }
}

// ---------------------------------------------------------------- context thresholds (pure judgment, no caching)
export type ContextVerdict = "ok" | "warn" | "force"
export function checkContext(cfg: NightmareConfig, ratio: number): ContextVerdict {
  if (!(ratio >= 0)) return "ok"
  if (ratio >= cfg.context.forceAt) return "force"
  if (ratio >= cfg.context.warnAt) return "warn"
  return "ok"
}

export function isDisabled(cfg: NightmareConfig, toolName: string): boolean {
  return cfg.disabledTools.includes(toolName)
}

export function disabledMessage(toolName: string): string {
  return `nightmare: tool "${toolName}" is disabled by policy (disabledTools). Refused before execution.`
}

// ---------------------------------------------------------------- global permissions gate (sandbox|full + hard denylist)
// mode semantics (plugin-level only; host sandbox remains authoritative):
// - sandbox (default): non-nightmare_* tools get an advisory console.warn
//   (reference only, never throws); denylist below still throws.
// - full: no extra intercept on ordinary tools (silent pass); denylist below
//   still throws and CANNOT be bypassed by full mode.
// Denylist runs FIRST in tool.execute.before, before killed/budget/disabled,
// in both modes. Detection is payload-based (command-like fields + JSON
// fallback, capped) — never executes anything, only refuses to execute.
/** Destructive-command denylist: each entry is { id, pattern, why }. full 也绕不过。 */
export const PERMISSIONS_DENYLIST: Array<{ id: string; pattern: RegExp; why: string }> = [
  { id: "rm-rf-root", pattern: /\brm\s+[^;|&]*-[a-zA-Z]*r[a-zA-Z]*f[^;|&]*\s+(\/|\/\*|\/~|~|\$HOME)(\s|;|$)/, why: "rm -rf on / or ~ ($HOME)" },
  { id: "rm-rf-root-alt", pattern: /\brm\s+[^;|&]*-[a-zA-Z]*f[a-zA-Z]*r[^;|&]*\s+(\/|\/\*|\/~|~|\$HOME)(\s|;|$)/, why: "rm -fr on / or ~ ($HOME)" },
  { id: "rm-wildcard-root", pattern: /\brm\s+[^;|&]*\s+\/\*(\s|;|$)/, why: "rm with /* wildcard at filesystem root" },
  { id: "rm-no-preserve-root", pattern: /--no-preserve-root/, why: "rm --no-preserve-root bypasses root guard" },
  { id: "mkfs", pattern: /\bmkfs(\.\w+)?\b/, why: "mkfs formats block devices" },
  { id: "dd-to-device", pattern: /\bdd\b[^;|&]*\bof=\/dev\//, why: "dd writing to /dev/* destroys disks" },
  { id: "dd-generic", pattern: /\bdd\s+if=/, why: "dd raw copy (destructive device writes)" },
  { id: "fork-bomb", pattern: /:\(\)\s*\{\s*:\|\s*:\s*&\s*\}\s*;?\s*:/, why: ":() fork bomb" },
  { id: "pkg-install", pattern: /\b(apt-get|apt|yum|dnf|pacman|zypper|apk|brew)\b[^;|&]*\b(install|update|upgrade)\b/, why: "system package manager update/install" },
  { id: "sys-write", pattern: /(>|tee\s|\bdd\b[^;|&]*\bof=)\s*\/(etc|boot|sys|proc)\//, why: "redirect/write into /etc /boot /sys /proc" },
  { id: "sys-path-exec", pattern: /\b(chmod|chown|rm|mv|cp|ln)\b[^;|&]*\s+\/(etc|boot|sys|proc)(\/|(\s|;|$))/, why: "mutating /etc /boot /sys /proc" },
  { id: "chmod-777-root", pattern: /\bchmod\b[^;|&]*777[^;|&]*\s+\/(\s|;|$|\/\*)/, why: "chmod 777 on / (recursive world-writable root)" },
  { id: "chmod-R-777", pattern: /\bchmod\b[^;|&]*-R[^;|&]*777/, why: "chmod -R 777 (recursive world-writable)" },
]

/**
 * Collect command-like text from a before-gate payload (capped, read-only).
 *
 * Scope guard: file-writing tools carry arbitrary CONTENT (docs/code that may
 * legitimately quote a dangerous command). Scanning that content produced
 * false positives (writing a doc that quotes a root-delete command was
 * refused). So:
 * - `command` / `cmd` / `script` are always scanned (any tool);
 * - the generic fields + whole-payload fallback are scanned only for
 *   command-shaped tool names (or an unknown name), never for nightmare_* tools.
 */
const SHELLISH_TOOL_RE = /(^|[._-])(bash|shell|sh|zsh|exec|execute|command|cmd|terminal|console|run|spawn|process|subprocess)([._-]|$)/i

export function extractCommandText(p: Record<string, unknown>, toolName?: string): string {
  const name = typeof toolName === "string" ? toolName.trim() : ""
  const parts: string[] = []
  for (const k of ["command", "cmd", "script"]) {
    const v = (p as Record<string, unknown>)[k]
    if (typeof v === "string" && v) parts.push(v)
    else if (v && typeof v === "object") {
      try { parts.push(JSON.stringify(v)) } catch { /* ignore */ }
    }
  }
  const shellish = !name || SHELLISH_TOOL_RE.test(name)
  if (shellish && !name.startsWith("nightmare_")) {
    for (const k of ["input", "args", "text", "toolInput", "params"]) {
      const v = (p as Record<string, unknown>)[k]
      if (typeof v === "string" && v) parts.push(v)
      else if (v && typeof v === "object") {
        try { parts.push(JSON.stringify(v)) } catch { /* ignore */ }
      }
    }
    // Fallback: whole payload (covers host-native bash/exec shapes we do not enumerate).
    try { parts.push(JSON.stringify(p)) } catch { /* ignore */ }
  }
  return parts.join("\n").slice(0, 8_192)
}

export function matchDenyReason(text: string): string | null {
  for (const d of PERMISSIONS_DENYLIST) {
    d.pattern.lastIndex = 0
    if (d.pattern.test(text)) return `${d.id}: ${d.why}`
  }
  // Semantic rm check: catches variants the regexes miss (quoted/braced $HOME,
  // trailing "~/", split -r -f). Token-level, so it cannot be dodged by
  // reordering flags or adding quotes.
  if (rmTargetsRootOrHome(text)) return "rm-rf-root: rm -rf on / or ~ ($HOME)"
  return null
}

const RM_FLAG_RECURSIVE = /^--recursive$|^-[A-Za-z]*[rR][A-Za-z]*$/
const RM_FLAG_FORCE = /^--force$|^-[A-Za-z]*f[A-Za-z]*$/

function normalizeRmTarget(token: string): string {
  return token
    .replace(/["']/g, "")
    .replace(/\\/g, "")
    .replace(/\/+/g, "/")
    .replace(/\/\.(?=\/|$)/g, "")
}

function isRootOrHomeTarget(token: string): boolean {
  const t = normalizeRmTarget(token)
  return (
    t === "/" || t === "/*" || t === "~" || t === "~/" ||
    t === "$HOME" || t === "$HOME/" || t === "${HOME}" || t === "${HOME}/"
  )
}

/** True when any `rm` invocation has recursive+force and targets / or the home root. */
function rmTargetsRootOrHome(text: string): boolean {
  const re = /\brm\b([^;|&\n]*)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const tokens = m[1].trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    let recursive = false
    let force = false
    let flagsEnded = false
    const targets: string[] = []
    for (const raw of tokens) {
      const t = raw.replace(/^["']+|["']+$/g, "")
      if (!flagsEnded && t === "--") { flagsEnded = true; continue }
      if (!flagsEnded && t.startsWith("-") && t !== "-") {
        if (RM_FLAG_RECURSIVE.test(t)) recursive = true
        if (RM_FLAG_FORCE.test(t)) force = true
      } else {
        targets.push(t)
      }
    }
    if (recursive && force && targets.some(isRootOrHomeTarget)) return true
  }
  return false
}

export function deniedMessage(reason: string): string {
  return `nightmare: destructive command refused by denylist (${reason}). Not bypassable by permissions.mode=full.`
}

// ---------------------------------------------------------------- H-4 session privacy: redaction + field whitelist
const SECRET_RE = /(sk-[A-Za-z0-9-_]{8,}|ghp_[A-Za-z0-9]{8,}|xox[bpas]-[A-Za-z0-9-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|token\s*[:=]\s*\S+|secret\s*[:=]\s*\S+|cookie\s*[:=]\s*\S+)/gi
export function redactSecrets(text: string): string {
  return text.replace(SECRET_RE, "[REDACTED]")
}
