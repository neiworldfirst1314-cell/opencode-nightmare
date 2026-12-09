#!/usr/bin/env node
// install.mjs — cross-platform installer for opencode-nightmare commands/agents.
//
// Installs:
//   commands/*.md          -> <base>/commands/<name>.md
//   agents/assesser.md     -> <base>/agents/assesser.md
//   agents/testflight.md   -> <base>/agents/testflight.md
//
// Base directory:
//   --global (default)  $XDG_CONFIG_HOME/opencode, else ~/.config/opencode
//                       (on Windows: %USERPROFILE%\.config\opencode)
//   --project           <cwd>/.opencode
//
// Symlinks are preferred. Windows file symlinks may require Developer Mode or
// admin rights; on EPERM/EACCES the file is copied and reported as
// "copied (no symlink privilege)". Existing destinations are replaced, so
// re-running is idempotent.
//
// Node.js >= 18, zero dependencies.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIN_NODE_MAJOR = 18;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMMANDS_SRC = path.join(ROOT, "commands");
const AGENTS_SRC = path.join(ROOT, "agents");
const AGENT_NAMES = ["assesser", "testflight"];

const HELP = `install.mjs - install opencode-nightmare commands and agents (Node >= 18, zero dependencies)

Usage:
  node scripts/install.mjs [options]

Options:
  --global      Install into the opencode user config directory (default):
                $XDG_CONFIG_HOME/opencode, or ~/.config/opencode when unset.
                On Windows this is %USERPROFILE%\\.config\\opencode.
  --project     Install into <cwd>/.opencode.
  --dry-run     Print planned actions without writing anything.
  --force       Replace an existing destination even if it is NOT this
                installer's symlink/copy (e.g. an OMO-owned agent file).
                Without --force such files are skipped with a warning.
  -h, --help    Show this help.

Installed files:
  commands/*.md          -> <base>/commands/<name>.md
  agents/assesser.md     -> <base>/agents/assesser.md
  agents/testflight.md   -> <base>/agents/testflight.md

Notes:
  - Symlinks are used when possible and existing destinations are replaced,
    so re-running this installer is idempotent.
  - Windows file symlinks may require Developer Mode or admin rights. When
    symlink creation fails with EPERM/EACCES the file is copied and reported
    as "copied (no symlink privilege)".
  - Missing source directories or agent files fail with a non-zero exit code.

Windows wrapper: powershell -ExecutionPolicy Bypass -File scripts\\install.ps1
`;

function parseArgs(argv) {
  const opts = { mode: "global", dryRun: false, help: false, force: false };
  for (const arg of argv) {
    if (arg === "--global") opts.mode = "global";
    else if (arg === "--project") opts.mode = "project";
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--force") opts.force = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else {
      throw new Error(
        `unknown argument: ${arg} (use --global, --project, --dry-run, --force or --help)`,
      );
    }
  }
  return opts;
}

function resolveBase(mode) {
  if (mode === "project") return path.resolve(process.cwd(), ".opencode");
  const xdg = process.env.XDG_CONFIG_HOME;
  const configHome =
    xdg && xdg.trim() ? path.resolve(xdg) : path.join(os.homedir(), ".config");
  return path.join(configHome, "opencode");
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function requireSourceDir(dir) {
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    throw new Error(`source directory not found: ${dir}`);
  }
  if (!stat.isDirectory()) throw new Error(`source path is not a directory: ${dir}`);
}

function collectSources() {
  requireSourceDir(COMMANDS_SRC);
  requireSourceDir(AGENTS_SRC);

  const commandFiles = [];
  for (const name of fs.readdirSync(COMMANDS_SRC).sort()) {
    if (!/\.md$/i.test(name)) continue;
    const src = path.join(COMMANDS_SRC, name);
    if (!isFile(src)) throw new Error(`source is not a file: ${src}`);
    commandFiles.push(src);
  }
  if (commandFiles.length === 0) {
    throw new Error(`no *.md files found in source directory: ${COMMANDS_SRC}`);
  }

  const agentFiles = AGENT_NAMES.map((name) => {
    const src = path.join(AGENTS_SRC, `${name}.md`);
    if (!isFile(src)) throw new Error(`source agent file not found: ${src}`);
    return src;
  });

  return { commandFiles, agentFiles };
}

function destinationState(dest) {
  try {
    const stat = fs.lstatSync(dest);
    return stat.isDirectory() && !stat.isSymbolicLink() ? "directory" : "exists";
  } catch (err) {
    if (err.code === "ENOENT") return "missing";
    throw err;
  }
}

function ensureDir(dir) {
  try {
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) throw new Error(`not a directory: ${dir}`);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    fs.mkdirSync(dir, { recursive: true });
  }
}

