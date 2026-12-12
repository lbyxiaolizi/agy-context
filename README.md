# Antigravity Context & Token Inspector (`agy-context`)

<p align="center">
  <img src="assets/logo.svg" alt="Context Inspector Logo" width="56">
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://github.com/lbyxiaolizi/agy-context/releases"><img src="https://img.shields.io/github/v/release/lbyxiaolizi/agy-context?color=blue&logo=github" alt="Release v26.5.1"></a>
  <a href="https://github.com/lbyxiaolizi/agy-context"><img src="https://img.shields.io/badge/Platform-Google_Antigravity-000000.svg?logo=google" alt="Platform"></a>
  <a href="https://github.com/lbyxiaolizi/agy-context"><img src="https://img.shields.io/badge/Node.js-%3E%3D18.0-339933.svg?logo=node.js" alt="Node.js"></a>
</p>

高性能本地上下文诊断、Token 用量分析、多账号额度管理与纯 Node.js 内核定制插件，专为 **Google Antigravity** 打造（**v26.5.1**）。

提供 **双端一体视图**（左侧边栏全屏 **MCP App Dashboard** + 右侧辅助栏 **Sidecar Aux Pane**）以及 **Model-Visible 只读诊断工具**，基于纯 Node.js 零外部依赖运行。

---

> ### English Overview
> **Antigravity Context & Token Inspector** (`agy-context`, v26.5.1) provides both a **Left-Sidebar Fullscreen MCP App Dashboard** and a **Right-Sidebar Auxiliary Pane Sidecar** for Google Antigravity. It delivers real-time context window monitoring, per-turn prompt cache hit ratio & 0-cache diagnostics, 365-day activity heatmaps, live multi-task monitoring, multi-model cost analytics, encrypted multi-account switching, pure-Node kernel context unlocking & built-in prompt editing, and model-visible diagnostic MCP tools.

---

## 核心架构与特性 (Key Features)

### 1. 双端控制台：左侧全屏 Dashboard + 右侧 Aux Pane
* **左侧边栏全屏看板 (Fullscreen MCP App Dashboard)**：通过 `mcp_config.json` 启动本地 MCP App 服务（`scripts/mcp-app-server.mjs`），在 Antigravity 左侧边栏 **`Plugins -> Context Inspector`** 原生全屏展开，统一承载概览热力图、实时任务监控、单会话深潜、全局统计、多账号保险箱与内核/更新管理。
* **右侧辅助栏常驻面板 (Sidecar Aux Pane)**：后台 Sidecar 守护进程常驻运行，支持在右侧面板实时查看当前会话窗口占用、每轮缓存命中率、大体积内容排行、全局统计与内核设置，并通过 SSE (`/api/events`) 实时同步状态与会话跳转。
* **Model-Visible 只读诊断工具**：向对话模型开放 `get_context_summary`、`get_token_usage`、`get_account_quota` 三个只读 MCP 工具，支持在对话中直接查询上下文预算、Token/费用统计与账号配额。

### 2. 单会话诊断、每轮缓存命中率与 0-Cache 排障
* **会话窗口实时占用 (Context Window Gauge)**：动态展示已占用 Tokens、当前有效上限 (`effectiveLimit` / `modelLimit` / 预设档位) 与健康状态（良好 / 警告 >60% / 危险 >80%）。
* **双组与四维构成明细**：支持官方 2-Group 视图（`Instructions and tools` / `Conversation`）与四维构成剖析（系统提示词、工具 I/O、用户输入、模型输出与深度思考），并统计高频工具调用体积。
* **双轴每轮缓存命中率曲线与明细表**：在同一张交互式 SVG 图表中同步绘制上下文 Token 增长与 **Prompt Cache Hit Ratio (%)** 曲线，附带 `每轮缓存命中记录` 明细表（Turn / Model / 上下文 / 缓存读取 / 命中率 / 输出）。
* **0-Cache 诊断定位**：自动识别导致缓存未命中的关键原因（如同模型间隔过长 `same_model_gap_seconds` 触发 TTL 过期，或跨轮次发生 `model_switched` 模型切换）。
* **消耗排行与压缩记录**：定位 Top 10 巨型输入项（大型文件、冗长命令输出）并记录会话自动/手动压缩节点。

