# Kiro Usage

[![Release](https://img.shields.io/github/v/release/MOLUOGH/toys-for-kiro?label=release)](https://github.com/MOLUOGH/toys-for-kiro/releases/latest)
[![Open VSX](https://img.shields.io/open-vsx/v/moluogh/toys-for-kiro?label=Open%20VSX)](https://open-vsx.org/extension/moluogh/toys-for-kiro)
[![License: MIT](https://img.shields.io/github/license/MOLUOGH/toys-for-kiro)](https://github.com/MOLUOGH/toys-for-kiro/blob/main/LICENSE)
![Platform: Windows | macOS | Linux](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0078d4)

[English](https://github.com/MOLUOGH/toys-for-kiro/blob/main/README.md) | **简体中文**

Kiro IDE 的非官方本地用量与额度面板（原 Toys for Kiro）：看清每个会话花了多少 credits、上下文占了多少、本周期额度还剩多少、每次请求有多快。只读取本机的 Kiro 会话记录和日志，不修改 Kiro，不联网，不上传任何数据。

> 非官方项目，与 AWS 无关联，也未获得其认可。Kiro 是 Amazon.com, Inc. 或其关联公司的商标。
> 依赖的本地文件格式没有官方文档，Kiro 更新后可能需要适配。

<p align="center">
  <img src="https://raw.githubusercontent.com/MOLUOGH/toys-for-kiro/main/docs/images/overview.png" alt="用量概览" width="860">
</p>

<sub>截图使用编造的演示数据。</sub>

## 功能

- **双状态栏矢量浮窗**：默认采用双状态栏项布局（`split`，也可切回 `compact` 单项）：左侧独立显示当前会话上下文占用（≥ 75% 黄色警告、≥ 90% 红色提醒，悬停展示彩色分段进度条 SVG、各组成项占比、压缩次数与子智能体列表），右侧显示实时/最近速率 `tok/s` 与可切换用量指标（当前会话 credits、今日累计 credits 或本周期额度占比，悬停展示会话统计与近 14 次请求吞吐平滑曲线），并附带 **用量面板 | 导出数据 | 设置** 快捷入口。
- **概览**：请求数、估算 token、credits 和折算美元费用；覆盖 9 种时间范围（本周期、今天、昨天、24 小时、本周、7 天、本月、30 天、全部）的用量热力图；模型健康与速率时间线；按模型的用量分布与高频工具调用排行。
- **请求**：逐条请求记录，可按模型、会话、状态筛选，显示上下文占用、首包延迟、耗时、速率、错误类型、重试、回退、压缩轮次标记，并支持一键复制脱敏诊断摘要。
- **会话**：会话列表搜索与当前工作区过滤（兼容本机、WSL、Remote SSH 与开发容器），标注环境来源标签（`WSL`、`SSH`、`容器`、`云端`），点击展开双栏遥测详情（交互式上下文结构分段条、最近吞吐趋势曲线、首包延迟 P95、自动审批次数、防重复计费的子智能体树与主从合并总计、会话高频工具统计）。
- **额度与超支预警**：套餐、本周期已用和上限、可选的单日预算线与单会话超支变色提醒（达 80% / 100% 时状态栏与聊天框胶囊平滑变色，无弹窗打扰）、日均消耗与周期末用量预测、奖励额度、重置时间、本机每日 credits。
- **数据导出与本地格式**：支持将请求明细、会话汇总、每日用量导出为 CSV（UTF-8 BOM，Excel 可直接打开）或导出完整 JSON 报告；支持切换 `K/M/B` 与中文 `万/亿` 单位。
- **内置分层设置与聊天框内嵌联动**：面板内置分类「设置」页；自动跟随当前激活的聊天标签页，默认通过本机调试端口在 Kiro 聊天输入框旁注入实时速率胶囊与上下文结构浮窗，点击胶囊即可直达对应会话详情。
- **隐私开关**：可以只在内存里统计，不写磁盘。
- **中英文界面**：默认跟随 Kiro 的显示语言，也可以在设置里指定。
- 支持导入 Kiro 1.0 之前的旧格式会话。

<table>
  <tr>
    <td><img src="https://raw.githubusercontent.com/MOLUOGH/toys-for-kiro/main/docs/images/sessions.png" alt="会话统计"></td>
    <td><img src="https://raw.githubusercontent.com/MOLUOGH/toys-for-kiro/main/docs/images/requests.png" alt="请求记录"></td>
  </tr>
  <tr>
    <td align="center">会话统计</td>
    <td align="center">请求记录</td>
  </tr>
</table>

## 安装

需要 Kiro IDE（Windows / macOS / Linux）。

**从扩展面板安装（推荐）**：在 Kiro 的扩展视图里搜索 `Kiro Usage`，点击安装。

**手动安装**：
1. 从 [Releases](https://github.com/MOLUOGH/toys-for-kiro/releases/latest) 下载 `toys-for-kiro-<版本>.vsix`。
2. 在 Kiro 里打开命令面板（`Ctrl+Shift+P` / `Cmd+Shift+P`），执行 `Extensions: Install from VSIX...`，选择下载的文件。
   也可以在终端里执行：
   ```powershell
   # Windows
   & "<Kiro 安装目录>\bin\kiro.cmd" --install-extension toys-for-kiro-<版本>.vsix
   # macOS / Linux
   kiro --install-extension toys-for-kiro-<版本>.vsix
   ```

安装后执行 `Developer: Reload Window`。状态栏右侧出现饼图图标即安装成功，点击它打开用量面板。

卸载：在扩展视图里卸载 Kiro Usage。本扩展的索引保存在 Kiro 用户数据目录下的 `User/globalStorage/moluogh.toys-for-kiro`（Windows 为 `%APPDATA%\Kiro`，macOS 为 `~/Library/Application Support/Kiro`，Linux 为 `~/.config/Kiro`），卸载后可以手动删除。

## 数字有多准

| 指标 | 来源 | 准确度 |
|---|---|---|
| Credits | 会话记录里的 `creditSplit`（Kiro 服务端返回的计量） | 基本精确。与 Kiro 额度接口的已用量核对，相差约 1.6%。差额来自额度刷新与本地写入的时间差，以及不在本机会话记录里的用量 |
| 上下文占用 % | 服务端返回的 `context_usage_percentage` | 精确 |
| 输入 token | 上下文占用 % × 上下文窗口 | 窗口大小本地拿不到，默认按 1,000,000 计算（Kiro 在不知道模型窗口时也用这个值）。窗口不对时，所有输入 token 按比例偏差。可在设置里按模型修改 |
| 输出 token | 可见文本（回复 + 工具调用参数）按字符估算 | 偏低。Kiro 只保存思考摘要，完整思考 token 看不到 |
| 首包延迟、耗时、错误 | Kiro 日志 `q.converse.model_call_attempt` | 精确。Kiro 只保留最近约 10 次启动的日志，本扩展会把它们存进自己的索引 |
| 美元 | credits × 单价 | 默认用额度接口返回的超额单价（$0.04），不是你套餐的实际单价 |
| 缓存命中率 | — | Kiro 后端不返回，无法统计 |

## 隐私和数据保存

- 只读取本机文件，不联网，不调用任何接口，不读取登录令牌。
- 索引里只保存数字和会话标题，不保存对话内容和账号 ID。

Credits、上下文占用和 token 都从 Kiro 自己的会话文件计算，Kiro 会一直保留这些文件。只有首包延迟、耗时和错误来自 Kiro 的日志，而 Kiro 只保留最近约 10 次启动的日志。

| 模式 | 写入磁盘 | Credits / token | 延迟和错误的历史 |
|---|---|---|---|
| `disk`（默认） | 本扩展的索引文件，约几百 KB | 完整 | 从安装本扩展起一直保留（可用 `retentionDays` 限制） |
| `memory` | 不写入 | 完整 | 只有 Kiro 现存的日志 |

- `memory` 模式每次打开窗口都会在后台重新扫描一遍，通常几秒。从 `disk` 切到 `memory` 时，扩展会询问是否删除已保存的索引。
- 命令 `Kiro Usage: 清除本地数据` 删除索引文件。`disk` 模式下会立刻从 Kiro 现有文件重新生成，Kiro 已删除的日志里的记录会永久丢失。如果另一个 Kiro 窗口正在使用这个文件，Windows 不允许删除，扩展会改为清空文件内容。

<details>
<summary>读取的文件</summary>

其中 `<Kiro 用户目录>` 在 Windows 为 `%APPDATA%\Kiro`，macOS 为 `~/Library/Application Support/Kiro`，Linux 为 `$XDG_CONFIG_HOME/Kiro`（默认 `~/.config/Kiro`）。

| 位置 | 内容 |
|---|---|
| `~/.kiro/sessions/*/sess_*/session.json`、`messages.jsonl` | 会话元数据；每次请求的 credits 和上下文占用、每轮的请求 ID |
| `<Kiro 用户目录>/logs/*/window*/exthost/kiro.kiroAgent/Kiro Logs.log` | 每次模型调用的耗时和结果（只读取这一类日志行） |
| 同目录 `q-client.log` | 额度接口的返回值（不保存账号 ID） |
| `<Kiro 用户目录>/User/globalStorage/state.vscdb` | Kiro 缓存的额度信息（只读打开） |
| `<Kiro 用户目录>/User/globalStorage/kiro.kiroagent/` | 1.0 之前的旧格式会话 |

</details>

## 设置

点击面板右上角的齿轮按钮、编辑器标签栏右侧的齿轮按钮、状态栏悬停卡片里的 **设置**，或在命令面板中执行 `Kiro Usage: 打开设置`，即可直接打开本扩展的全部设置：

| 设置 | 默认值 | 说明 |
|---|---|---|
| `toysForKiro.language` | auto | 界面语言：`auto` 跟随 Kiro，`zh-CN` 中文，`en` 英文 |
| `toysForKiro.contextWindowTokens` | 1000000 | 上下文窗口大小，用于把占用百分比换算成 token |
| `toysForKiro.modelContextWindows` | `{}` | 按模型覆盖窗口大小 |
| `toysForKiro.creditPriceUsd` | 0 | 每 credit 的美元价格，0 表示用超额单价 |
| `toysForKiro.budget.dailyCredits` | 0 | 单日 credits 提醒阈值（达 80% 琥珀色、100% 红色，0 表示关闭） |
| `toysForKiro.budget.sessionCredits` | 0 | 单会话 credits 提醒阈值（含子智能体消耗，0 表示关闭） |
| `toysForKiro.tokenUnit` | compact | Token 进位单位：`compact`（`K/M/B`）或 `zh`（`万/亿`） |
| `toysForKiro.importLegacySessions` | true | 导入并显示 1.0 之前的旧格式会话 |
| `toysForKiro.storage.mode` | disk | `disk` 保存索引；`memory` 只在内存里统计，不写入磁盘 |
| `toysForKiro.storage.retentionDays` | 0 | 延迟和错误记录保留天数，0 表示永久 |
| `toysForKiro.statusBar.enabled` | true | 显示状态栏项 |
| `toysForKiro.statusBar.layout` | split | 状态栏布局：`split` 双项独立悬停，`compact` 单项合并 |
| `toysForKiro.statusBar.mode` | session | 状态栏显示模式：`session` 当前会话 credits，`today` 今日累计 credits，`cycle` 本周期额度占比 |
| `toysForKiro.experimental.chatOverlay` | true | 实验性（默认开启）：通过本机调试端口在 Kiro 聊天输入框旁注入实时速率胶囊与上下文结构浮窗 |
| `toysForKiro.refreshIntervalSeconds` | 5 | 扫描间隔（秒） |
| `toysForKiro.defaultRange` | cycle | 面板默认时间范围（`cycle`、`today`、`yesterday`、`24h`、`week`、`7d`、`month`、`30d`、`all`） |

命令和设置项的名称跟随 Kiro 的显示语言；`toysForKiro.language` 控制面板、状态栏和弹窗。

## 限制

- 主要在 Windows（含 WSL）上实测；macOS 和 Linux 按 Kiro 标准用户目录解析。
- 在编辑器标签页中打开聊天会话时，状态栏与聊天框浮窗会精准跟随当前激活的聊天标签；仅使用侧边栏时则回退为当前工作区最近有活动的会话。
- 旧版会话没有 credits；每次执行只按最终上下文估算一次输入 token，数值偏低。
- 正在进行的那一轮，请求 ID 要等这一轮结束才写入。在此之前，延迟数据按时间顺序和日志配对。

## 许可证

[MIT](https://github.com/MOLUOGH/toys-for-kiro/blob/main/LICENSE)
