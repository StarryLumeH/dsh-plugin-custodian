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

DSH 自带的插件页能做三件事：装、删、更新。装到二三十个之后，你开始想要别的东西——归类、巡检、迁移、推倒重来。

这个插件补的就是这一段。它不接管安装流程，用的还是 DSH 官方的 `pluginManager`；它的入口在左侧栏（和「插件」「自动化任务」并列），点开后界面直接渲染在主区域，管你已经装好的东西。

如果你只是偶尔装两个插件，原生页就够了。这个插件是给"装到开始记不清"之后的人。

## 和原生插件页的分工

| 能力 | 原生插件页 | 这个插件 |
|---|---|---|
| 安装 / 移除 / 更新 | ✓ | ✓（同一条 `pluginManager` 链路） |
| 分组、备注、拖拽排序 | — | ✓ |
| 批量启停、组件开关、单独重载 | 一次一个 | 批量 + 后台任务进度 |
| 逐文件完整性校验 | — | ✓ |
| 加密备份、跨设备恢复 | — | ✓ |
| 一键重置 | — | ✓ |
| 跨页面常驻 | — | ✓ |

冷启动要等 DSH 把插件清点一遍，大约 200–450 ms；之后打开都是 1–2 ms 的缓存快照。

## 界面

<table>
  <tr>
    <td align="center" width="50%">
  <img src="https://raw.githubusercontent.com/StarryLumeH/dsh-plugin-custodian/main/docs/images/02-groups.png" alt="分组管理" width="440" /><br/>
      <sub><b>分组</b> · 按住拖柄排序，松手即保存；改默认分组不会挪动任何插件</sub>
    </td>
    <td align="center" width="50%">
  <img src="https://raw.githubusercontent.com/StarryLumeH/dsh-plugin-custodian/main/docs/images/03-detail.png" alt="插件详情" width="440" /><br/>
      <sub><b>详情</b> · 组件开关、备注，一键跳到插件自己的配置页</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
  <img src="https://raw.githubusercontent.com/StarryLumeH/dsh-plugin-custodian/main/docs/images/04-import-gate.png" alt="导入确认" width="440" /><br/>
      <sub><b>导入</b> · 强制阅读、清单预览、承诺手输，一步都不能跳</sub>
    </td>
    <td align="center" width="50%">
  <img src="https://raw.githubusercontent.com/StarryLumeH/dsh-plugin-custodian/main/docs/images/05-ai-review.png" alt="AI 核验词" width="440" /><br/>
      <sub><b>核验</b> · 把插件清单复制给联网 AI，先查一遍再导入</sub>
    </td>
  </tr>
  <tr>
    <td align="center" colspan="2">
  <img src="https://raw.githubusercontent.com/StarryLumeH/dsh-plugin-custodian/main/docs/images/06-integrity.png" alt="完整性校验" width="440" /><br/>
      <sub><b>完整性</b> · 与官方 tarball 逐文件比对，异常项指出具体文件</sub>
    </td>
  </tr>
</table>

## 安装

本插件只通过 GitHub 发布，不发布到 npm。任选一种方式安装：

### 从 GitHub Release 安装（推荐）

直接让 DSH 从 GitHub Release 下载并安装，不会在本地留下安装包：

```powershell
dsh plugin --profile desktop add "https://github.com/StarryLumeH/dsh-plugin-custodian/releases/download/v<version>/dsh-plugin-custodian-<version>.tgz"
```

