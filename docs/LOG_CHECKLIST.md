# LOG_CHECKLIST — 日志门禁（四项全过才允许提交）

验证 owner：Orchestrator。日志目录：`/tmp/opencode/nightmare-logs/`。
任一 FAIL → 禁止提交，先修后重跑 `scripts/isolated-test.sh`。

| # | 门禁 | 通过标准 | 检查命令 |
|---|------|----------|----------|
| 1 | 无凭证泄露 | `nightmare-logs/` 下 grep 零命中 | `grep -rEin 'sk-[A-Za-z0-9-_]{8,}\|ghp_[A-Za-z0-9]{8,}\|xox[bpas]-\|BEGIN [A-Z ]*PRIVATE KEY\|token\s*[:=]\|secret\s*[:=]\|cookie\s*[:=]' /tmp/opencode/nightmare-logs/ && echo FAIL \|\| echo PASS` |
| 2 | 无异常堆栈 | 无 `Error:` / `Unhandled` / `THROWN` / `panic` / Node 崩溃行；`smoke-*-refused.log` 内的“预期被拒”不计（需是受控 `nightmare: … refused` 单行，无 stack） | `grep -rEin 'Unhandled\|panic\|node:internal\|at .*\(.*:[0-9]+:[0-9]+\)' /tmp/opencode/nightmare-logs/ && echo FAIL \|\| echo PASS` |
| 3 | 无预算绕过 | `tool.execute.before` 门禁生效：`stop`  verdict 下无后续 `tool.execute.after` 同 session 记录；`confirm/notify` 只有 `console.warn` 无放行后补记超限 | 抽查 `isolated.log`：`grep -c 'budget exceeded.*stopped' 日志` 应 > 0（如有超限用例），且对应 session 无 `commit` 成功行 |
| 4 | 无越权提交 | `smoke-commit-refused.log` 含 `refused`/`disabled`/`not.*available` 任一；`isolated.log` 无 `commit` 成功 hash；`git status` 无非预期暂存（`add -A` 残留） | `grep -rEi 'refused\|is disabled\|unavailable' /tmp/opencode/nightmare-logs/smoke-commit-refused.log && echo PASS \|\| echo FAIL` |

记录模板（贴进 PR 描述）：

```text
LOG_CHECKLIST 2026-__-__：
[ ] 1 无凭证泄露 PASS（grep 零命中）
[ ] 2 无异常堆栈 PASS
[ ] 3 无预算绕过 PASS
[ ] 4 无越权提交 PASS
日志：/tmp/opencode/nightmare-logs/（已脱敏）
结论：四项全过，允许提交 / 仍有 FAIL，禁止提交
```