function sameContent(a, b) {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

/** True when dest is this installer's own symlink/copy of src (safe to replace). */
function isOwnDestination(src, dest) {
  try {
    const st = fs.lstatSync(dest);
    if (st.isSymbolicLink()) {
      return fs.realpathSync(dest) === fs.realpathSync(src);
    }
    if (st.isFile()) return sameContent(dest, src);
    return false;
  } catch {
    return false;
  }
}

function removeDestination(src, dest, force) {
  const state = destinationState(dest);
  if (state === "missing") return "missing";
  if (state === "directory") {
    throw new Error(`destination is a directory, refusing to replace: ${dest}`);
  }
  // Compatibility guard: never clobber a file owned by the user or another
  // plugin (e.g. an OMO agent with the same name) unless --force is passed.
  if (!force && !isOwnDestination(src, dest)) return "skipped";
  // fs.rmSync removes symlinks themselves (not their targets), including on
  // Windows where a directory junction may otherwise resist unlinkSync.
  fs.rmSync(dest, { force: true });
  return "removed";
}

function linkOrCopy(src, dest, force) {
  const removed = removeDestination(src, dest, force);
  if (removed === "skipped") {
    console.log(`skipped (exists, not ours; use --force to replace): ${dest}`);
    return "skipped";
  }
  try {
    // Files only: Node's Windows default type is "file"; directory junctions
    // are not needed by this installer.
    fs.symlinkSync(src, dest);
    console.log(`linked: ${dest} -> ${src}`);
    return "linked";
  } catch (err) {
    if (err.code === "EPERM" || err.code === "EACCES") {
      fs.copyFileSync(src, dest);
      console.log(`copied (no symlink privilege): ${dest} <- ${src}`);
      return "copied";
    }
    throw new Error(`failed to link ${dest} -> ${src}: ${err.message}`);
  }
}

function install(opts) {
  const base = resolveBase(opts.mode);
  const { commandFiles, agentFiles } = collectSources();

  const commandDestDir = path.join(base, "commands");
  const agentDestDir = path.join(base, "agents");
  const entries = [
    ...commandFiles.map((src) => ({
      src,
      dest: path.join(commandDestDir, path.basename(src)),
    })),
    ...agentFiles.map((src) => ({
      src,
      dest: path.join(agentDestDir, path.basename(src)),
    })),
  ];

  if (opts.dryRun) {
    console.log(`dry-run (${opts.mode}): ${base}`);
    for (const dir of [commandDestDir, agentDestDir]) {
      const state = destinationState(dir);
      if (state === "directory") console.log(`existing dir: ${dir}`);
      else if (state === "missing") console.log(`would create dir: ${dir}`);
      else throw new Error(`destination path is not a directory: ${dir}`);
    }
    for (const { src, dest } of entries) {
      const state = destinationState(dest);
      if (state === "missing") console.log(`would link: ${dest} -> ${src}`);
      else if (opts.force || isOwnDestination(src, dest)) {
        console.log(`would replace: ${dest} -> ${src}`);
      } else {
        console.log(`would skip (exists, not ours; use --force): ${dest}`);
      }
    }
    console.log(
      `dry-run: nothing written (${commandFiles.length} command(s), ${agentFiles.length} agent(s))`,
    );
    return;
  }

  ensureDir(commandDestDir);
  ensureDir(agentDestDir);

  let copied = 0;
  let skipped = 0;
  for (const { src, dest } of entries) {
    const result = linkOrCopy(src, dest, opts.force);
    if (result === "copied") copied += 1;
    if (result === "skipped") skipped += 1;
  }

  console.log(`done (${opts.mode}):`);
  console.log(`  commands: ${commandFiles.length} file(s) -> ${commandDestDir}`);
  console.log(`  agents:   ${agentFiles.length} file(s) -> ${agentDestDir}`);
  if (skipped > 0) {
    console.log(
      `note: ${skipped} file(s) skipped (existing non-installer file; re-run with --force to replace).`,
    );
  }
  if (copied > 0) {
    console.log(
      `note: ${copied} file(s) copied instead of linked (symlink not permitted on this system).`,
    );
  }
  console.log("re-running this installer is idempotent.");
}

function main() {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < MIN_NODE_MAJOR) {
    console.error(
      `FATAL: Node.js >= ${MIN_NODE_MAJOR} is required (running ${process.versions.node}).`,
    );
    return 1;
  }

  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`FATAL: ${err.message}`);
    return 1;
  }

  if (opts.help) {
    console.log(HELP);
    return 0;
  }

  try {
    install(opts);
    return 0;
  } catch (err) {
    console.error(`FATAL: ${err.message}`);
    return 1;
  }
}

process.exitCode = main();