### 3. 365 天活跃热力图、多任务监控与全局用量大盘
* **365 天活跃热力图**：支持按自然日查看历史活跃度与工作强度分布。
* **多任务进度监控 (Task Monitor)**：实时聚合运行中、等待中与已完成会话及其子智能体 (Subagents) 进度，支持未读标记、一键定位跳转到对应会话。
* **全局用量与费用核算**：支持 **今天 / 昨天 / 近 3 天 / 近 7 天 / 近 30 天** 切换与自定义日期范围，展示 8 项核心指标（总 Token、输入、输出、缓存命中率、预估费用、TTFT 首字延迟、生成速度 token/s、平均输入规模），并支持多模型费率表与自定义价格覆盖。

### 4. 多账号加密保险箱 (Multi-Account Vault)
* **本地加密存储**：账号快照与凭据以 AES-GCM 加密保存于 `~/.gemini/antigravity/plugin_data/agy-context/accounts.vault.json`（主密钥受 OS Keychain / `secret-tool` / DPAPI 保护，配合跨进程文件锁防并发损坏）。
* **额度实时探测与快速切换**：支持查看各模型组剩余配额百分比、重置倒计时与周额度封顶提示，支持别名管理、捕获当前账号快照及一键切换账号。

### 5. 纯 Node.js 内核定制 (上下文解锁 · 内置提示词编辑器)
基于纯 Node.js（`scripts/binary-patcher.mjs`、`scripts/customization-service.mjs`、`scripts/context-unlocker.mjs`，零 Python 依赖）实现格式感知、固定长度的二进制检测与事务化修改：

* **多目标自动识别**：自动发现 Desktop 内核（macOS/Windows/Linux `language_server`）、旧版 IDE 扩展内核（`language_server_windows_x64.exe`）、IDE 2.6+ 后端（`~/.gemini/bin/agy`）以及独立 `agy` CLI（支持 `AGY_CONTEXT_BINARY` 指定自定义目标），识别 Mach-O 64（arm64/x64）、PE64（x64/arm64）与 ELF64（x64/arm64）。
* **上下文门控解锁 (`stock` / `512k` / `900k` / `dynamic`)**：
  - **Server (`language_server`)**：自动匹配并修改 **Gate 3A**（`utils.GetCheckpointConfig`，含 x64 REX 寄存器扩展）与 **Gate 3B**（`config.applyFeatureProviderCheckpointOverrideConfig`），兼容无 `EXP_CHECKPOINT` 的旧版 IDE PE 内核。
  - **`agy` CLI**：联动解锁 **Gate 1**（`offersContextWindow`）、**Gate 2**（`store.(*Store).ContextWindow`，在 arm64/x64 上优先采用保留 `store.AutoCompactOverride` 的 Rich Tail Patch）、**Gate 3A** 与 **Gate 3B**，并事务化同步 `~/.gemini/config/config.json` 与 `~/.gemini/antigravity-cli/settings.json`（保留 `originalContextWindow` 原始基线，不污染原值）。
* **内置系统提示词编辑器 (Built-in Prompt Editor)**：
  - 基于 Go `embed.FS` 精确解析内置 `.tmpl` 槽位，`identity.tmpl` 为只读保护；编辑器实时显示 UTF-8 字节预算进度条，拒绝 `{{` / `}}` 与 `\0` 等可能导致启动异常的输入，并对 x64 `genericsystemprompt.applyEdits` 初始化校验做同步切换。