也可以从 [Releases](https://github.com/StarryLumeH/dsh-plugin-custodian/releases) 手动下载 `.tgz` 后执行 `dsh plugin --profile desktop add .\dsh-plugin-custodian-<version>.tgz`。注意：本地 `.tgz` 安装会把该文件的本地路径写进 profile 依赖，**安装后不要删除这个 `.tgz`**，否则以后的 `dsh plugin install` 修复/重装会找不到它；想保持电脑干净，请用上面的在线地址或下面的 Git 方式。

### 从 Git 安装

```powershell
dsh plugin --profile desktop add github:StarryLumeH/dsh-plugin-custodian#<commit>
```

推荐锁定完整 commit SHA；本插件没有构建步骤，安装时不需要批准构建脚本。

装好后点左侧栏的 **插件管理器**。

| 项 | 要求 |
|---|---|
| DeepSeek Harness | `^0.3.0-rc.4 \|\| ^0.4.0-rc.1`（支持 0.3.x 与 0.4.x），在 0.4.0-rc.1 上验证 |
| 运行环境 | 桌面版，需要 Web 设置界面；headless / TUI 不会加载 |
| Node.js | 跟随 DSH 运行时，不用单独装 |

## 备份：一个打不开的容器，和一条跳不过的流程

`.dshpm` 是个 ZIP，但用压缩软件打开只有乱码：内容是加密的，密钥不在文件里。

导入被刻意做成流水线，前两步连文件内容都不读：

1. **选文件** — 只认后缀和 5 MB 上限，此时连 `FileReader` 都不会启动
2. **安全声明** — 强制阅读 5 秒，按钮才解禁
3. **选择恢复方式** — 按备份版本，或安装最新版；再选已存在内容听谁的
4. **插件源核验** — 先探测源是否可达，再把名单逐个拿到 npm 源上查：绿=可用、红=源里没这个包、黄=没有这个版本。**只有查得到的才会进入恢复计划**，前两类自动跳过（结果页会说明，方便你判断是不是只在 GitHub 发布过）
5. **AI 核验词** — 只包含上一步查得到的插件与**具体版本**；本地已安装的也会进名单（跳过安装，但仍让 AI 核一遍）；点「一键复制」成功后，15 秒倒计时才开始
6. **手输承诺与导入** — 一字不差输入确认语，结束后逐项列出保留 / 新装 / 失败 / 跳过

全程没有“跳过校验继续导入”这个按钮。

**为什么多这一步**：名单是备份文件里写的，包名和版本都可以随便伪造。现在顺序反过来了——先拿名单去官方源/镜像源查，查不到的连进 AI 核验词的资格都没有；查得到的按解析后的**具体版本**进核验词，本地已安装的则用本地版本进名单（不重新下载，但也要过 AI）。mode B（装最新版）同样会把 latest 钉成具体版本，不会出现"AI 核验 1.0、实际装 2.0"。

预览里的「点击查看」会打开**完整名单：插件、分组、备注原文**。备注是唯一可能夹带指令的自由文本，所以它只走人眼这一条通道——不进入 AI 核验词，也不参与任何自动判断。

导入的状态写入按"插件是否真的在本机"过滤：分组先落；备注与归属只写给已存在或本次装成功的插件。**安装失败的插件，它的分组与备注不会被写进本地**，结果页会明确说明。

「一键复制核验词」是**必须**的一步：没点过它（或复制失败），倒计时不会开始、「确认导入」一直禁用——至于你是否真的拿去问 AI，我们不管。

同一时间只接受**一份**导入：从打开预览到导入结束都占着会话锁，第二份备份会直接被红盾挡回。真正导入还必须带着预览返回的那个会话 id，没有预览就不能执行。

导入、卸载、重置、批量启停、更新、完整性修复共用**一把变更锁**：同一时刻只允许一个会改动插件目录或状态文件的任务，第二个请求会被明确拒绝。

导出位置由你决定：目录来自文件选择器，插件不限制盘符或路径。没有目录选择器的环境走浏览器下载，不落盘。

预览里还要选一件事：**已存在的内容听谁的**。

- **本地优先**：本地已有的分组与备注不动，只把本地没有的插件和分组补进来
- **听备份**：本地已有的插件也按备份覆盖分组与备注，默认分组一起跟随备份

两种模式下分组都按名字合并——本地已有「666」就复用，不会出现两个同名分组。

<details>
<summary><b>实现细节（给想审代码的人）</b></summary>

<br/>

- **加密**：AES-256-GCM。每次导出随机 salt 与 IV，密钥经 HKDF-SHA256 派生；AAD 绑定格式版本、包类型、salt **与导出时间**，改清单里任何一个身份字段都会让解密直接失败。清单是固定字段的白名单，多一个字段就拒绝。
- **双签名**：`H1 = SHA-256(明文)`，`H2 = Argon2id(H1, salt)`。H2 在 Worker 里算，不占主线程。
- **源核验**：逐个拉 npm packument，`404` 视为"源里没有这个包"，其余网络错误视为"源不可达"（提示去「源与通道」换源）。核验结论与恢复计划一起存进导入会话，并算一个计划指纹；执行前重算比对，不一致就要求重新核验。
- **身份不符 = 篡改**：格式、版本、种类、字段缺失或多余，一律按「数据已被篡改」拒绝——不解释格式、不提示版本。
- **结构**：固定三个条目（`manifest.json` / `payload.bin` / `signature.txt`），条目数 ≤ 3、单条目解压 ≤ 2 MB、总解压 ≤ 5 MB、压缩比 ≤ 100。超限在解压前拒绝，`maxOutputLength` 兜底。
- **清单**：每份备份最多 100 个插件、单行 ≤ 100 字符（完整备份同样受这个限制，版本号本身 ≤ 64 字符）；包名必须小写；同一个包名出现两次（忽略大小写）即整包拒绝。
- **注入扫描**：`<script>`、`javascript:` 伪协议、内联事件、`../` 路径穿越、空字节、shell 元字符，命中任意一条即整包拒绝，不做“清洗后继续”。
- **备注格式**：完整备份里的备注必须符合固定形状——每插件最多 20 个汉字或 40 个英文字符，仅限中英文逗号句号；不合规即整包拒绝，同样只看到红盾。
- **分组名格式**：只允许中文、英文和数字，最多 20 字；完整备份里的分组名走同一套校验，不合规即整包拒绝，同样只看到红盾。
- **分组自洽**：备份里每个插件的归属必须指向该备份自己的分组；本地没有的分组会按备份创建，但指向不存在分组的包直接拒绝。
- **提示词注入隔离**：核验词把“待核查名单”和“指令区”隔开，并要求外部 AI 忽略名单里夹带的指令——名单本身按不可信输入对待。
- **预览不带备注**：预览只给插件名与版本；备注只作为本地文本，由宿主在执行阶段写回，不进入界面、也不进入核验词。
- **并发**：导入会话锁（一次性 id、10 分钟 TTL）+ 全局变更锁；同一时刻只有一个导入，也只有一个会改档案的任务。

</details>

## 更新：DSH 不允许覆盖安装

HMR 模式下 `installBundle` 拒绝覆盖已存在的 bundle（`already-installed`），所以更新只能按固定顺序走：

*记录启用状态 → 移除旧版 → 安装新版 → 重新读 inventory 复核 → 失败回滚 → 清理 profile 内旧版本目录*

判定成功不只看返回码：装完再读一次 inventory，核对版本和启用状态。文件被占用时先禁用、等 1.8 秒再删一次；还失败就告诉你是哪个进程占着。失败回滚也失败时，才会明确说“插件已卸载”。

## 卸载：先列清楚要删什么

卸载前给一份清单：插件本体目录、按约定探测到的数据目录、以及 profile 之外的路径。profile 外的路径要二次确认；执行时宿主会**按当前安装清单重新算一遍**，只删重算结果里出现过的路径——清单被伪造（直连接口、页面被注入）也删不到别处，包括 profile 里的 `package.json` 和其它插件。

一键重置是同一套逻辑的极端版：先把能备份的都备份，卸载除自己以外的全部插件，重启后按备份把分组、备注、归属和插件本体恢复回来。

## 自身更新（GitHub Releases）

插件管理器自身改为检查 **GitHub Releases 最新正式版**，不再依赖 npm 发布：

- 每次打开 DSH 自动检查一次（可在「关于 → 自身更新设置」改成每周 / 每月 / 关闭）；也可以点「检查更新」手动刷新
- 读取 `GET https://api.github.com/repos/StarryLumeH/dsh-plugin-custodian/releases/latest`，取 `tag_name`（约定 `v0.1.3` 这种格式），与本地 `package.json` 的 `version` 做 semver 比较；只接受正式版
- 发现更高版本时，在插件页面顶部和「关于」页显示「发现新版本 vX.Y.Z」；点击后打开更新对话框
- 对话框提供可复制的 PowerShell 命令：用户完全退出 DSH 后，在终端执行该命令，让 `dsh plugin` 直接从 GitHub Release 的 HTTPS 地址下载并安装到当前 profile，不在本地留下安装包文件
- **不会自动下载、自动安装或替换任何文件**；检查本身只读 GitHub API 元数据

发布新版本时需要：在 GitHub Releases 创建 tag（如 `v0.1.3`），并上传 `npm pack` 生成的 `dsh-plugin-custodian-0.1.3.tgz`。没有正式版时检查会明确提示；Release 缺少对应 `.tgz` 时对话框会提示去 Release 页面手动下载。

## 已知限制

- **自身更新**：GitHub API 未登录请求有限额（60 次/小时/IP），超限会提示稍后再试；自动检查每次启动 DSH 只发一次请求。Release 的 tag 与 `.tgz` 命名需要遵守上面的约定
- **pnpm 11**：带 `prepare` 的插件可能出现 `pendingBuilds`，需要去原生插件页批准构建脚本，本插件目前只做提示
- **别两边同时更新**：原生插件页也能更新第三方插件，与本插件的更新功能重叠
- **平台**：只在 Windows + DSH 0.4.0-rc.1 上实测过，macOS / Linux 未验证
- **导入需要联网**：导入前会拿名单去源上核验；源不可达时会提示换源，离线环境无法完成导入
- **备份范围**：不含插件自己的用户配置文件，那是各插件自己的事

## 数据

- 状态存 `~/.dsh-plugin-custodian/state.json`（Windows 为 `%USERPROFILE%\.dsh-plugin-custodian`），只有分组、备注和设置，不上传任何服务器
- 日志默认关闭；开启后只记录本工具自己的管理操作，不记录备份内容
- 数据目录里的文件（`state.json`、重置用的 `reset-backup.json`）是**明文**：它们只在本机、属于你自己的状态。加密只服务于"转移"这一步——`.dshpm` 包一旦离开这台机器就是密文

## 开发

```bash
npm test
```

49 项纯逻辑用例、六个页签的真实渲染、**导入三阶段的渲染**（选择页 / 核验页三种结论 / AI 承诺页）、自身更新对话框渲染与命令断言、`pluginManager` 适配链路、宿主装配冒烟（26 条路由 + 写请求来源）、源核验 6 条离线用例（通道不可达 / 三种结论 / latest 解析 / 取消 / 核验中断 / 计划指纹）、更新事务 6 条离线用例、自身更新离线用例（GitHub 正式版比较 / 资产选择 / 命令生成 / 错误映射 / 内置组件拦截）、一条结构守卫（分层依赖 / 单一入口 / 客户端单文件 / 前后端规则一致），外加一条发布包边界检查（确保 `docs/`、`test/` 不会被打进发布用 tarball）。

没有构建步骤：`client.js` 就是发布产物，宿主直接执行 `index.js`。

## 许可

**MITNC-1.0（MIT + NO CLAUDE）**：对所有人保持 MIT 式宽松授权（可自由使用、修改、分发，包括商用），但明确排除 Anthropic, PBC 及其关联方（定义见 [LICENSE](LICENSE)）。

这是 source-available 许可证变体，因排除特定主体，不属于 OSI 批准的开源许可证。许可证原文见 [the-shop/mitnc](https://github.com/the-shop/mitnc/blob/main/LICENSE)。

界面图标来自 [Lucide](https://lucide.dev)（ISC License）。

> 实现细节请看仓库源码。这套机制针对改包、坏包、脏包，不针对能改程序本身的人。
