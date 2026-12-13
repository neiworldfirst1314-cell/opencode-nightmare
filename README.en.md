# opencode-nightmare

**English** | [简体中文](README.md)

Nightmare helps you track long-running tasks in OpenCode v2. The sidebar counts tokens used by subagents toward the session total. Set a budget for each session to get an early warning or block further tool calls at a hard limit.

Wondering where a subagent stopped? Run `/nightmare-subagents` in the parent session and select the agent to read its history, even after the task finished or was interrupted. Press `Esc` to return to the parent.

When the work is ready for review, use `testflight` to run tests and `assesser` to check the results against your requirements and flag anything that needs another pass. Nightmare has no runtime dependencies and needs no separate service.

## Install

Requirements: OpenCode v2.x + Node.js >= 18. The plugin is a source directory — **no `npm install`, no build step**; OpenCode loads `src/index.ts` and `src/tui.tsx` directly.

```bash
git clone https://github.com/neiworldfirst1314-cell/opencode-nightmare.git
cd opencode-nightmare
node scripts/install.mjs
```

`install.mjs` does all of the following in one run:

- Links `commands/*.md` and `agents/{assesser,testflight}.md` into `~/.config/opencode/{commands,agents}`
  (falls back to copying when Windows lacks symlink privileges, printing `copied (no symlink privilege)`).
- Backs up and edits `~/.config/opencode/opencode.json`, adding
  `file:///absolute/path/opencode-nightmare/src` to the `plugins` array. Existing plugins and `//` comments
  are preserved; re-running never adds a duplicate entry.
- Prints the config path, the backup path, and a restart hint.

Common flags:

```bash
node scripts/install.mjs --dry-run         # preview only, writes nothing
node scripts/install.mjs --no-register     # install commands/agents only, leave opencode.json alone
node scripts/install.mjs --project         # install into ./.opencode/ + the project-root opencode.json
node scripts/install.mjs --force           # overwrite user/other-plugin agents with the same name (skipped by default)
```

On Windows, use the thin PowerShell wrapper:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

Manual registration (equivalent to the installer; point the path at your clone):

```json
{
  "plugins": ["file:///abs/path/to/opencode-nightmare/src"]
}
```

**Restart OpenCode / the TUI** after installing so the plugin, commands, and TUI component reload.

> Requires opencode v2.0.26 (verified locally) with the matching `@opencode/plugin` 2.0.26: the plugin registers via `Plugin.define({ id, setup })`.
> `file://` must point at the directory containing `index.ts` (i.e. `.../opencode-nightmare/src`); v2.0.26 only looks for
> `server` or `index` inside that directory and does not resolve the package-root `exports` (pointing at the package root
> fails with "entrypoint not found"), while pointing at a single file is skipped with a warning.

> No `plugin.json` needed; no oh-my-opencode-slim needed.
>
> Registration is either/or (the local global config `~/.config/opencode/opencode.json` currently lists only
> `oh-my-opencode-slim@3.0.5` and `@slkiser/opencode-quota@5.0.3` under `plugins` — **it does not include nightmare**).
> For a global install, add the `file:///.../opencode-nightmare/src` line above to that array; for this project only,
> add it to the project-root `opencode.json` `plugins` array instead.

## Configuration

Copy the example and rename it:

```bash
cp opencode-nightmare/config.example.json ./nightmare.config.json
```

Or use environment variables: `NIGHTMARE_CONFIG=/path/to/json`,
`NIGHTMARE_BUDGET_LIMIT=100000`, `NIGHTMARE_BUDGET_UNIT=tokens|usd`,
`NIGHTMARE_DISABLED_TOOLS=question,webfetch`,
`NIGHTMARE_PERMISSIONS_MODE=sandbox|full` (defaults to `sandbox`; invalid values fall back to `sandbox`).