* **安全备份、基线重设与事务回滚**：
  - 首次修改前自动将原始二进制完整备份至插件目录外的 `~/.gemini/agy-context-backups`（可通过 `AGY_CONTEXT_BACKUP_DIR` 覆盖）。
  - 每次修改前强制校验当前文件 SHA-256（`expectedHash` 乐观锁），macOS 修改后自动执行 ad-hoc 重签（保留原始 `Identifier` 与安全 entitlements）；执行恢复原版时原样写回原始字节与签名。
  - 客户端升级为新版官方原版 (`stock`) 时支持手动/自动重建基线 (`rebaseline`)；写入或配置同步失败时自动执行事务回滚。

### 6. 在线检查更新与一键热重载
* 自动检查 GitHub Releases（支持 SHA-256 校验与 `raw.githubusercontent.com` / jsDelivr 回退），下载后原子备份、精简安装运行时白名单文件、失败时自动清理新增文件并安全回滚，随后通过 `ManageSidecar` + `RefreshMcpServers` 自动热重载后台服务。

---

## 安装与分发 (Quick Start)

> **前置要求**：系统 `PATH` 中需包含 **Node.js >= 18.0**（左侧边栏全屏 MCP App Dashboard 通过 `mcp_config.json` 调用 `node` 启动）。

克隆或解压本仓库后，在目录内运行对应平台的安装脚本：

#### macOS / Linux:
```bash
chmod +x install.sh && ./install.sh
```

#### Windows (PowerShell):
```powershell
.\install.ps1
```

安装脚本会自动完成：
1. 若源码较新则自动执行 `node scripts/build-mcp-app.mjs` 构建 `mcp-app/dashboard.html`。
2. 仅复制精简运行时白名单文件至 `~/.gemini/config/plugins/agy-context`（排除源码、测试与旧版遗留文件）。
3. 以无 BOM UTF-8 写入/更新 `~/.gemini/config/config.json` 中的 `plugins["agy-context"].enabled = true`。
4. 写入 `pending-mcp-refresh.flag` 并自动触发 Sidecar 重启（`DISABLE -> ENABLE`）及 `RefreshMcpServers` 热注册。

---

## 唤出与使用 (How to Open)

1. **左侧全屏看板（推荐）**：打开 Antigravity 左侧边栏 **`Plugins`** -> **`Context Inspector`**。
2. **右侧辅助栏面板**：点击 Antigravity 右上角 `...` 菜单 -> **`Extensions >`** -> 选择 **`Context Usage`**。
3. **对话内快捷链接**：在任意对话中点击或打开 `sidecar://agy-context/context-panel/`。

---

## 一键卸载 (Uninstall)

在源码目录或已安装插件目录中运行卸载脚本：

* **macOS / Linux**：`./uninstall.sh`
* **Windows (PowerShell)**：`.\uninstall.ps1`

卸载流程会先安全停止后台 Sidecar 进程，再删除插件目录、遗留 sidecar 目录、运行时状态标志并清理 `config.json` 注册项，最后调用 `RefreshMcpServers` 刷新 MCP 列表。  
用户持久化数据（账号保险箱与 Token 索引 `~/.gemini/antigravity/plugin_data/agy-context`）以及内核原始备份（`~/.gemini/agy-context-backups`）默认保留以防数据或恢复基线丢失，脚本结束时会提示具体路径以便按需手动清理。

---

## 开发与测试 (Development & Tests)

```bash
# 重新打包单文件 MCP App Dashboard
node scripts/build-mcp-app.mjs

# 运行全部单元测试（使用独立合成样本与临时目录，不触碰真实 Antigravity 二进制或用户配置）
node --test scripts/binary-patcher.test.mjs scripts/context-analyzer.test.mjs
```

---

## License & Credits

* **Repository**: [https://github.com/lbyxiaolizi/agy-context](https://github.com/lbyxiaolizi/agy-context)
* **Platform**: Google Antigravity
* **License**: [Apache License 2.0](LICENSE)
* **Kernel Reference**: [justhil/agy-tool](https://github.com/justhil/agy-tool)
