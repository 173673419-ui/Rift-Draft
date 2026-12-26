# RiftDraft 设计与维护文档

> 当前版本：**`v0.19.0`**（原名 `akari-draft`，版本变更记录见 [CHANGELOG.md](./CHANGELOG.md)）
> 验证状态：**162 / 162 测试通过** · `npm run bench:replay`（含外服、国服混合、v0.18.0 三人跨层护栏回放与 v0.19.0 试用汇总）零违规。路线规划见 [ROADMAP.md](./ROADMAP.md)。

### 同轮推荐

`src/lib/draft-turn.mjs` 按 LCU 行动组和房间标记识别双人轮次。两路使用相同的基础阵容，移除同轮预选并预留双方分路。在列表截断前交叉枚举，不允许同一英雄占两路。组合纯阵容增益等于两名单人增益之和加一次样本平滑后的双人协同。低登场英雄逐人检查 T1 门槛，辅助项只参与层内排序。

若独立首选冲突，比较两种让位方案，选单人阵容增益之和较高的一组作为基准。联合首选与基准均计入实际协同。展示档位取纯阵容分差与双人协同分差的较小值，低于 3 Elo 分别推荐，3–8 Elo 提示搭配，高于 8 Elo 优先展示组合。避开负协同也计入协同提升。双人补伤害按两人加入后的队伍结构只计算一次。队友侧不使用本人的个人模型和英雄池，改用该队友自己的分路英雄池（`v0.12.0`）。本人锁定后优先跟随当前或下一组开黑队友，缺少开黑目标时展示剩余队员的单路建议。

---

## 1. 目标与安全原则

做一个**轻量、严格只读、免装 Node.js** 的英雄联盟**国服**选人辅助工具：

- 像 LeagueAkari 一样读取客户端选人状态与个人排位战绩；
- 用 DraftGap 的 Elo 阵容算法（英雄强度 + 队友协同 + 对位克制）计算推荐；
- 叠加个人真实熟练度/表现加权与温和 AP/AD 伤害平衡权重；
- 锁阵后置顶展示「本局备战」符文与出装建议。

运行时无需开启 LeagueAkari（开着也不冲突），也无需开启 DraftGap。

### 安全原则与隐私清单
- **默认只读 + 仅两项显式白名单 LCU 写操作**：默认状态下对 LCU、SGP、腾讯 101、OP.GG **仅发 `GET` 请求**。仅在用户主动触发时才会调用两个硬编码白名单写端点：
  - 勾选「自动接受对局」（默认关闭）后：`POST /lol-matchmaking/v1/ready-check/accept`；
  - 点击「一键配符文」按钮后：`/lol-perks/v1/pages`（优先复用/覆盖 `RiftDraft` / 旧版 `AkariDraft` 专用页，绝不修改官方预设页）与 `PUT /lol-perks/v1/currentpage`。
  - 仍不做自动秒选、秒 Ban、绕过匿名或改召唤师技能。仅对本地 `127.0.0.1` 的 LCU 自签名证书禁用 TLS 校验，所有外部 HTTPS 均保持标准 TLS 校验。
- **匿名保护**：仅当 LCU 下发了非空 `puuid` 且未标记 `nameVisibilityType === 'HIDDEN'` 时才查询队友近期战绩，不做任何绕过匿名保护的操作。
- **本地存储内容**（全部位于安装目录或项目目录下，已被 `.gitignore` 与打包脚本严格排除）：
  - `cache/draftgap-v5-packed.bin`：全球公开阵容统计二进制缓存
  - `cache/cn-stats-101-<段位>.json`：腾讯 101 国服分路统计与段位校准缓存（6h TTL，部分分路 10 分钟 TTL）
  - `cache/matches-<SGP节点>-<短哈希>.json`：个人精简排位战绩（**不含 `puuid`、昵称或 token**）
  - `cache/gtimg-meta-zh.json` / `cache/opgg-meta-zh.json`：公开静态中文目录
  - `logs/rift-draft.log`：运行错误日志（自动脱敏 `Bearer` / `Basic` / `remoting-auth-token` / UUID，2 MB 轮转）
  - 队友战绩**仅存内存**（TTL 15 分钟，上限 60 条），不落盘，`/api/state` 严格剥离 `_puuid`
