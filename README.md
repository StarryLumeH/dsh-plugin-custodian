<div align="center">

<img src="icon.svg" width="88" height="88" alt="DeepSeek Harness 插件管理器" />

<h1>DeepSeek Harness 插件管理器</h1>

<p>插件越装越多之后，你需要的那一层。</p>

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.12-229922)](package.json)
[![DSH](https://img.shields.io/badge/DSH-0.3.x%20%7C%200.4.x-4f46e5)](https://github.com/deepseek-ai/deepseek-harness)
![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)

</div>

<p align="center">
  <img src="https://raw.githubusercontent.com/StarryLumeH/dsh-plugin-custodian/main/docs/images/01-console.png" alt="插件管理器" width="900" />
  <br/>
  <sub>界面示意 · 实际界面以安装版本为准</sub>
</p>

DSH 自带的插件页负责装、删、更新。装到二三十个之后，你会开始想要更完整的整理、巡检、迁移和恢复能力。

插件管理器在左侧栏提供入口（与「插件」「自动化任务」并列），打开后直接在主区域管理你已经安装的插件，继续使用 DSH 官方的安装与卸载能力。

## 主要功能

- **插件管理**：卡片 / 列表两种插件显示样式，可按分组展示。
- **分组整理**：新建、重命名、排序、删除分组，拖拽调整顺序；分组可显示为列表，也可以显示为文件夹。
- **展开与收起**：一键展开或收起全部分组，并记住你的选择。
- **备注与搜索**：为插件写备注，快速找到需要处理的插件。
- **批量操作**：批量启用、停用、重载和卸载。
- **组件开关**：查看插件包含的组件，并单独启用或停用。
- **完整性检查**：检查已安装插件的文件完整性，发现缺失或异常时可一键修复。
- **自定义更新源**：为单个插件指定自己的更新源；也可以忽略某些插件的更新检查。
- **更新管理**：检查已安装插件的可用更新，分组显示常规更新和强烈推荐更新，支持逐个或全部更新。
- **不兼容提示**：当插件与当前 DeepSeek Harness 版本不匹配时，插件列表会用红色 `⚠` 标出，并提供「升级」「卸载」操作；升级后会恢复启用状态。
- **自身更新**：打开管理器时自动检查插件管理器自身的新版本，发现新版本会在任意页面弹出提示；也可以手动检查、跳过版本或稍后提醒。
- **强制更新**：版本号带 `-force.N` 的发布包属于强制更新。检测到后会显示不可关闭的更新弹窗，帮助你先退出 DSH、更新并重新打开。
- **紧急使用**：强制更新期间可以申请一次 30 分钟的临时使用时间。确认前需要等待 15 秒；紧急时间到期或状态异常后会回到强制更新弹窗，只有更新到新版本后才能继续使用。
- **备份与恢复**：将插件分组、备注和安装情况导出为备份包，也可在新环境中导入恢复；导入前会先核验。
- **一键重置**：按需卸载并重新安装所选插件；重置前会提示被忽略自定义源、无法自动恢复的插件，恢复过程可取消、可继续，也可放弃并清理重置备份。
- **日志导出**：遇到问题时可以导出运行日志用于排查。

## 安装

先完全退出 DeepSeek Harness，再在 PowerShell 中执行：

```powershell
dsh plugin --profile desktop add "https://github.com/StarryLumeH/dsh-plugin-custodian/releases/download/v0.2.3/dsh-plugin-custodian-0.2.3.tgz"
```

安装完成后重新打开 DeepSeek Harness，在左侧栏点击「插件管理器」即可使用。

## 更新

在插件管理器的「关于」页面可以手动检查插件管理器自身的新版本。使用「更新插件」页可以检查并更新已安装的插件。

- 发现新版本后，可以复制弹窗中的安装命令，退出 DSH 后在终端执行。
- 如果发布的是强制更新，更新弹窗会持续显示且无法关闭，请按照提示完成更新。
- 强制更新包版本号带 `-force.N` 后缀，例如 `0.2.0-force.1`。

## 环境要求

- DeepSeek Harness 0.3.x 或 0.4.x
- Node.js 22.12 或更高版本
- 支持桌面端 / Web 界面

## 使用提示

- 插件管理器只管理已经安装的插件，不会接管 DSH 的安装流程。
- 在卸载或更新插件前，建议先关闭正在使用相关插件的会话。
- 批量操作和更新可能需要一些时间，请等待页面提示完成。
- 导入备份前请确认来源可信，并在核验页面查看即将恢复的内容。

## 许可

**MITNC-1.0（MIT + NO CLAUDE）**：对所有人保持 MIT 式宽松授权（可自由使用、修改、分发，包括商用），但明确排除 Anthropic, PBC 及其关联方（定义见 [LICENSE](LICENSE)）。

这是 source-available 许可证变体，因排除特定主体，不属于 OSI 批准的开源许可证。许可证原文见 [the-shop/mitnc](https://github.com/the-shop/mitnc/blob/main/LICENSE)。

界面图标来自 [Lucide](https://lucide.dev)（ISC License）。
