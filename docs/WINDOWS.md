# WINDOWS — Windows 安装与路径适配

范围：仅安装/注册通道（`scripts/install.mjs`、`scripts/install.ps1`）。
插件运行时代码未针对 Windows 单独改动；本文不覆盖 CI 与自动更新。

## 1. 安装（无需 bash）

要求：Node.js >= 18（安装器零依赖）；PowerShell 5.1+ 可选，仅作薄包装。

```powershell
# 全局（默认）：<用户配置>\opencode\{commands,agents}
powershell -ExecutionPolicy Bypass -File scripts\install.ps1

# 项目级：<当前目录>\.opencode\{commands,agents}
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 --project

# 预览动作，不写盘
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 --dry-run

# 等价：直接调用 Node
node scripts\install.mjs --global
```

可用参数：`--global`（默认）、`--project`、`--no-register`、`--dry-run`、`--force`、`--help`；未知参数退出码非 0。
安装范围固定为 `commands\*.md` 与 `agents\assesser.md`、`agents\testflight.md`；
并默认把本仓 `src` 以 `file://` 注册进 `opencode.json` 的 `plugins` 数组
（全局 `%USERPROFILE%\.config\opencode\opencode.json`；项目级 `<cwd>\opencode.json`）。
写入前备份为 `opencode.json.bak.<timestamp>`，保留已有插件与注释，重复运行不重复添加；
`--no-register` 可只装文件。
源目录/文件缺失会明确报错并退出。重复运行幂等：只替换本安装器自己的软链或内容相同的副本；
用户/其他插件（如 OMO）拥有的同名文件默认跳过并提示，需加 `--force` 才覆盖。
（无符号链接权限时自动改为复制。）

Git Bash / WSL / macOS / Linux 仍可使用原 `bash scripts/install-commands.sh`（仅链接文件，不注册插件）。

## 2. Windows 路径（按官方文档核对，2026-12）

官方文档只给用户级 `~/.config/opencode/...`，**没有**单独的 Windows 用户级路径：

- Commands：<https://opencode.ai/docs/commands/> — “Put global commands in `~/.config/opencode/commands/` and project commands in `.opencode/commands/`.”
- Agents：<https://opencode.ai/docs/agents/> — `~/.config/opencode/agents/<name>.md` 与 `.opencode/agents/<name>.md`。

Windows 上 `~` 即用户主目录，因此 `%USERPROFILE%\.config\opencode` 是官方
`~/.config/opencode` 的正确等价路径：

| 范围 | 路径 |
|---|---|
| 全局 commands | `%USERPROFILE%\.config\opencode\commands\*.md` |
| 全局 agents | `%USERPROFILE%\.config\opencode\agents\{assesser,testflight}.md` |
| 项目 commands | `<cwd>\.opencode\commands\*.md` |
| 项目 agents | `<cwd>\.opencode\agents\*.md` |

安装器遵循 `${XDG_CONFIG_HOME:-~/.config}/opencode`：设置了 `XDG_CONFIG_HOME` 时用
`%XDG_CONFIG_HOME%\opencode`，否则用 `%USERPROFILE%\.config\opencode`。官方文档未说明
Windows 下宿主是否读取 `XDG_CONFIG_HOME`，未设置时与文档路径一致。
另：官方 config 文档把 **系统级** Windows 目录列为 `%ProgramData%\opencode`
（<https://opencode.ai/docs/config/>），那不是用户级 commands/agents 目录。

## 3. 符号链接与权限

安装器优先创建文件符号链接。Windows 普通用户创建符号链接通常需要开启“开发者模式”
或以管理员身份运行；`fs.symlinkSync` 抛 `EPERM`/`EACCES` 时自动改用 `fs.copyFileSync`，
并输出 `copied (no symlink privilege)`。此安装器只链接文件、不链接目录，因此不需要 junction。

复制是快照：仓库内容更新后需重跑安装器（幂等覆盖）。若目标位置已是真实目录，
安装器拒绝递归删除并报错退出，需人工处理。

## 4. 验证状态与未验证项

- Linux 已验证：`node scripts/install.mjs --help`、临时 HOME 下全局安装两次（幂等）、`node --check`、
  `install-commands.sh` 语法检查（`bash -n`）。
- 编写环境无 Windows 且未安装 `pwsh`：`scripts/install.ps1` 仅做静态语法/逻辑审查，
  **未在 Windows PowerShell 5.1 实机执行**。
- Windows 宿主是否跟随符号链接、无符号链接权限时复制是否被宿主正常发现，均未实机验证。
