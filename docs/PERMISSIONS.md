# PERMISSIONS — 全局权限开关（`permissions.mode` + denylist）

`NightmareConfig.permissions = { mode: "sandbox" | "full" }`，默认 `sandbox`。
宿主（opencode）自身的 sandbox/permission 系统保持最终权威；本插件只做插件层门控，
不授予宿主权限、不修改宿主配置。

## 1. mode 语义

| mode | 普通工具 | denylist 破坏性指令 |
|---|---|---|
| `sandbox`（默认） | 非 `nightmare_*` 外部工具放行 + 一条 `console.warn` 建议复核（reference only，永不抛错） | `before` 门首行强制拒绝（抛错），绕不过 |
| `full` | 普通工具静默放行（沙箱不拦截普通工具） | 同左：`before` 门首行强制拒绝（抛错），**full 也绕不过** |

`disabledTools`、hard 预算 kill、context 门在两档下行为不变（`full` 不解除它们）。

## 2. Denylist（before 门强制执行，full 也绕不过）

载荷检测：`tool.execute.before` 首行对命令类字段
（`command/cmd/script/input/args/text/toolInput/params` + 全载荷 JSON 回退，8KiB 截断）
做纯文本正则匹配（`rm` 目标另做 token 级语义检查，见 §2）；只拒绝执行，不执行任何东西。

| # | id | 命中示例 | 拒绝原因 |
|---|---|---|---|
| 1 | `rm-rf-root` | `rm -rf /`、`rm -rf /*`、`rm -rf ~/`、`rm -rf "$HOME"`、`rm -rf ${HOME}`、`rm -r -f /`（引号/分体参数变体） | 根删 / 家目录删 |
| 2 | `rm-rf-root-alt` | `rm -fr /`（参数顺序变体） | 同上 |
| 3 | `rm-wildcard-root` | `rm /*`、`rm -i /*` | 根通配删 |
| 4 | `rm-no-preserve-root` | 任意含 `--no-preserve-root` | 绕过 root 保护 |
| 5 | `mkfs` | `mkfs.ext4 /dev/sda1`、`mkfs /dev/sdb` | 格式化块设备 |
| 6 | `dd-to-device` | `dd if=x of=/dev/sda` | 写裸设备毁盘 |
| 7 | `dd-generic` | `dd if=/dev/zero of=...` | dd 裸拷贝（设备写） |
| 8 | `fork-bomb` | `:(){ :|:& };:` | fork 炸弹 |
| 9 | `pkg-install` | `apt-get install x`、`apt update`、`yum install`、`dnf upgrade`、`pacman -S`、`brew install`、`apk add` 类含 `install/update/upgrade` | 系统包管理器变更系统 |
| 10 | `sys-write` | `echo x > /etc/passwd`、`cat f \| tee /sys/...`、`dd of=/proc/...` | 重定向写入 `/etc /boot /sys /proc` |
| 11 | `sys-path-exec` | `chmod … /etc/…`、`rm -rf /boot/…`、`mv a /sys/…` | 直接改动系统路径 |
| 12 | `chmod-777-root` | `chmod 777 /`、`chmod -R 777 /*` | 根 world-writable |
| 13 | `chmod-R-777` | `chmod -R 777 .` 任何递归 777 | 递归 world-writable |

实现位置：`src/index.ts` → `PERMISSIONS_DENYLIST` / `matchDenyReason()` /
`rmTargetsRootOrHome()`（token 级 `rm` 递归+强制+根/家目录目标检查）/
`deniedMessage()`；门位置：`tool.execute.before` 第 0 步（早于 killed/budget/disabled）。

### 2.1 扫描范围（避免误伤写文件）

`extractCommandText(payload, toolName)` 只对**命令类**载荷做全文扫描：

- `command` / `cmd` / `script` 三个字段：**任何工具**都扫描；
- `input` / `args` / `text` / `toolInput` / `params` + 全载荷 JSON 回退：仅在工具名
  形如 shell/exec/bash/run/command/terminal/process，或工具名未知时扫描。

原因：`write` / `edit` / `nightmare_repo_write` 的载荷是**文件内容**，正文里合法引用
危险命令（例如安全文档）不应被当成执行意图。修复前写这类文档会被误拒。
`nightmare_*` 工具一律不做全文回退扫描（它们不执行 shell）。

## 3. 配置

`nightmare.config.json`（见 `config.example.json`）：

```json
{ "permissions": { "mode": "sandbox" } }
```

环境变量：`NIGHTMARE_PERMISSIONS_MODE=sandbox|full`（大小写不敏感，前后空格忽略；
非法值回落 `sandbox`）。优先级：显式 `loadConfig` 参数 > `NIGHTMARE_PERMISSIONS_MODE` >
配置文件 > 默认 `sandbox`。

无效/缺失一律 fail-closed 回 `sandbox`。