- **外连域名清单**：
  - `127.0.0.1`（本地 LCU 客户端接口）
  - `*.lol.qq.com:21019`（国服腾讯 SGP 战绩节点）
  - `bucket.draftgap.com`（DraftGap `v5` 阵容数据集，24h 刷新一次；失败则静默沿用本地/随包种子）
  - `mlol.qt.qq.com` / `lol.qq.com` / `game.gtimg.cn`（腾讯官方 101 分路统计、出装符文、`guideschampion_position.js` 位置权重与国内静态图标 CDN，免代理）
  - `lol-api-champion.op.gg`（仅手动切换至 OP.GG 源或 101 失败回退时请求）
  - `ddragon.leagueoflegends.com`（仅作 `gtimg` 图标失败兜底）

---

## 2. 快速上手

### 普通用户
1. 双击运行 [RiftDraft 安装包](https://github.com/173673419-ui/Rift-Draft/releases/latest) 按向导安装（默认安装到用户可写的 `%LOCALAPPDATA%\RiftDraft`）。
2. 安装完成后双击桌面 **RiftDraft** 图标：
   - 因国服 WeGame 启动的客户端通常带管理员权限，启动时会**弹出一次 UAC 管理员确认框**（取消也可降级运行离线模拟，顶栏显示「权限受限」）。
   - 服务在后台静默运行（**无黑色控制台窗口**），右下角系统托盘显示定制图标：左键单击打开面板，右键可 `打开面板` / `打开日志目录` / `重启后台服务` / `退出 RiftDraft`。
3. **软件内更新**：内置绑定 `173673419-ui/Rift-Draft` Releases（启动 5 秒后及此后每 30 分钟后台静默检查；安装态默认开启自动静默更新并在选人/就绪中自动延后，亦可关闭改为右下角提示框手动更新，支持多条国内加速通道自动故障转移与 SHA-256 校验）。
4. **卸载**：Windows **设置 → 应用 → 安装的应用** 搜索 `RiftDraft` 卸载，或双击 `%LOCALAPPDATA%\RiftDraft\uninstall.exe`（可选择是否保留战绩缓存）。

> [!WARNING]
> **SmartScreen / 杀软误报提醒**：打包后的 `rift-draft-server.exe` 剥离了 Node.js 原签名以写入图标和 SEA 资源，且安装包与托盘宿主未购买代码签名证书。其他电脑首次运行时大概率会看到 **Windows SmartScreen「Windows 已保护你的电脑」**（点“更多信息 → 仍要运行”）或部分杀软误报，分发给朋友时请提前说明。

### 开发者
- **环境要求**：Node.js `>= 20`（打包 SEA 需 Node 24）、Python 3 + `Pillow`（重生成图标）、Windows `.NET Framework 4.x csc.exe`（编译托盘/安装器，系统自带）。
- **常用命令**：
  ```powershell
  npm install          # 仅安装构建期 devDependencies（运行时零依赖）
  npm run start:app    # 开发态直跑并打开 Edge/Chrome 小窗
  npm test             # 运行全部零网络单元测试
  npm run build:all    # 一键重生成图标 + 单文件 exe + GUI 安装包
  ```
- 开发态双击 [start.bat](./start.bat) 可自动提权启动（**注意**：必须保持纯 ASCII + CRLF + `goto :elevated`，避免 CP936/GBK 截断报错）。

---

## 3. 系统架构与代码清单

- **运行形态**：
  - 开发态：`node src/server.mjs --open`
  - 分发态：`RiftDraft.exe`（WinForms 无黑框托盘宿主）在后台以 `CreateNoWindow = true` 拉起 `runtime/rift-draft-node.exe`（官方 Node.js 运行时）+ `app/`（`server.cjs` + `public/` + `app-meta.json`，支持 ~270 KB 秒级增量热更新，整包安装自动兜底），面板通过 Edge/Chrome `--app` 小窗打开。
- **参考项目**（MIT 协议）：`LeagueAkari` (`17178c9`) 与 `DraftGap` (`87e8bbb`)。

| 路径 | 职责 |
| :--- | :--- |
| [package.json](./package.json) | `type: module`，运行时零依赖；**全项目版本号唯一来源** |
| [src/server.mjs](./src/server.mjs) | 本地 HTTP 服务（兼容 SEA 内嵌资源）、后台轮询、token 自动续期、API 路由与 `loopback` 校验 |
| [src/lib/lcu.mjs](./src/lib/lcu.mjs) | LCU 只读 `GET`、进程/`lockfile` 发现、选人归一化（含 `carry`/`sup`、`actionGroups`）、匿名识别、熟练度、兜底战绩 |
| [src/lib/sgp.mjs](./src/lib/sgp.mjs) | 10 个国服 SGP 节点只读 `GET`、10 人对位差值提取、原子精简缓存、紧凑队友战绩汇总 |
| [src/lib/dataset.mjs](./src/lib/dataset.mjs) | DraftGap `v5` 下载、精简、`AKDG v1` 二进制打包/解码、24h 缓存与种子导出 |
| [src/lib/cn-stats.mjs](./src/lib/cn-stats.mjs) | 腾讯 101 国服 6 档段位 / 峡谷之巅分路统计、`guideschampion_position.js`、Elo 均值归零、失败分路重试与短 TTL |
| [src/lib/draft-engine.mjs](./src/lib/draft-engine.mjs) | DraftGap Elo 评分、纯阵容分层与层内辅助限幅、整路占比过滤、低登场 T1 门槛、摇摆位概率加权、伤害构成与 Ban 推荐 |
| [src/lib/draft-replay.mjs](./src/lib/draft-replay.mjs) | 纯阵容评分回放基准核心引擎（含 `unbounded` 全量候选对照与按时间截断防泄漏） |
| [src/lib/champion-archetypes.mjs](./src/lib/champion-archetypes.mjs) | 173 英雄分路职责标签（坦克/战士/刺客/法师/射手/软辅）与差异化指标权重表 |
| [src/lib/personal-scorer.mjs](./src/lib/personal-scorer.mjs) | 个人排位加权（单双/灵活等权、平滑生疏衰减、按职责差异化评价）、英雄池提取与苦主统计 |
| [src/lib/role-profile.mjs](./src/lib/role-profile.mjs) | 个人位置档案（`v0.14.0`）：五路实力/可信度分离、长期与近期表现、位置转移/补位推断、按账号偏好持久化与脱敏可共享摘要 |
| [src/lib/squad-trust.mjs](./src/lib/squad-trust.mjs) | 三人小队房间识别、Ed25519/X25519 设备身份、6 位配对码、双向信任绑定表与 AES-256-GCM 加密原语（`v0.15.0`） |
| [src/lib/squad-relay.mjs](./src/lib/squad-relay.mjs) | 零依赖盲中继 HTTP/SSE 服务端与客户端，仅转发签名加密信封（`v0.15.0`） |
| [src/lib/squad-sync.mjs](./src/lib/squad-sync.mjs) | 端到端加密摘要同步与三端统一 `teamPlan` 协调管理器（`v0.16.0`） |
| [src/lib/trio-roles.mjs](./src/lib/trio-roles.mjs) | 大厅三人分路分配与 BP 内部换位建议引擎，主位优先且不触碰路人（`v0.17.0`） |
| [src/lib/trio-draft.mjs](./src/lib/trio-draft.mjs) | 三人英雄推荐与有限跨层引擎（仅 `T2 → T1`、双可靠门槛、冷门保护与一句话执行方案，`v0.18.0`） |
| [src/lib/trio-replay.mjs](./src/lib/trio-replay.mjs) | `v0.18.0` 三人回放基准与跨层分差阈值扫描护栏校验 |
| [src/lib/trio-trial.mjs](./src/lib/trio-trial.mjs) | `v0.19.0` 真实三排试用记录、锁人采纳核对、赛后快标与分组合校准报告（防整局推断前10分钟） |
| [src/lib/qq101.mjs](./src/lib/qq101.mjs) | 腾讯 101 出装符文（跟随 `itier` 并自动回退 `255`）与 `gtimg` 中文静态目录（国内免代理首选） |
| [src/lib/opgg.mjs](./src/lib/opgg.mjs) | OP.GG 只读出装/符文/对位查询（`?target_champion=`，样本不足自动回退） |
| [src/lib/party-synergy.mjs](./src/lib/party-synergy.mjs) | 房间开黑配合引擎：支持 2/3/5 排按局去重、语音协同加成与历史组合默契评分 |
| [src/lib/party-pool.mjs](./src/lib/party-pool.mjs) | 开黑成员分路英雄池（全部同队排位 + 近 20 局去重合并）、熟练度标签与后续搭配评分 |
| [src/lib/match-build.mjs](./src/lib/match-build.mjs) | 锁阵后本局备战引擎：敌方 6 维画像、符文/鞋子重排、压制识别、互斥/核心装去重 |
| [src/lib/logger.mjs](./src/lib/logger.mjs) | 脱敏错误日志收集器（2 MB 轮转 + 100 条环形缓冲） |
| [public/index.html](./public/index.html) / [styles.css](./public/styles.css) / [app.js](./public/app.js) | 暗色 Web 面板：顶栏（阶段页签、实机/模拟、状态、设置）、按分路对照的阵容表、按列对齐的推荐榜、「状态与设置」侧栏与备战视图；宽度 `>= 1000px` 时为双栏。只使用系统字体与打包内文件；页面标题前缀 `RiftDraft` 供托盘与 `panel-window.mjs` 查找窗口，不可更改 |
| [scripts/build-icon.py](./scripts/build-icon.py) | 裁剪去黑边并生成圆角透明 PNG 与 16–256 多尺寸 `.ico` |
| [scripts/build-exe.mjs](./scripts/build-exe.mjs) | `esbuild` + Node 24 SEA + 剥离旧签名 + `rcedit` + `postject` 构建单文件 exe |
| [scripts/build-installer.mjs](./scripts/build-installer.mjs) | 生成 `BuildVersion.cs`，编译托盘宿主/卸载器/安装器、增量包与零隐私断言 |
| [scripts/pack-portable.mjs](./scripts/pack-portable.mjs) | 生成无隐私便携包 `dist/akari-draft-portable/` |
| [scripts/replay-benchmark.mjs](./scripts/replay-benchmark.mjs) | 命令行回放基准（`npm run bench:replay`），对比纯阵容 / 分层 / 旧版加法 / 混合模式与历史场景 |
| [scripts/release.mjs](./scripts/release.mjs) | 一键发布脚本（`npm run release`），校验/测试/提交/打标/推送，失败自动回滚本地标签 |
| [installer/TrayHost.cs](./installer/TrayHost.cs) / [Installer.cs](./installer/Installer.cs) / [Uninstaller.cs](./installer/Uninstaller.cs) | 原生 Windows 托盘宿主、GUI 安装器与卸载器 |
| [probe.mjs](./probe.mjs) | 第 0 步零依赖国服只读探测脚本 |
| [tests/core.test.mjs](./tests/core.test.mjs) | 零网络单元测试与服务接口冒烟测试（85 项） |
| [tests/draft-turn.test.mjs](./tests/draft-turn.test.mjs) / [party-pool.test.mjs](./tests/party-pool.test.mjs) / [panel-window.test.mjs](./tests/panel-window.test.mjs) | 同轮选人（14 项）、开黑英雄池/盲选风险/后续搭配/回放口径（21 项）、面板窗口（4 项） |
| [tests/ui.test.mjs](./tests/ui.test.mjs) | 界面静态回归（8 项）：元素 ID 对应、窗口标题、无外部资源、偏好控件、对话框语义、样式变量、分路排布 |
| [tests/role-profile.test.mjs](./tests/role-profile.test.mjs) | 个人位置档案验收测试（6 项）：位置转移、补位、新账号、实力/可信度分离、偏好持久化与多账号隔离 |
| [tests/squad-trust.test.mjs](./tests/squad-trust.test.mjs) / [squad-sync.test.mjs](./tests/squad-sync.test.mjs) / [trio-roles.test.mjs](./tests/trio-roles.test.mjs) | 三人房间信任与防重放（3 项）、加密同步/真签名乱序/去重/重连心跳（4 项）、大厅分路与 BP 换位（5 项） |
| [tests/trio-draft.test.mjs](./tests/trio-draft.test.mjs) | 三人英雄推荐与有限跨层验收测试（6 项）：三套组合一句话方案、合法 `T2→T1`、全部硬护栏拦截、双人同轮与三端加密同步 |
| [tests/trio-trial.test.mjs](./tests/trio-trial.test.mjs) | 真实三排试用与校准验收测试（6 项）：锁人核对、防整局推断、防连胜误判、自动 `sync_mismatch`、E2EE 反馈同步与 HTTP 校验 |

---

## 4. 数据源与本地 HTTP API

### 4.1 外部数据源要点
- **LCU**：通过 `tasklist` 轻量探测 `LeagueClientUx.exe`，再以 PowerShell WMI 读取命令行端口/token（兜底读注册表 `HKCU\Software\Tencent\LOL` 下 `lockfile`）；`entitlements` token 有效期 1 小时，过期前 5 分钟自动续期。
- **国服 SGP**（内置全部 10 个腾讯节点：`HN1`、`HN10`、`TJ100`、`TJ101`、`NJ100`、`GZ100`、`CQ100`、`BGP2`、`PBE`、`PREPBE`）：仅统计 `q_420`（单双排）与 `q_440`（灵活排位）；`TENCENT_NJ100` 实测保留约 6.5 个月（523 局，精简缓存 0.25 MB）。
- **DraftGap `v5`**：来自 Lolalytics **全球翡翠+ 单双排**（服务端已执行 `removeRankBias`，本地绝不能重复执行）。原始 51.7 MB → `AKDG v1` 二进制 **11.48 MB** → gzip 种子 **3.62 MB**。
- **腾讯 101 / OP.GG**：`GET /api/build` 默认 `auto` 优先走国内免代理的腾讯 101（跟随 `itier`，高段位无数据自动回退 `255`），失败回退 OP.GG；选 OP.GG 源时支持 `?target_champion=<opponentId>` 单对位数据。
- **国服 101 分路统计（`cn-stats.mjs`）**：免代理只读拉取 `lol_101strategy`（5 次 GET 覆盖 5 路）与 `guideschampion_position.js`（168 英雄分路权重），支持 6 档口径（`26` 翡翠+、`27` 钻石+、`28` 大师+、`88` 峡谷之巅、`25` 铂金+、`255` 所有段位），按分路做 `appearRate` 加权 Elo 均值归零以去段位偏差；正常缓存 TTL 6h，部分分路失败单独重试 1 次并沿用旧缓存（短 TTL 10 分钟）。

### 4.2 本地 HTTP API（仅监听 `127.0.0.1`）
| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /api/status` | `appVersion`、LCU / SGP / DraftGap / 国服 `dataSource.cnStats` 连接、覆盖度与同步状态 |
| `GET /api/champions` | 英雄列表（中英文名、主位置、熟练度） |
| `GET /api/state` | 状态 + 脱敏选人会话（无 `_puuid`）+ `teammatesByCellId` + `roleProfile` |
| `GET /api/role-profile` | 当前账号个人位置档案（五路实力、可信度、近期/长期表现、推断依据与手动偏好） |
| `POST /api/role-profile/preferences` | 修改当前账号手动位置偏好（`setPrimary` / `setSecondary` / `toggleLock` / `toggleExclude` / `clearRole` / `reset`） |
| `GET /api/squad/state` | 三人联机同步状态、待配对成员、互信图、统一 `teamPlan` 与 BP 换位建议 |
| `POST /api/squad/config` | 开关三人同步、配置盲中继地址与本机展示昵称 |
| `POST /api/squad/pair` | 执行配对操作（`confirm` / `reject` / `revoke`） |
| `POST /api/squad/bp-swap` | 暂不换位并同步三端（`decline` / `resetDeclined`） |
| `POST /api/recommend` | 推荐英雄（支持 `dataSource`/`cnTier`/`includeNiche`/`minLanePickShare`），返回分层结果、`tierSummary`、`teamDamage`、`banSuggestions`、`predictedEnemyRoles` 与 `enemyRoleProbabilities` |
| `GET /api/build?championId=&role=&source=auto\|qq101\|opgg&itier=&opponentId=` | 按需懒加载出装/符文/召唤师技能/加点（支持显式 `itier`，内存缓存 30 分钟） |
| `POST /api/match-build` | 按已锁英雄、分路、数据源/`dataSource`/`cnTier` 与 `enemyPicks` 返回本局专属符文/出装、敌方摇摆位预测概率及针对大件 |
| `POST /api/settings/data-source` | 切换 `hybrid` / `global` 与国服段位口径 |
| `POST /api/sync/cn-stats` | 手动刷新指定段位的腾讯 101 国服分路统计缓存 |
| `GET /api/diagnostics` | 导出脱敏运行状态、内存统计、最近 60 条日志与脱敏选人轮次快照 `recentDraftSnapshots` |
| `POST /api/client-error` | 接收前端异常上报（限频 20 次/分钟，自动脱敏） |
| `POST /api/sync/matches` | 手动触发 SGP 增量（或 `{ full: true }` 全量）同步 |
| `POST /api/sync/dataset` | 先检查轻量 `current-patch.json` + `HEAD 30-days.json`，仅远端有新版才重下 52 MB（传 `{ force: true }` 可强制重下） |
| `POST /api/shutdown` | 仅限本机 `loopback` 且通过 `Origin` 校验的优雅退出接口 |

---

## 5. 核心算法

1. **DraftGap Elo 评分**：`rating = -400 * log10(1/w - 1)`，总分 = 我方英雄 + 我方协同 + 对位克制 − 敌方英雄 − 敌方协同；支持风险平滑先验（`250`～`3000`）。未知位置由 `predictTeamRoles` 自动推测。
2. **个人加权（`personal-scorer.mjs` + `champion-archetypes.mjs`，`v0.11.0`）**：
   - 仅统计排位 `420`/`440` 且同位置、非重开对局；**单双排与灵活排位等权**，180 天半衰期衰减，跨大版本 `0.75`。
   - `Δ熟练度`（以 ~8 局有效对局为 `0` 基准；未玩按熟练度扣 `-4/-8/-14`，绝活封顶 `+5`，`45→225` 天渐进平滑生疏衰减最多扣 `35%`）+ `Δ表现`（按 `分路 + 职责` 权重评价并覆盖承伤/减伤/控制/治疗护盾/推塔/资源伤害 16 项指标，缺失指标自动跳过并降低 `perfConfidence`，封顶 `±7`）+ `Δ胜率`（先验 35 场收缩 + 置信阻尼，封顶 `±4.5`）。
   - 个人总分受上限约束（默认 `±18 Elo ≈ ±2.6%`，界面可调 `±10`～`±45`），触顶时按比例缩放分项，且**仅在同阵容层内排序**。`绝活` 自动标签门槛为 `rawGames >= 15 && effGames >= 12` 且达到胜率/表现阈值。
3. **温和 AP/AD 伤害平衡权重**：
   - 我方已选 ≥ 2 人且失衡（物理 > 65% 且魔法 < 22%，或反之）时触发：补短板 `+7.5 ~ +10 Elo`（遇墨菲特/拉莫斯/奥恩或加里奥/蒙多等抗性收益英雄小幅提高），加剧单一伤害 `-5 ~ -7 Elo`。
   - 已选 2 名队友按 `0.72` 倍生效，3～4 名满额生效；辅助位系数降为 `0.35`。
4. **Ban 位推荐**：
   - **对位 Ban**：威胁 + 个人常用池 + 校准苦主（`nemesisThreat ≤ 1.1`）。
   - **全局 Ban**：跨未选敌方位置，排除单路苦主，结合可见队友常用池。
   - **预选加权（`hoverThreat`）**：未预选严格为 `0`；预选后对位上限 `2.8`、全局上限 `1.4`，且排除推荐 Ban 自己预选英雄。
5. **锁阵后本局备战（`match-build.mjs`）**：
   - 基于敌方 6 维画像（重物理/重 AP、强控、压制、强回复、多前排、高爆发、对线消耗）**仅在真实统计候选池内重排符文与鞋子**。
   - 针对备选大件排除首套核心装重复项，并执行唯一被动互斥组校验（`3033/3036/3071/6694`、`3135/3137`、`3053/3156`）；`凡性的提醒` 遇多前排自动合并为 `重伤+穿甲`。
   - 单独识别压制控制（马尔扎哈/斯卡纳/沃里克），提示水银弯刀/水银饰带而非无效的「净化」。
6. **房间开黑配合（`party-synergy.mjs`，`v0.7.0`）**：
   - 通过只读 `GET /lol-lobby/v2/lobby` 精准识别同一房间的开黑成员（支持 2/3/5 排，排除匹配路人；进入 `ChampSelect` 后保留快照）。
   - 历史缓存仅保存同队队友 **12 位不可逆 SHA-256 短哈希 + 英雄 + 位置**（旧缓存缺少 `allies` 时自动补拉一次）。
   - 两层加权：开黑队友正向 `duoRating` 放大 `1.30x`（语音协同限幅 `0 ~ +6 Elo`，不影响 `纯阵容 XX%`）；历史默契含精准组合（`≥ 3` 局，单组合封顶 `±4.5`）与按局去重的房间风格适配（1/2/3+ 名开黑权重 `1.0/1.35/1.6`，`≥ 5` 局，封顶 `±5`），历史合计封顶 `±6 Elo`，与语音协同合计限幅 `-6 ~ +10 Elo`。
   - **英雄池（`party-pool.mjs`，`v0.12.0`）**：同队排位按队友短哈希 + 分路提取，与近 20 局战绩去重合并，90 天半衰期、跨大版本 `0.75`（两种来源一致，版本缺失或无法识别时不折扣）。判重在来源内部与来源之间统一进行：优先比较有效 `gameId`，任一方缺失时才比较开局时间，两局 `gameId` 有效且不同时绝不合并；先判重再筛分路，分路不一致时以共同对局为准；有效样本不足 8 局时降低置信度。
   - **盲选风险（`computeBlindRisk`，`v0.12.0`）**：对位未定时，按敌方该路英雄占比与该路空缺概率估算被克制风险，权重 `0.75`，只扣分、限幅 `-5 ~ 0 Elo`；过半可能对手缺少对位样本时视为未知，不扣分。
   - **后续搭配（`scoreFuturePairing`，`v0.12.0`）**：对未选人的开黑队友取英雄池中最佳与次佳搭配（`0.6 / 0.4`），权重 `0.35`、限幅 `-2 ~ +5 Elo`。两项都计入 `auxCapElo`。
   - **预测胜率隔离**：`computeIntraTierAuxScore` 在共用上限缩放之前，另行汇总个人、伤害平衡与开黑配合并限幅为 `predictionAuxiliaryRating`，预测胜率只使用该值。不可改为「层内辅助分减去盲选与搭配」，触顶时等比缩放会使结果被间接影响。
7. **纯阵容分层、统一过滤与低登场 T1 门槛（`v0.9.0` – `v0.9.4`）**：
   - **分层与限幅**：`assignDraftTiers` 按纯阵容分 `draftDeltaRating` 降序划层（默认 `tierGapElo = 10 Elo`）；个人表现、伤害平衡、开黑配合、盲选风险与后续搭配合计限幅 `auxCapElo = 12 Elo`，**仅在同层内调整顺序，禁止跨层覆盖**。
   - **统一准入与冷门过滤**：主榜准入与个人场次脱钩（近 30 天该分路 `>= 1000` 场且自身分路占比 `>= 1%`，国服上榜也可准入）；常规榜额外要求整路选取占比 `>= 0.75%`（`getLaneTotals` 在禁选/个人过滤前计算，国服分母取 `Math.max(1.35, totals.appearance)` 防稀疏榜单放大），勾选「包含冷门」后恢复完整候选。
   - **低登场 T1 门槛**：整路选取占比 `< 1%`（`lowPickShare`）的英雄须满足本局克制与协同净加分 `duoRating + matchupRating >= 3 Elo`（`minInteractionElo`）方可竞争 `T1`，个人加分不可放行，原始纯阵容胜率保持不变。
   - **摇摆位加权与国服三层锚定补全**：`predictTeamRoles` 枚举并保留归一化合法组合权重（无组合达阈值时保留最多 120 套而非塌缩为单一固定位置）；混合模式下按 `国服榜单 appearRate → guideschampion_position.js → DraftGap full` 逐路补全（未上榜分路受该路榜单下限封顶，缺失分路不封顶），解决 101 截断导致的摇摆误判。
   - **国服混合校准**：`cn-stats.mjs` 对国服胜率按分路执行 `appearRate` 加权 Elo 均值归零，再按出场率置信度融入 `metaRating`（跨版 0.6x 降权）；`duo` / `matchup` 沿用 DraftGap 5v5 完整交互矩阵。

---

## 6. 构建、打包与发版清单

1. **只改一处版本号**：编辑 [package.json](./package.json) 的 `"version"`（`server.mjs`、SEA 宏 `esbuild define`、网页徽章、C# `BuildVersion.cs` 与单元测试全部自动同步）。
2. **执行测试**：`npm test`（必须全部通过，零网络依赖）。
3. **打包单文件 exe**：`npm run build:exe`
   - 关键顺序：导出 `data/draftgap-v5-packed.bin.gz` → `esbuild` 单文件 CJS → 生成 SEA blob → 复制 `node.exe` 并剥离旧签名 → **先 `rcedit` 写入图标与版本信息** → **后 `postject` 注入 `NODE_SEA_BLOB`**。
4. **打包 GUI 安装器**：`npm run build:installer`
   - 自动生成 `BuildVersion.cs` → `csc.exe`（`/codepage:65001`、C# 5 语法）编译 `AkariDraft.exe`、`uninstall.exe`、`AkariDraft-Setup-v<version>.exe`（内置隐私断言，禁止任何 `cache/`、`matches-*`、`probe-report`、`logs/`）。
5. **发布前冒烟检查**：
   - `AkariDraft-Setup-v<version>.exe --silent --install-dir <tmp> --no-shortcut --no-launch --no-registry`（验证退出码 `0` 与无隐私文件）
   - `AkariDraft.exe --port 3896 --no-open --no-elevate --smoke-test`（验证隐藏启动与无残留进程）
   - `POST http://127.0.0.1:<port>/api/shutdown`（验证 `200` 与退出码 `0`）
6. 更新 `CHANGELOG.md` 并在 `DESIGN.md` 刷新实测数据。

---

## 7. 已知限制、需定期维护项与实测状态

### 7.1 实测性能与体积（`v0.6.2`）
| 指标 | `v0.6.1`（slim JSON 启动） | `v0.6.2`（`AKDG v1` 二进制缓存） | 变化 |
| :--- | :--- | :--- | :--- |
| `akari-draft.exe` 稳态 RSS | `338.9 → 349.0 MB` | **`59.7 → 69.5 MB`** | **-82.9%** |
| V8 `heapUsed` | `148.5 → 150.6 MB` | **`7.4 → 7.8 MB`** | **-94.8%** |
| V8 `heapTotal` | `245.4 → 245.7 MB` | **`11.6 → 12.2 MB`** | **-95.0%** |
| 离线种子 `.gz` 体积 | `4.03 MB` | **`3.62 MB`** | **-10.2%** |
| 安装包 `.exe` 体积 | `42.61 MB` | **`41.79 MB`** | **-1.9%** |

> 说明：若仅对比“运行中开发态 + 显式 GC”，`heapUsed` 同样在 6～8 MB 量级；改为 `AKDG v1` 后无需任何 GC 技巧，冷启动即保持低 RSS。

### 7.2 验证状态（诚实区分）
- **自动化已通过**：`npm test` **132 / 132**、`node --check public/app.js`、`npm run bench:replay`（`patch 16.24.1`：外服 20 场景、混合模式 20 场景、按时间截断的历史 40 场景与开黑回放跨层违规均为 `0`；开关盲选风险与后续搭配时，41310 个候选的分层与胜率不一致为 `0`）、`npm run release -- --dry-run`。
- **开黑回放口径**：`partyReport.pool.equalSize` 给出 Top 6 / Top 8 等长对照；`hitRate`（最多 8 名）与 `last20HitRate`（最多 6 名）为兼容旧数据保留，二者名单长度不同，不可直接比较。回放只有共同对局，不能代表队友个人近 20 局；战绩按时间严格截断，但阵容数据集为当前版本，并非对局当时的数据。
- **实机待联调确认**：`v0.13.0` 新界面在真实选人中的体感（目前经模拟会话与离线模拟验证）、`v0.12.0` 队友英雄池、盲选风险与后续搭配提示的实战体感（目前仅经历史回放与模拟选人验证）、`v0.9.x` 国服混合推荐与冷门开关实战体感、腾讯 101 高段位（大师+/峡谷之巅）实时可用性、`actionGroups` 双人同轮选人样本采集（核对同轮识别和锁定顺序），以及伤害平衡/分层阈值手感校准。

### 7.3 需定期维护与外部风险
- **非公开外部接口**：DraftGap `bucket.draftgap.com/datasets/v5`、腾讯 101 `mlol.qt.qq.com` 以及 OP.GG `?target_champion=` 参数均非官方公开契约，随时可能改版或失效（代码已备好本地种子与多源回退）。
- **静态标签与装备表**：[match-build.mjs](./src/lib/match-build.mjs) 中的敌方 6 维英雄集合（`heavyHeal` / `heavyCc` / `suppression` / `tankFrontline` / `assassinBurst` / `lanePoke`）、装备 ID 与互斥组，以及 [draft-engine.mjs](./src/lib/draft-engine.mjs) 中的抗性收益英雄表，在新英雄上线或赛季装备重做后需手动维护。
- **数据地域偏差**：默认混合模式已引入腾讯 101 国服 6 档段位基础胜率与摇摆权重校准，但完整 5v5 协同/克制交互矩阵仍源自 DraftGap 全球翡翠+，与国服局内环境仍可能存在局部偏差。
- **合规声明**：官方不对任何第三方工具保证“绝对不封号”；本项目严格只读、限频，风险不高于 Akari。

---

## 8. 常见问题排查

- **同一局单双排，有人显示队友战绩、有人显示「匿名（隐藏 ID）」**：
  - AkariDraft 只在 LCU 返回空 `puuid` 或 `nameVisibilityType === 'HIDDEN'` 时显示匿名。
  - **待验证推测**：若同一局双方均使用 AkariDraft 但一方全匿名，可先检查客户端 **设置 → 常规 → 系统 / 主播模式 → 「隐藏其他玩家名称」** 是否被开启（开启后客户端可能会标记队友为 `HIDDEN`），或是否存在国服灰度/跨区策略差异。
- **能看到官方隐藏分（MMR 具体数值）吗？**
  - 不能。拳头与腾讯服务端均不下发真实 MMR，任何合规工具都无法直接读取。
- **从 `v0.6.0` 或更早版本升级提示文件被占用**：
  - 旧版没有 `POST /api/shutdown`，请先**右键右下角托盘图标 → 退出 AkariDraft** 再运行新版安装器；从 `v0.6.1+` 开始升级/卸载会自动优雅关闭。
- **OP.GG 对位源报错**：
  - OP.GG 在国内通常需代理环境；失败时界面会明确报错并提供一键 **「切回国服 101」** 按钮。

---

## 9. 后续可选待办

- 常用外号 / 拼音简称搜索（如“诺手 / 剑魔 / 男枪 / 腕豪 / js”）
- LCU WebSocket 实时推送替代轮询
- 队友卡片显示当前段位 + 自己胜点（LP）增减追踪（间接估算隐藏分趋势）
- 开始菜单文件夹补充「卸载 AkariDraft」快捷方式
- 如未来需要彻底摆脱 Node SEA 的 ~93 MB 磁盘体积，可评估 Go 后端或 Tauri 桌面端重写方案