| Key | Default | Description |
|---|---|---|
| `budget.soft/hard.{limit,unit}` | `soft 100000 tokens / hard 200000 tokens` | Exceeding `soft` only emits a `warn` for reference (never blocks); exceeding `hard` throws and halts everything (including commits); `hard` is auto-clamped up to `soft` when both use the same unit |
| `refineAfterAccept` | `false` | Run one polish pass when acceptance finds nothing and the budget is sufficient; otherwise pass straight through |
| `maxFixRounds` | `2` | Maximum rework rounds after a failed acceptance (`0..10`; `0` = never rework even with defects). Once exceeded, assess stops handing out fix tasks and reports it honestly; `NIGHTMARE_MAX_FIX_ROUNDS` overrides it; the TUI sidebar `rework` row / `/nightmare-settings` can change it per session or globally |
| `context.warnAt/forceAt/action` | `0.7/0.9/ask` | Near the threshold, guidance is injected into the **model-visible system context** (the user's message text is untouched). `warn` tier: one notice per tier — narrow the scope. `force` tier: `action:"compact"` → the plugin calls the host's `session.compact` directly (truly forced; on failure it tells the model to have the user run `/compact`); `action:"ask"` → the model decides (`/compact` now, or finish the current step on a much narrower scope and stop), re-sent every turn until it acts. When the host has no compact API it only degrades to a notice and never pretends to compact |
| `disabledTools` | `["question"]` | Blocked before execution with the reason given; `question` is blocked by default (it waits for human input, which never comes unattended). The TUI settings dialog shows a checkable list (`tools.list`, toggle/clear each) and the config can add/remove entries directly; clearing the list allows everything |
| `permissions.mode` | `sandbox` | Global permission switch: `sandbox` (default — external tools get an advisory warn) / `full` (ordinary tools are not intercepted); the denylist of destructive commands (`rm -rf /`, `mkfs`, `dd`, fork bombs, package install/update, writes to `/etc /boot /sys /proc`, `chmod -R 777 /`, 13 entries in total — see `docs/PERMISSIONS.md`) is refused on the first line of the `before` gate, and `full` does not bypass it |
| `autoCommit` | `false` | Never commits by default; `true` registers the autonomous commit tool, which still respects budget and disabled-tools rules |
| `profileAutoCollect` | `false` | Auto-record tool-result text into the preference snippet buffer (off by default so test logs/command output cannot pollute mirror; `NIGHTMARE_PROFILE_AUTOCOLLECT=1` enables it) |
| `autoRun` | `true` | New root sessions automatically open a run ledger, and the intake prompt is re-attached once to the outbound system prompt (visible user text unchanged; child sessions skipped; `NIGHTMARE_AUTO_RUN=0` disables it). See `forkConfirm` for the consent step |
| `forkConfirm` | `true` | Ask before forking (subagent sessions never fork; `nightmare_todo_create`'s implicit snapshot also waits for consent): `session.created` only creates one boolean host form (field `fork`, deterministic per-session id so multiple plugin instances cannot create duplicates); the run ledger is opened only after the user answers yes, and a refusal/cancel forks nothing. When the host has no form API the plugin does **not** fall back to a silent fork — it injects an in-band instruction telling the model to ask the user first. Manual `nightmare_run start` / `nightmare_todo_fork` also require `confirm:true`. `NIGHTMARE_FORK_CONFIRM=0/false/no/off` or `"forkConfirm": false` restores the old silent fork |
| `subagentConcurrency` | `5` | Cap on subagents **running at the same time** (1..5); it is not a total cap — freed slots can be reused. If the host/OMO enforces a lower limit, the lower value wins |
| `mirror.model` | unset | Dedicated Mirror model `providerID/modelID`; when set, mirroring runs in a nested child session (visible in the session tree); when unset it inherits the session model and creates no child session |
| `orchestratorPersona` | `""` | Injected only into the `orchestrator` agent's system prompt (`session.hook("context")`, outbound only, never written to history; ≤4000 chars, over-limit is refused rather than truncated) |
| `agentsInjection` | `true` | Render `<Agents>` from the host's live agent registry and replace OMO's hard-coded subagent list (only real list blocks are swapped; with no block, ours is appended, so the model knows who to delegate to and what each is for); `false` keeps OMO's text |
| `quotaLive` | `true` | Read every `opencode.json` provider that has `baseURL + apiKey` and `GET {baseURL}/usage` for balance/quota (60s cache, 8s timeout; failures are marked unavailable, never zero-filled); `false` reads the cache only and makes no network calls |
| `repo.maxFiles/maxBytes/maxDepth` | `200/65536/5` | Scan limits |

## Usage

- Read-only tools (ready out of the box): `nightmare_git_status` / `nightmare_git_diff` / `nightmare_git_log` / `nightmare_file_list` / `nightmare_file_read` / `nightmare_session_list` / `nightmare_session_read` / `nightmare_sidebar` (a server-side custom read-only tool returning a four-section JSON view of settings/todo/tokens/compacts; it is **not** the native TUI sidebar — see `src/tui.tsx` for that) / `nightmare_fork_view` (read-only: the fork snapshot plus this session's parent/subagent/native-fork structure; the TUI sidebar's Fork section reads the same view) / `nightmare_quota` (read-only quota cache: provider balance/quota, no network, no writes — see `docs/QUOTA.md`) / `nightmare_branch_list` / `nightmare_repo_read` / `nightmare_ci_preview` / `nightmare_todo_list`; acceptance and testing: `nightmare_assess` / `nightmare_testflight`; todo write tools: `nightmare_todo_create` / `nightmare_todo_add` / `nightmare_todo_status` / `nightmare_todo_close` / `nightmare_todo_fork` (needs `confirm:true` when `forkConfirm` is on) / `nightmare_todo_rollback`; profile tools: `nightmare_persona_get/set` / `nightmare_prefs_get/append/merge` / `nightmare_profile_distill` (collect/pending/clear, over-limit refused with a distill hint) / `nightmare_mirror` (profile summary plan/apply; writes go back through the controlled setPersona/mergePrefs path); write tools (require explicit `confirm:true` plus a private-repo check): `nightmare_branch_create` / `nightmare_repo_write` / `nightmare_ci_apply`.
- Run ledger and clock: `nightmare_run` (start/accept/compare/resume/report — a pure data ledger; `start` needs `confirm:true` when `forkConfirm` is on, and calling `/run_nightmare` is itself the user's consent; when the todo list clears, runs go through needs-assess while non-run sessions keep the old auto-acceptance path) / `nightmare_clock_set` / `nightmare_clock_get` / `nightmare_clock_clear` (stores a `Date.now()` deadline and computes the remainder on query; overwriting requires `confirm:true`; on expiry it only reports — whether to stop is decided by the budget/assess gates; cleared on process restart).
- Commit policy: by default only `nightmare_commit_preview` exists (shows `status`+`diffstat` for human approval, never commits); `nightmare_commit` appears only with `autoCommit:true`.
- Delegated subagent spend: a subagent is its own session (`parentID`), and the parent's host `tokens` never include it. nightmare walks the session tree via `session.list`, sums the whole subtree, and folds it into the budget gate and sidebar (15s throttle, forced on success events); `status.get` also returns `subtree`, and the TUI shows `host <total> tok (+N sub)`. See `docs/USAGE.md §3.2`.
- Delegation targets: the `context` hook reads the host's live agent registry (`agent.list()`), renders an `<Agents>` section, and **replaces** OMO's hard-coded one (only real list blocks; otherwise it appends), telling the model who it can delegate to and what each agent is for. Disable with `agentsInjection:false`. See `docs/AGENTS_INJECTION.md`.
- Balance/quota: besides the `@slkiser/opencode-quota` cache, `nightmare_quota` and the sidebar's `QUOTA / BALANCE` section probe each provider with `baseURL + apiKey` via `GET {baseURL}/usage`, showing `remaining/balance`, weekly/monthly windows and today's spend; failed probes are marked `unavailable`. See `docs/QUOTA.md §3`.
- Usage accounting: budget and sidebar use the host's **cumulative snapshot** from `session.get` / `session.usage.updated`
  (input+output+reasoning+cache.read+cache.write, the same basis as quota); `execute.after` has no token fields, so
  with host support it no longer estimates from tool output text. Only old hosts fall back to `est.` (with a one-time
  warning); unknown values show `—` instead of 0, and unknown never triggers a hard kill. See `docs/USAGE.md`.
- `orchestratorPersona` (the agent persona prompt) is appended only through `session.hook("context")` to the
  `orchestrator` agent's system prompt (outbound only, never written to history, never affects other agents; the agent
  name can be overridden with `NIGHTMARE_ORCHESTRATOR_AGENT`). It is **different from** the profile `persona`
  (`nightmare_persona_*` is the user profile and is agent-independent). The global `persona` profile persists into
  `nightmare.config.json` and is reloaded at startup, shared across sessions and reconnects.
- Fork policy: **every fork is decided by the user** (form yes or a manual `confirm:true`), and **subagent sessions
  never fork** (`nightmare_todo_fork` / `nightmare_run start` are refused; `nightmare_todo_create` creates the list
  without a snapshot). The TUI sidebar's **Fork** section shows the snapshot time/todo/usage, run stage/runID and the
  session tree; `view` opens the full structure.
- Auto mode (`autoRun`, on by default): on `session.created`, **root sessions** (child sessions with a `parentID`
  are always skipped) first honour `forkConfirm`. When it is on (the default) a single boolean host form (field
  `fork`) is created and the `forked` run ledger is opened only after the user answers yes; a refusal or cancel forks
  nothing. If the host has no form API (or `form.create` fails) the plugin does **not** fork silently: it attaches a
  one-shot in-band instruction to the outbound system prompt telling the model to ask the user and call
  `nightmare_run start` with `confirm:true` only after explicit consent. While the run is still `forked`, every **new
  user message** re-attaches the intake prompt (`buildAcceptPrompt`) once and appends it to the **outbound system
  prompt** (it stops after `accept`, so a greeting does not burn it), while the visible user message text stays as-is.
  Only when the host lacks the `context` hook does it fall back to appending via `prompt.text`; if both are missing it
  just injects the in-band instruction and opens no ledger. The ledger is in-memory and resets on restart.
- Settings layering: **global** settings (`/nightmare_settings_global` or `settings.set {scope:"global"}`) are the
  persisted defaults, written to `NIGHTMARE_CONFIG` (or `<cwd>/nightmare.config.json` when unset); new sessions inherit
  them and reconnects do not revert them. **Session** settings (default `scope:"session"`, `/nightmare-settings`) only
  override the current session and persist to the state file (`~/.local/state/opencode/nightmare/sessions.json`,
  overridable with `NIGHTMARE_SESSION_STATE`), never to `nightmare.config.json`; other/new sessions keep the global
  values, and the session override survives a restart. `settings.get` takes `{sessionID, scope}` and returns the
  matching snapshot; `settings.set` replies with `scope`/`sessionID`/`persisted`/`configPath`.
- Subagent concurrency: `subagentConcurrency` (1..5, default 5) is a **simultaneous-run** cap, not a total cap; it is
  injected through the orchestrator system prompt, a slot is reusable once a subagent finishes, and total subagents per
  task are unlimited.
- Session switch: `nightmare_session_control {op:"disable"|"enable"|"status"}` turns the plugin off for a single session
  (budget/context gates, Mirror, auto-injection, and all other `nightmare_*` tools stop), while the **destructive denylist
  stays enforced**; the TUI sidebar has the same switch (RPC `session.set`, state from `status.get`'s `disabled`). The
  switch state persists, so a restart never silently flips it back to "on".
- `todoStore` (`list/add/update`, bridged to the caller's session) is a real implementation; when `setStatus` clears the
  list it runs the acceptance chain automatically (conclusions are recorded only, at most 2 fix rounds, and it never
  spawns a new agent).
- Legacy single-track config `{ budget: { unit, limit, onExceeded } }` is compatibility-only (not canonical): `limit`
  maps to equal soft+hard; `onExceeded:"stop"` keeps the hard block; every other value (including the old `confirm`,
  which equals `warn` — warn only, never blocks, since the server side has no confirm interaction; the TUI settings
  dialog's confirm only covers settings changes) uses soft semantics (hard parked at an unreachable limit). New configs
  should write the dual-track `soft`/`hard` directly.
- Disabled example: with `"disabledTools": ["question"]`, calling question returns
  `nightmare: tool "question" is disabled…` immediately.
- Permission example: under `"permissions": { "mode": "full" }` ordinary tools pass silently, but
  `rm -rf /` and the rest of the denylist still throw `nightmare: destructive command refused by denylist…` (`full` does
  not bypass it; all 13 entries are in `docs/PERMISSIONS.md`).
- Compatibility: findings from a hands-on check against opencode v2.0.26 + omo 3.0.5, and the collaboration path, are in
  `docs/COMPAT.md`; `nightmare_sidebar` is a custom read-only JSON view (not the native TUI sidebar; the native sidebar
  comes from `src/tui.tsx`, and the two are independent).

## Terminal slash commands and the native TUI sidebar

- The native TUI sidebar comes from `src/tui.tsx` (TUI plugin API: `Plugin.define({ id, setup })` +
  `ui.slot({ append: "sidebar.content" })`). When the terminal is too narrow (roughly <106 columns) the host
  **hides the 42-column sidebar outright**; in that case use `/nightmare-status` to read the same read-only text
  snapshot as a fallback.
- `nightmare_sidebar` is **still** a server-side custom read-only tool returning a four-section JSON view of
  settings/todo/tokens/compacts; it is not the native TUI sidebar, mounts no TUI, pushes nothing, and never stays
  resident. The native sidebar (`src/tui.tsx`) and the JSON tool are two independent capabilities — do not conflate them
  in docs.
- TUI slash commands (`context.keymap.layer`, also in the command palette):
  - `/nightmare-settings`: edit the **current session's** permissions.mode, budget soft/hard,
    context warn/force/action, mirror target, refineAfterAccept, maxFixRounds, etc.; defaults to `scope:"session"`,
    affecting only the current session without touching the config file, while other/new sessions keep the global values.
  - `/nightmare_settings_global` (alias `/nightmare-settings-global`): edit the **global defaults**, persisted to
    `NIGHTMARE_CONFIG`; new sessions inherit them, and the current session follows immediately when it has no override.
  - Both go through the server RPC `settings.set` and must get `applied` back plus a returned/re-read snapshot before
    reporting success; clamps, rejections, and RPC failures surface as warning/error and are never reported as applied.
    When RPC is unavailable the sidebar shows `unavailable` and settings are not editable.
  - `/nightmare_stop` (alias `/nightmare-stop`): stop nightmare for the current session (RPC `session.set {disabled:true}`);
    budget/context gates, Mirror, auto-injection, and other `nightmare_*` tools all stop, while the destructive denylist
    stays enforced. `/nightmare-on` restores it.
  - `/budget-refresh`: clear the **current session's budget consumption** and the hard-kill flag, keeping the soft/hard
    values; a baseline offsets the host's cumulative tokens, so it does not immediately re-trigger hard. Usable even when
    hard is locked (RPC `budget.reset` bypasses the budget gate).
  - `/nightmare-status`: a read-only text snapshot of the current session (especially useful when the sidebar is hidden).
  - `/nightmare_quota`: read `@slkiser/opencode-quota`'s local cache and show provider balance/quota; no network, no writes,
    shows the true cache age (marked stale beyond 6h), and honestly reports an empty cache.
  - `/nightmare-about`: config/security notes (opens even when RPC is unavailable).
  - Sidebar `plugin` row: one-click switch for this session (RPC `session.set`, flipped only after the server confirms).
    When off, the sidebar shows `plugin off · denylist still enforced` and other `nightmare_*` tools are refused.
  - `/nightmare-off`, `/nightmare-on`: keybinds for the same switch (they call only `session.set`, never the model).
- `/nightmare_session <off|on|status>` (`commands/nightmare_session.md`) is the server-side canonical switch command: it
  calls `nightmare_session_control`, and on `off` **restores the user's original config** (no persona injection, no
  dedicated Mirror model, run ledger and pending injections dropped) — equivalent to vanilla OpenCode; it writes no config
  file, and the denylist stays enforced.
  - `nightmare.runflow` has a command-palette entry only, no slash, so it cannot shadow the canonical `/run_nightmare`.
- `/run_nightmare` is still defined by the Markdown command file `commands/run_nightmare.md`
  (frontmatter `description` + intake prompt body, same semantics as `docs/RUN_NIGHTMARE.md §4 buildAcceptPrompt`).
  Install (no package install, no instance start, idempotent and re-runnable):

```bash
node scripts/install.mjs                    # cross-platform (recommended): link commands/agents + register the plugin in opencode.json
node scripts/install.mjs --no-register      # commands/agents only, leave opencode.json alone
node scripts/install.mjs --project          # project level → ./.opencode/ + the project-root opencode.json
node scripts/install.mjs --dry-run          # preview only, write nothing
powershell -ExecutionPolicy Bypass -File scripts\install.ps1   # Windows wrapper
ls -la ~/.config/opencode/{commands,agents} # read-only check of host discovery (starts no process)
```

The installer first backs up `opencode.json` (`opencode.json.bak.<timestamp>`) and preserves existing plugins and
comments; it only replaces its own symlinks/copies with identical content, skips same-named files owned by the user or
OMO by default, and overwrites them only with `--force`. `install-commands.sh` is the old file-linking-only entry point
and does not register the plugin.

## Terminal TUI sidebar implementation (`src/tui.tsx`, a separate `./tui` export)

- The server tools remain `.` (`src/index.ts`); the TUI sidebar is a separate `./tui` export
  (`src/tui.tsx`, `import { Plugin } from "@opencode/plugin/tui"`). OpenCode v2.0.26 discovers `index.ts` and `tui.tsx`
  through the **`src` directory with no package `exports`** (the `exports` mapping is documentation only; the host does
  not resolve it); `tsc --noEmit` covers `src/**/*.tsx`.
- Sidebar data comes only from server RPC: `status.get` (budget/usage/context/clock/todo/mirror/disabled),
  `settings.get` (`{sessionID, scope}` snapshot), `settings.set` (writes `scope:"session"|"global"`), `session.set`
  (this session's plugin switch), `clock.clear` (clears the deadline), `quota.get` (read-only balance/quota cache).
  `quota.get {json:true}` returns a structured `{ ok, state }`, which the sidebar renders as a `QUOTA / BALANCE` section:
  one row per provider (primary metric + true cache age, with `stale` appended beyond 6h and a warning color), at most 3
  rows (2 when compact), anything beyond collapsed into `+N more providers`; no cache / empty cache / missing fields show
  `missing · run /quota` / `empty · run /quota` / `no values` respectively, and it **never zero-fills**; clicking a row
  opens the full text report. Plugin delta usage is marked `est.` (compact shows `~`), and a missing host cumulative shows
  `host —`; there are no local defaults and no invented numbers. Long text is truncated by layout; the session id shows
  only the last 4 characters; RPC errors are collapsed and obvious credentials redacted; it never renders the transcript,
  tool output, or full paths.
- Session settings: `settings.set` defaults to `scope:"session"`, writes only this session's override, persists to the
  state file (`~/.local/state/opencode/nightmare/sessions.json`, overridable with `NIGHTMARE_SESSION_STATE`; LRU of 100
  sessions), **never writes the config file**, does not affect other/new sessions, and the override survives a restart.
  Global settings: `scope:"global"` changes memory first, then merges the changed subset back into `NIGHTMARE_CONFIG`
  (or `<cwd>/nightmare.config.json` when unset, preserving unknown keys); reconnects read it back via `loadConfig` and no
  longer fall back to factory values. It replies with `scope`/`sessionID`/`persisted`/`configPath`, reporting
  `persistError` honestly on failure. The TUI still never writes `opencode.json` or the config file directly; when RPC
  cannot connect, settings are unavailable for both display and editing.
- Mirror remains a server-side automatic run (after `session.execution.succeeded`, generate in the same session — see
  `docs/MIRROR.md §5`); the TUI only shows state and target and never triggers, generates, parses, or writes back.
- No timers/polling: mounting, switching sessions, typed `context.data.on` events, and explicit refreshes trigger reads;
  the sidebar cache is `storage.memory` (≤32 sessions) and is never persisted.

## Verification

```bash
cd opencode-nightmare && npm run typecheck     # covers src/**/*.ts and src/**/*.tsx
node scripts/quota-regression.test.mjs          # read-only quota cache parsing
node scripts/session-state-regression.test.mjs  # session override/switch/baseline persistence
node scripts/install-regression.test.mjs        # installer registration/backup/idempotency/project level
node -e "import('./src/index.ts')"             # loaded by opencode's ts-loader (bare node cannot run ts directly)
```
The host is the source of truth: open the project in OpenCode and confirm the 7+1 `nightmare_*` tools are visible and
that over-budget/disabled behaviour matches the DESIGN.md matrix.

- The real terminal look of the TUI sidebar has not been verified in this environment (Node has no OpenTUI native FFI and
  no Bun, and the host was not started); `npm run typecheck` plus mocked lifecycle/settings checks are done. Manual
  verification inside OpenCode is recommended for the 42-column sidebar layout, the narrow-terminal (<106 columns) hiding,
  and the `/nightmare-status` fallback.
