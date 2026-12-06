# Changelog / 更新日志

## 0.5.3

### English

- **Live chat tab focus tracking & click-to-open composer pill**: reads Kiro's `kiro-session:/` editor tabs via `vscode.window.tabGroups` so switching between visible chat tabs immediately updates the status bar and chat composer overlay without waiting for file writes (chat tabs hidden in the background never override the sidebar chat); left-clicking the composer `tok/s` pill or popover footer jumps straight to that session's detail card in Kiro Usage. The overlay now only attaches to Kiro's own webviews.
- **WSL, Remote SSH, Dev Containers & Cloud session support**: normalizes `vscode-remote://` (`wsl+`, `ssh-remote+`, `dev-container+`) and `\\wsl.localhost\` workspace paths, discovers session and `.kiro-server` log directories of WSL distros that are already running on Windows (it never boots a stopped distro; scans are throttled and time-limited), recognizes `cloud-sandbox` execution targets, and displays environment badges (`WSL`, `SSH`, `Container`, `Cloud`) across the dashboard and exports.
- **Daily & per-session credit burn alerts**: added optional `toysForKiro.budget.dailyCredits` and `toysForKiro.budget.sessionCredits` thresholds (configurable in the built-in Settings tab) that smoothly tint the chat composer pill, status bar, and session cards in amber at 80% and coral-red at 100% with zero modal popups, plus a live daily budget meter in Quota.

### 简体中文

- **聊天标签精准跟焦与输入框胶囊点击跳转**：监听 Kiro 的 `kiro-session:/` 聊天编辑器标签页，切换可见的对话标签时即刻同步更新状态栏与聊天框浮窗数据（藏在后台的旧标签不会抢走侧边栏聊天的焦点）；左键点击输入框旁的 `tok/s` 胶囊或浮窗底部按钮可直接跳转至用量面板中对应的会话详情卡片；聊天框注入只作用于 Kiro 自己的界面。
- **WSL、Remote SSH、开发容器与云端会话全环境适配**：支持 `vscode-remote://`（`wsl+`、`ssh-remote+`、`dev-container+`）与 `\\wsl.localhost\` 远程工作区路径归一化匹配，在 Windows 上只采集已在运行的 WSL 发行版内的会话与 `.kiro-server` 日志（不会唤醒已停止的子系统，扫描带节流与超时保护），识别 `cloud-sandbox` 云端沙箱会话，并在面板与导出报表中展示环境来源标签。
- **单日参考预算与单会话超支变色预警**：新增可选设置 `toysForKiro.budget.dailyCredits` 与 `toysForKiro.budget.sessionCredits`（可在内置设置页直接调整），达到阈值的 80% 与 100% 时自动将聊天框速率胶囊、状态栏与会话卡片变为琥珀色或暖红色提醒（无弹窗打扰），并在额度页展示今日预算进度条。

## 0.5.2

### English

- **Context window breakdown & compaction tracking**: parses active session history, tool I/O, Steering rules, attached files, MCP tools, skills, memory, and system overhead (plus Kiro's native `contextBreakdown` and window size when present), tracks `summarization` compaction watermarks (`Compacted Nx`), and renders a multi-segment color bar in both the status bar hover popover (inline SVG) and the Session detail card (with bidirectional hover highlighting).
- **Dual status bar with live speed & throughput curve**: defaults to a two-item status bar (`split`, configurable to `compact` via `toysForKiro.statusBar.layout`) pairing the Context ring on the left with live/latest `tok/s` and credits on the right. Hovering or opening a session shows average speed, outlier-filtered peak speed, latest speed, P95 TTFT, and a 14-request **Recent throughput** spline chart; Overview also shows per-model speed and latency.
- **Subagent hierarchy & auto-approval attribution**: links child subagent sessions (`parentSessionId` / `sub_agent_start`) under their parent session with per-subagent progress bars and combined totals, prevents double-counting `delegated` credits against local child sessions, and counts Kiro **Approve for me** auto-approved actions.
- **Extended time ranges**: added **Yesterday** (`yesterday`), **This week** (`week`), and **This month** (`month`) ranges alongside the existing options, and remembers the last selected range across panel reopens.
- **Token unit (`K/M/B` / `万/亿`) & sub-cent USD precision**: added `toysForKiro.tokenUnit` (`compact` vs Chinese `万/亿`) and preserved 3–4 decimal places for sub-cent USD amounts (`$0.004`) across the status bar and dashboard.
- **Built-in categorized Settings page**: added a dedicated **Settings** tab right inside the Kiro Usage dashboard (`General`, `Status & Chat`, `Storage & Data` sub-tabs, real-time cross-group search, pill toggle switches, index maintenance actions, and an About card) synced two-way with VS Code settings.
- **Experimental chat input bar overlay (enabled by default)**: `toysForKiro.experimental.chatOverlay` (`true` by default) connects via local `127.0.0.1` CDP (`~/.kiro/argv.json`) to inject a live `tok/s` pill next to Kiro's chat model selector and replace Kiro's native context ring tooltip with our rich Context breakdown popover; turning it off immediately removes all injected DOM nodes and cleans up `argv.json`.
- **Top tool calls & request diagnostics**: added a **Top tool calls** breakdown (calls, context tokens, wall duration, failures) on Overview and Session cards, plus compaction badges and one-click desensitized diagnostic copy on the Requests table.

### 简体中文

- **自研上下文结构拆解与压缩水位线追踪**：只读解析当前活跃会话的对话消息、工具读写、Steering 规则、附加文件与工作区、MCP 工具、技能、记忆及系统开销（同时兼容 Kiro 原生 `contextBreakdown` 与窗口大小），自动识别 `summarization` 上下文压缩水位线并标注「已压缩 N 次」，在状态栏悬停卡片（内嵌矢量分段条 SVG）与会话详情页（双向悬停联动高亮）同步展示。
- **双状态栏实时速率与近 14 次吞吐曲线**：状态栏默认升级为双项布局（`split`，可通过 `toysForKiro.statusBar.layout` 切回 `compact` 合并项），左侧独立悬停查看上下文结构，右侧显示实时/最近 `tok/s` 与用量；悬停卡片与会话详情页新增平均速率、去毛刺峰值速率、最近速率、首包延迟 P95 及「最近吞吐趋势」平滑曲线，概览页同步补充各模型平均速率与首包延迟。
- **子智能体层级关联与自动审批统计**：基于 `parentSessionId` 与 `sub_agent_start` 将子智能体会话挂载至父会话下，展示各子智能体上下文进度与主从合并总计，消除父会话 `delegated` 与本地子会话重复计费问题，并统计 Kiro「Approve for me」自动审批触发次数。
- **扩展快捷时间范围**：新增「昨天」（`yesterday`）、「本周」（`week`）、「本月」（`month`）三个时间维度，并支持记忆面板上次选择的时间范围。
- **中文万亿计数单位与小额美元精度优化**：新增 `toysForKiro.tokenUnit`（支持 `K/M/B` 与 `万/亿` 切换），并为不足 1 美分的非零折算金额自动保留 3–4 位小数（如 `$0.004`）。
- **面板内置分层设置页**：在用量面板顶栏新增独立「设置」视图（含「常规与显示」「状态栏与聊天框」「存储与维护」三大分组、实时跨组搜索、胶囊开关、数据导出与索引维护操作及底部「关于」卡片），与客户端底层配置实时双向同步。
- **实验性聊天输入框内嵌指标（默认开启）**：新增默认开启的 `toysForKiro.experimental.chatOverlay` 开关；通过本机 `127.0.0.1` 调试通道（自动维护 `~/.kiro/argv.json`）在 Kiro 聊天框模型选择器旁注入实时 `tok/s` 胶囊，并将原生圆环悬停气泡替换为自研彩色上下文结构浮窗；关闭开关即刻卸载全部注入节点并还原启动配置。
- **高频工具排行与请求一键复制诊断**：概览页与会话详情新增「高频工具调用」统计（调用次数、上下文估算、累计耗时、失败数），请求表新增压缩轮次标签与脱敏诊断摘要一键复制按钮。

## 0.5.1

### English

- **Fixed Marketplace card description**: cleared `Microsoft.VisualStudio.Code.LocalizedLanguages` in `extension.vsixmanifest` (reserved for IDE Language Packs) so Kiro's Extensions Marketplace search list displays the extension summary instead of `Zh-cn`.

### 简体中文

- **修复扩展市场搜索列表简介显示**：清空 `extension.vsixmanifest` 中仅供 IDE 语言包使用的 `Microsoft.VisualStudio.Code.LocalizedLanguages` 属性，修复未安装时扩展搜索卡片简介被覆盖显示为 `Zh-cn` 的问题。

## 0.5.0

### English

- **Rebranded to Kiro Usage with a Kiro-inspired icon**: redesigned the extension icon, editor tab icon, and dashboard header mark with a stylized Kiro ghost, quota gauge arc, and usage bars; refined Marketplace search keywords and summary. Extension ID (`moluogh.toys-for-kiro`) and settings prefix (`toysForKiro.*`) remain unchanged for seamless upgrades.
- **Streamlined settings & quick actions**: added Settings, Export, and Refresh buttons to the dashboard top bar and editor tab title bar (`...` menu includes Rebuild Index and Clear Local Data), added quick-action links (**Dashboard · Export · Settings**) to the status bar hover card, and added the `Kiro Usage: Open Settings` command.
- **Usage data export**: export request history, session summaries, or daily credits to CSV (with UTF-8 BOM for Excel), or export a full JSON usage report with quota forecasts via the dashboard button, status bar hover link, or `Kiro Usage: Export Usage Data`.
- **Customizable status bar modes**: new `toysForKiro.statusBar.mode` setting switches between current-session credits (`session`, default), today's credits (`today`), and billing-cycle quota percentage (`cycle`), each clicking through to its matching view, plus today's summary in the hover tooltip.
- **macOS & Linux path support**: resolves Kiro directories on macOS (`~/Library/Application Support/Kiro`) and Linux (`$XDG_CONFIG_HOME/Kiro` or `~/.config/Kiro`), handles `file://` workspace URIs, and preserves case-sensitive path matching on Linux.
- **Multilingual docs & changelog**: `README.md` now defaults to English (with a Chinese overview note and link to `README.zh-CN.md`), and `CHANGELOG.md` is now bilingual in English and Simplified Chinese.

### 简体中文

- **更名为 Kiro Usage 并融入 Kiro 图标元素重绘标识**：全新设计扩展图标、标签页图标与面板顶栏标识（融合风格化 Kiro 幽灵形象、额度仪表弧线与用量柱状图），优化扩展市场搜索词与简介展示；扩展 ID（`moluogh.toys-for-kiro`）与设置项前缀（`toysForKiro.*`）保持不变，已安装用户可直接平滑升级。
- **优化设置与快捷入口**：面板右上角与编辑器标签栏（`editor/title`）新增设置、导出、刷新按钮（`...` 菜单含重建索引与清除本地数据），状态栏悬停卡片新增快捷操作栏（**用量面板 · 导出数据 · 设置**），并新增命令 `Kiro Usage: 打开设置`。
- **支持导出用量数据**：可通过面板右上角导出按钮、状态栏悬停链接或命令 `Kiro Usage: 导出用量数据`，将请求明细、会话汇总、每日用量导出为 CSV（带 UTF-8 BOM，Excel 可直接打开），或导出包含完整统计与额度预测的 JSON 报告。
- **状态栏显示模式可定制**：新增设置 `toysForKiro.statusBar.mode`，支持切换显示「当前会话 credits」（默认）、「今日累计 credits」或「本计费周期额度占比」，点击后分别打开对应视图，悬停提示新增今日汇总。
- **补齐 macOS 与 Linux 路径兼容**：支持解析 macOS（`~/Library/Application Support/Kiro`）和 Linux（`$XDG_CONFIG_HOME/Kiro` 或 `~/.config/Kiro`）的本地目录，兼容 `file://` 工作区 URI，并在 Linux 下保留路径大小写敏感匹配。
- **双语文档与更新日志**：默认 `README.md` 改为英文（顶部附中文说明及 `README.zh-CN.md` 完整中文文档链接），`CHANGELOG.md` 改为中英双语。

## 0.4.0

### English

- **High context usage alerts in the status bar**: highlights with a warning background at ≥ 75% context usage and an error background at ≥ 90%.
- **Daily pace & forecast on the Quota tab**: shows average daily credits for the current billing cycle and projects end-of-cycle usage or estimated days until exhaustion at the current pace.
- **Session search & workspace filter**: added a search box (filters by title, workspace, or model) and a "Current workspace only" toggle on the Sessions tab.
- **Streamlined README**: removed maintainer-only build and release instructions from the extension details page.

### 简体中文

- **状态栏高上下文占用提醒**：当前会话上下文占用达到 75% 时显示警告背景，达到 90% 时显示错误背景。
- **额度页新增「日均消耗」卡片**：展示本计费周期的日均 credits，并按当前速度估算周期末预计用量或预计用完天数。
- **会话页搜索与筛选**：新增搜索框（可按标题、工作区、模型过滤）和「仅当前工作区」开关。
- **精简扩展详情页 README**：移除面向开发者的构建与发版说明。

## 0.3.0

### English

- **English UI**: added `toysForKiro.language` (`auto` by default to follow Kiro's display language, `zh-CN`, or `en`); changing it updates the dashboard and status bar immediately.
- **Localized commands and settings**: command titles and configuration descriptions now support both English and Chinese based on Kiro's display language.
- **Bilingual READMEs**: added an English README alongside the Chinese README with a language switcher at the top.
- **Automatic legacy session refresh**: rescans local sessions once on upgrade (a few seconds) to update legacy session display titles.

### 简体中文

- **新增英文界面**：新增设置 `toysForKiro.language`（`auto` 默认跟随 Kiro 显示语言、`zh-CN`、`en`），修改后面板和状态栏立即切换。
- **命令与设置项本地化**：命令和设置项的名称同步提供中英文版本，跟随 Kiro 的显示语言。
- **新增英文 README**：提供中英文 README 并在顶部支持互相切换。
- **自动刷新旧版会话标题**：升级后自动重新解析一次本地会话（几秒钟），以更新旧版会话的显示名称。

## 0.2.3

### English

- **UTC billing-cycle dates**: billing-cycle dates now display in UTC to match Kiro (e.g. `11/1 – now (resets 12/1)` instead of shifting a day earlier in time zones west of UTC). The underlying query range is unchanged.
- **Explicit reset time & UTC daily buckets**: the Quota tab shows both `00:00 UTC` and the corresponding local reset time, and daily credits are grouped by UTC calendar day to match the billing cycle.
- **Bonus credit expiry year**: displays the year when a bonus credit's expiry date falls outside the current year.

### 简体中文

- **计费周期日期改按 UTC 显示**：与 Kiro 保持一致，周期从每月 1 号开始显示为「11/1 – 现在（12/1 重置）」，修复了 UTC 以西时区换算为本地时间后显示成前一天的问题；统计范围本身不变。
- **明确重置时刻与每日分组**：额度页写明重置时刻（UTC 0 点）和对应的本地时间；每日 credits 按 UTC 日期分组，对应周期的每一天。
- **跨年奖励额度到期日**：奖励额度的到期日期不在当年时显示年份。

## 0.2.2

### English

- **Published on Open VSX**: can now be searched and installed directly from Kiro's Extensions view.
- **Rewritten README**: added demo screenshots, an English summary, and installation instructions from the Extensions view or GitHub Releases.
- **Automated releases**: GitHub Actions now runs tests, packages the VSIX, creates the GitHub Release, and publishes to Open VSX on tag push.
- No functional changes to the extension itself.

### 简体中文

- **首次发布到 Open VSX**：可以直接在 Kiro 的扩展面板里搜索安装。
- **重写 README**：加入演示数据截图、英文简介，安装步骤改为从扩展面板或 Releases 安装。
- **自动化发版**：改由 GitHub Actions 自动完成测试、打包、创建 Release 与发布到 Open VSX。
- 扩展本身的功能没有变化。

## 0.2.1

### English

- **Fixed usage heatmap layout**: ranges like Billing cycle and Last 30 days previously drew only a few columns with wide gaps. The heatmap now always uses 7 rows and up to 53 columns, automatically picking a cell size from 5 minutes to 1 day to fill the full width.
- **Heatmap legend & tooltips**: shows the cell duration and color legend below the heatmap, and shows each cell's start/end time on hover.
- **Full-day "Today" view**: "Today" spans the full calendar day and leaves future hours blank.

### 简体中文

- **修复用量热力图布局**：修复计费周期、最近 30 天等范围只画出几列、格子之间留出大片空白的问题。现在热力图固定 7 行、最多 53 列，按时间范围自动选择每格大小（5 分钟到 1 天），始终铺满宽度。
- **热力图图例与悬停提示**：下方显示每格代表的时间跨度和颜色图例；悬停显示每格的起止时间。
- **「今天」按整天展示**：还没到的时间留空。

## 0.2.0

### English

- **Initial public release**.
- **Status bar**: live context usage and credits for the active session, with session statistics on hover.
- **Usage dashboard**: Overview (requests, estimated tokens, credits, heatmap, model health, usage distribution), Requests, Sessions, and Quota tabs.
- **Legacy session import**: imports pre-1.0 Kiro sessions.
- **Privacy & storage controls**: `disk` (default) or `memory` (writes nothing to disk) storage modes, configurable retention days for latency/error logs, and the Clear Local Data command.

### 简体中文

- **首个公开版本**。
- **状态栏**：显示当前会话的上下文占用和 credits，悬停显示会话统计。
- **用量面板**：概览（请求、估算 token、credits、热力图、模型健康、用量分布）、请求记录、会话、额度。
- **旧版兼容**：导入 Kiro 1.0 之前的旧格式会话。
- **隐私与存储控制**：存储模式支持 `disk`（默认）或 `memory`（不写入磁盘）；支持设置延迟和错误记录保留天数，以及清除本地数据命令。
