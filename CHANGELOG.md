# RiftDraft（原 akari-draft）更新日志

## v0.11.0 (2026-12-23)
- **扩展 SGP 战绩采集与安全历史补全（schema v3）**（`src/lib/sgp.mjs`）：
  - `MATCHES_CACHE_SCHEMA_VERSION` 升至 `3`，新增 7 项脱敏指标：`damageTakenPerMin`（承伤）、`damageMitigatedPerMin`（减伤）、`damageTakenPct`（承伤占比）、`ccTimePerMin`（控制时长）、`allyHealShieldPerMin`（队友有效治疗/护盾）、`turretDamagePerMin`（推塔伤害）、`objectiveDamagePerMin`（地图资源伤害），严格区分 `0` 与 `null`。
  - 新增 `mergeCompactMatch` 安全合并策略：`syncSgpMatches` 自动检测 schema v1/v2 并触发 `backfill`，始终保留无法重新拉取的历史 `gameId` 与已有基础字段（不被缺失/`0`/`false`/`-1` 或损坏时长覆盖）；严格校验 HTTP 200 响应 JSON 与 `games` 数组，异常响应或补采中途失败时绝不提升 `schemaVersion`；承伤占比兜底仅在同队 5 人承伤字段完整时计算。
- **分路 + 英雄职责差异化个人评价**（`src/lib/champion-archetypes.mjs`、`src/lib/personal-scorer.mjs`、`src/server.mjs`、`public/app.js`）：
  - 新增 `champion-archetypes.mjs` 覆盖 173 位英雄主职责与摇摆分路覆盖（前排坦克 / 战士 / 刺客 / 法师 / 射手 / 软辅），修正亚索（`157`）归属战士、炼金（`27`）归属坦克，并在三路坦克权重中启用 `damageTakenPct`；未识别新英雄自动回退分路基准权重；缺失扩展指标自动跳过，并将真实指标覆盖度 `perfCoverage`（允许 `0%`，不计入因样本不足跳过的职责指标）与评分置信折扣 `perfConfidence`（`>0%` 时下限 `0.35`）拆分展示，未玩英雄均返回 `null`。
  - 9 项职责偏置指标（承伤/减伤/承伤占比/控制时长/治疗护盾/输出差/伤害占比/推塔/地图资源）仅在同一 `(role, 职责分组)` 多英雄桶内建立基准（需 `>= 2` 英雄且有效对局 `>= 4`），消除跨职责均值偏差与单英雄误标「绝活」；补采中途中断时 `server.mjs` 自动重载已落盘的部分 SGP 战绩，不被 20 局 LCU 回退覆盖。
  - 取消灵活排位 `0.85` 折（单双排 `420` 与灵活 `440` 等权）；第 91 天生疏突变改为 `45→225` 天渐进平滑衰减（最多扣 `35%`）；收紧 `绝活` 自动标签门槛（`rawGames >= 15` 且 `effGames >= 12`）。
  - 推荐卡片个人行展示职责口径（悬停提示真实指标覆盖度），所有个人修正仍严格限定在同阵容层内。
- **回放基准（`patch 16.24.1`）**：默认 20 场景 `avgT1=4.15`、`avgLoss=1.25 Elo (0.18%)`、`crossViol=0`；混合模式 20 场景 `avgT1=3.7`、`avgLoss=1.31 Elo (0.19%)`、`crossViol=0`；历史 40 场景 `avgT1=4.97`、`avgLoss=0.74 Elo (0.11%)`、`crossViol=0`。
- **测试**：新增 11 组 `v0.11.0` 回归测试（含跨职责防通胀、历史基础字段保护、异常 HTTP 200 拦升级、真实覆盖度拆分、5 人完整承伤占比校验及部分同步中断重载），全部 **103 / 103** 通过。

## v0.10.4 (2026-12-23)
- **自动更新（选人/就绪中自动延后 + 持久化开关）**（`updater.mjs`、`server.mjs`、`index.html`、`styles.css`、`app.js`）：
  - 在原有 SHA-256 校验与 ~270 KB 增量热更新/静默整包兜底链路基础上新增后台自动更新（默认开启，`update-config.json` 持久化 `autoUpdate` 字段）。
  - 安全保护：若当前处于选人（`ChampSelect`）、匹配确认（`ReadyCheck`）或待自动接受状态则自动延后并标记 `待更新 vX.Y.Z`，回到空闲后自动触发；同一版本号仅自动尝试一次，失败不死循环重试。
  - 新增 `POST /api/settings/update`（含 `Origin` 校验），更新弹窗内新增「发现新版本时自动静默更新（选人中自动延后）」开关；右下角浮卡同步展示自动更新进度与升级完成提示，开发/便携模式及手动关闭时仍保留手动提示框。
- **测试**：新增 3 组自动更新配置持久化、延后/恢复/防死循环与浮卡状态回归测试，全部 **92 / 92** 通过。

## v0.10.3 (2026-12-21)
- **修复参数问号提示气泡超出窗口边界被裁切**（`styles.css`、`index.html`、`app.js`）：
  - 统一 `.help-tip::after` 为居中偏移变量 `--tip-shift` 并按窗口视口动态夹紧左右边界（顶部空间不足时自动向下展开），修复 `阵容数据 ?` 等气泡在窄窗下贴边截断的问题。

## v0.10.2 (2026-12-21)
- **Ban 位推荐上移与禁用阶段自动置顶**（`index.html`、`app.js`、`styles.css`）：
  - 将 `Ban 位推荐` 面板从筛选控制区下方上移至双方阵容板紧下方；进入实机 `PLANNING` / 禁用阶段时自动置顶并红边高亮，卡片网格调整为 `minmax(150px, 1fr)` 以在小窗更紧凑展示。

## v0.10.1 (2026-12-21)
- **自动检查新版本 + 「发现新版本」浮动提示框（手动更新）**（`server.mjs`、`index.html`、`styles.css`、`app.js`）：
  - 后台启动 5 秒后自动检查一次，此后默认每 30 分钟定时静默检查一次；绝不自动下载或安装，网络失败静默跳过，退出时自动清理定时器。
  - 检测到新版本时在右下角弹出非阻塞「发现新版本」提示框，展示版本对比与更新摘要，提供「稍后 / 查看详情 / 下载并更新」三个手动操作；点击「稍后」后本会话不再重复提示该版本，出现更高版本自动恢复提醒。
- **测试**：新增 2 组自动检查与提示框回归测试，全部 **89 / 89** 通过。

## v0.10.0

- 识别同轮选人的开黑成员，可在禁用或敌方选人时预览已知同轮组合。分别计算阵容和协同净提升，取两者较小值分档。该值低于 3 Elo 时展示各自首选和备选，3–8 Elo 时补充搭配提示，超过 8 Elo 时优先展示前三组及协同样本量。
- 任一人锁定后，按实际英雄更新另一人的推荐。开启自动切页时本人锁定即进入备战，手动切回 BP 后继续跟随队友选人，备战卡片仅在备战页显示。锁定后可手动查看分路并点击「恢复跟随轮次」，不会改变本人备战位置。
- 双人伤害平衡只计一次。离线模拟按所选分路识别本人，保留个人战绩与英雄池。新增同轮位置选择器，可在阵容板选择任意一方的英雄来模拟锁定。

## v0.9.4 (2026-12-21)
- **常规榜整路选取占比过滤与「包含冷门」开关**（`draft-engine.mjs`、`server.mjs`、`index.html`、`styles.css`、`app.js`）：
  - 新增 `getLaneTotals` 与 `DEFAULT_CANDIDATE_FILTER.minLanePickShare = 0.0075`（`0.75%`，可传参覆盖），按整路禁选/个人过滤前总样本作分母，国服分母设 `Math.max(1.35, totals.appearance)` 防稀疏榜单放大；默认常规榜过滤冷门分路（外服覆盖收敛至 `45/42/40/25/34`），勾选推荐区「包含冷门」后恢复完整候选并标注 `冷门分路` / `低登场`。
- **低登场英雄竞争 T1 需净阵容交互优势**（`draft-engine.mjs`、`draft-replay.mjs`、`app.js`）：
  - 新增 `DEFAULT_TIER_CONFIG.lowPickShare = 0.01` 与 `minInteractionElo = 3`：整路选取占比 `< 1%` 的英雄需满足 `duoRating + matchupRating >= 3 Elo` 方可竞争 `T1`（个人加分不可放行，原始纯阵容胜率保持不变），卡片展示低登场/冷门分路提示与本局交互净分。
- **界面排版与状态提示**：推荐标题与「包含冷门」合入 `.rec-heading` 左对齐容器，副标题明确标注 `常规榜` / `含冷门` 状态，空列表引导勾选「包含冷门」。
- **回放基准（`patch 16.24.1`, 20 场景）**：外服默认 `avgT1=4.15`、`avgLoss=1.28 Elo (0.18%)`、`crossViol=0`；混合模式（国服翡翠+）`avgT1=3.7`、`top1Chg=6/20`、`avgLoss=0.89 Elo (0.13%)`、`crossViol=0`；历史 40 场景 `avgT1=4.97`、`avgLoss=0.54 Elo (0.08%)`、`crossViol=0`。
- **测试**：新增 2 组回归测试，全部 **73 / 73** 通过。

## v0.9.2 (2026-12-21)
- **审查问题修复（1 P1 + 3 P2 + 发布脚本回滚）**：
  - **摇摆位分路权重按路锚定补全**（`draft-engine.mjs`）：参考 DraftGap 全分路分布逻辑，修复腾讯 101 榜单约 `0.5%` 登场率门槛导致 44 名英雄被截断误判为单一分路的问题（如瑞兹 + 狐狸固定中单时，上单概率从误判的 `25%` 修正为 `94.76%`）；按 `国服榜单 → guideschampion_position.js → DraftGap full` 逐路锚定补全，未上榜分路受该路榜单下限封顶且缺失分路不误封顶。实测 44 名冲突英雄零均匀塌缩、零主路翻转。
  - **国服数据就绪/更新自动重算**（`app.js`）：`pollState()` 追踪国服状态签名变化并在 `init()` 中支持同步完成后触发刷新，消除首次加载期间推荐列表停留在外服结果的竞态。
  - **出装缓存按段位隔离与过期请求取消**（`app.js`、`server.mjs`）：缓存键加入生效 `itier`，切换数据源/段位时主动 `abort` 在途 `/api/build` 请求并刷新已展开抽屉；`GET /api/build?itier=` 与 `POST /api/match-build` 支持显式传入 `dataSource`/`cnTier`。
  - **部分分路失败重试、旧缓存延续与短 TTL**（`cn-stats.mjs`、`server.mjs`、`app.js`）：新增 `CN_STATS_PARTIAL_TTL_MS`（10 分钟），仅对失败分路单独重试 1 次，仍失败则从旧缓存延续并保留覆盖度元数据；不足 5 路时状态胶囊显示警示 `· X/5 路`。
  - **一键发布脚本自动回滚标签**（`scripts/release.mjs`）：推送失败时自动删除本次新建的本地标签，排查网络后可直接重跑 `npm run release`。
- **回放基准（`patch 16.24.1`, 20 场景）**：`hybrid (国服翡翠+)` 平均 T1 `5`、首选变动 `11/20`、平均纯阵容分损失 `1.89 Elo (0.27%)`（最大 `7.05 Elo <= 10.0`）、**跨层违规 `0`**（旧版加法 `242`），与 `global` 的 `tieredTop1` 差异 `8 / 20`（40%）。
- **测试**：新增 3 组审查修复回归测试，全部 **71 / 71** 通过。

## v0.9.1 (2026-12-21)
- **混合模式（国服 101 优先 + DraftGap 5v5 交互补充）与段位/峡谷之巅切换**：
  - 新增 `src/lib/cn-stats.mjs`：免代理/零登录只读拉取腾讯 101 `lol_101strategy`（5 次 GET 覆盖 5 路）与 `guideschampion_position.js`（168 英雄分路权重），支持 6 档口径：**`翡翠+ (26，默认)` / `钻石+ (27)` / `大师+ (28)` / `峡谷之巅 (88)` / `铂金+ (25)` / `所有段位 (255)`**，6h TTL 原子缓存。
  - 按分路执行 `appearRate` 加权 Elo 均值归零（消除翡翠+/钻石+ `+0.6% ~ +1.6%` 正偏移），再以出场率置信度融合进 `metaRating`（跨版自动 0.6x 降权，冷门未上榜英雄平滑回退 DraftGap）；**`duo` / `matchup` 仍沿用 DraftGap 完整 5v5 交互矩阵，保持严格反对称性**。
  - 摇摆位概率（`predictTeamRoles`）、候选准入（`isEligibleRoleCandidate`，个人场次仍绝不绕过）与 Ban 位登场率权重（`computeBanSuggestions`）同步接入国服数据；腾讯 101 出装符文（`qq101.mjs`）同步跟随 `itier`（高段位无数据自动回退 `255`）。
  - 新增 `POST /api/settings/data-source` 与 `POST /api/sync/cn-stats`，前端控制栏新增「阵容数据（混合 / 外服）」与「国服段位」下拉框并持久化；顶部状态胶囊显示当前口径（如 `国服翡翠+ 16.24 + DG` / `峡谷之巅 16.24 + DG`），拉取失败自动无感回退外服 DraftGap。
  - 实机回放对比（`patch 16.24.1`, 20 场景）：`hybrid (国服翡翠+)` 与 `global (纯 DraftGap)` 的 **`tieredTop1` 差异为 `8 / 20`（40%）**，平均 T1 `4.8`（外服 `4.3`），**跨层违规 `0`**（旧版加法 `241`），最大损失 `7.05 Elo <= 10.0`。
- **敌方摇摆位概率直显 & 备战视图保留双方阵容板**：
  - 敌方摇摆英雄行下方直显前 3 个分路概率标签与底部占比进度条（主分路琥珀高亮），无需悬停。
  - 「本局备战」视图下保留双方阵容板（备战卡片置顶、阵容板紧跟其下），顶部新增紧凑「敌方摇摆位」概率条；`POST /api/match-build` 同步返回 `predictedEnemyRoles` 与 `enemyRoleProbabilities`。
- **测试**：新增 4 组回归测试，全部 **68 / 68** 通过。

## v0.9.0 (2026-12-20)
- **纯阵容分层与层内辅助限幅排序**：
  - 新增 `DEFAULT_TIER_CONFIG`、`assignDraftTiers`、`computeIntraTierAuxScore` 与 `rankCandidatesWithTiers`：按纯阵容分 `draftDeltaRating` 降序划层（以每层第一名为锚点，默认 `tierGapElo = 10` Elo）。
  - 个人表现/熟练度/胜率、AP/AD 伤害平衡与开黑配合统一缩放限幅（合计 `auxCapElo = 12` Elo）后**仅在同层内调整顺序，严格禁止跨层覆盖高阶阵容克制**。
  - 前端新增 `T1 / T2 / T3` 分层分割栏与徽章，右侧主数值突出纯阵容胜率与 `纯阵容 / 层内辅助` 拆解。
- **统一分路候选过滤（解除个人场次依赖）**：
  - 新增 `getChampionRoleSampleStats` 与 `isEligibleRoleCandidate`，主榜仅按全服近 30 天该分路场次（默认 `>= 1000`）且占该英雄五路总场次比例（默认 `>= 1%`）统一准入；`16.24.1` 实测覆盖：**上单 127 / 打野 82 / 中单 121 / 下路 71 / 辅助 103**。
  - `onlyMyPool` 移至全服分层之后筛选，完整保留英雄在全服主榜中的真实分层；无个人记录且熟练度不足的合格候选标注 **`熟练度未知`**。
- **敌方摇摆位概率加权**：
  - `predictTeamRoles` 新增保留合法分路组合与归一化权重 `weightedComps`（默认 `minCompWeight = 1e-4`、`maxComps = 120`），以及 `weightedRoleProbabilities`；无组合达阈值时保留全部合法组合而非塌缩为单一固定位置，已明确位置保持固定。
  - 新增 `analyzeDraftWeighted`，`evaluateCandidateForRole` 支持按边际分路概率加权计算敌方对位并按英雄汇总 `reasons`（附带 `roleProb`）；前端敌方未固定摇摆英雄标注 **`摇摆`** 徽章与分路概率悬停提示。
- **纯阵容评分回放基准（`npm run bench:replay`）**：
  - 新增 `src/lib/draft-replay.mjs` 与 `scripts/replay-benchmark.mjs`（零网络、无 PII），对照 `pureDraft`、`tiered (v0.9.0)`、`legacyAdditive` 与 `flexWeighted vs bestComp`。
  - 使用完整合格候选集回放（`unbounded: true`，HTTP `/api/recommend` 仍严格限 `<= 100`），胜率损失基于含基础盘面分的 `fullDraftRating` 精确计算，历史回放按 `gameCreation < asOfMs` 严格截断以杜绝未来数据泄漏。
  - 实测（`patch 16.24.1`, `tierGapElo = 10`）：
    - 默认 20 场景：`tiered` 跨层违规 **`0`**（旧版加法 `241`），首选变动 `5/20`，平均纯阵容分损失 `0.79 Elo (0.11%)`（最大 `4.44 Elo`，旧版平均 `3.95 Elo / 0.57%`、最大 `19.76 Elo`）；摇摆位加权影响 `9` 个场景（平均 `12.44` 套组合，最大差 `12.553 Elo`）。
    - 本地 40 历史脱敏场景（按时间严格截断）：`tiered` 跨层违规 **`0`**（旧版加法 `425`），平均 T1 数量 `3.83`，首选变动 `5/40`，平均损失 `0.46 Elo (0.07%)`（最大 `5.19 Elo`）；摇摆位加权影响 `40` 个场景（平均 `4.95` 套组合，最大差 `20.366 Elo`）。
- **测试**：新增 5 组 `v0.9.0` 回归测试（含审查发现的两项 P1 与两项 P2 修复），全部 **64 / 64** 通过。

## v0.8.6 (2026-12-20)
- **修复进入选人自动唤起时弹出第二个窗口的 bug**：
  - 改用 Win32 `EnumWindows` 遍历所有可见顶层窗口标题来查找并置顶 `RiftDraft` 小窗（修复 Edge 多窗口同进程下 `Get-Process MainWindowTitle` 漏匹配导致误开新窗口的问题）。
  - 修复 PowerShell 引号转义错误。最小化的面板会恢复到前台，窗口查找失败时不会再误开新窗口。
  - 通过面板长连接判断页面是否仍在，关闭到托盘后无需等待轮询超时即可自动重开。

## v0.8.5 (2026-12-20)
- **运行时与业务包分离，新增 ~270 KB 秒级轻量热更新（整包自动兜底）**：
  - 安装目录拆分为 `runtime/rift-draft-node.exe`（直接保留官方 Node.js 签名）+ `app/`（`server.cjs` + `public/` + `app-meta.json`），不再每次把业务代码焊死在 42 MB 安装包里。
  - `scripts/build-installer.mjs` 与 GitHub Actions 自动产出并校验 **`RiftDraft-App-vX.Y.Z.zip`** + **`RiftDraft-Setup-vX.Y.Z.exe`** + **`latest.json`**（同时包含整包与增量包 `SHA-256`）。
  - 后续常规版本升级优先下载校验 `~270 KB` 增量包，由 `TrayHost.exe` 原子替换 `app-pending` → `app`（失败自动回滚）并同步更新注册表版本号与托盘提示，全程约 1 秒完成；增量包不可用或 `minRuntime` 升高时自动无缝回退整包安装。
  - 兼容旧版 `v0.8.3` / `v0.8.4` 升级及便携单文件版 `dist/rift-draft.exe`。
- **修复刚发版 CDN 缓存差误报校验失败**：
  - `checkForUpdate` 官方通道改为按版本号分组校验 `SHA-256`（仅同版本哈希冲突时中止，新旧版本缓存差自动取更高版本）。
  - 下载地址固定到 `/releases/download/v<版本号>/<文件名>`，避免镜像 `/releases/latest/` 滞后下错旧包。

## v0.8.4 (2026-12-20)
- **修复静默升级后弹出双窗口的问题**：静默覆盖升级（`--silent`）重启 `RiftDraft.exe` 时附加 `--no-open`，配合已打开窗口的自动刷新逻辑，升级后原地只保留唯一面板窗口（正常向导安装不受影响）。

## v0.8.3 (2026-12-20)
- **更新弹窗体验完善**：
  - 下载/安装期间改为 `400ms` 高频轮询实时刷新进度；静默覆盖重启短暂断连时给出明确提示。
  - 检测到后台版本号升级后自动提示完成并 `1.2s` 后刷新加载新版前端；补齐状态兜底文案避免旧进度残留。
- **选人轮次结构脱敏采样（为 `v0.10.0` 双人同轮推荐攒真实样本）**：
  - `normalizeChampSelectSession` 新增保留 `actionGroups`（含 `turnIdx`、`actorCellId`、`type`、`championId`、`completed`、`isInProgress`、`isAllyAction`）。
  - `/api/diagnostics` 新增最多 15 条脱敏选人轮次快照 `recentDraftSnapshots`（仅结构与英雄 ID，零 `puuid`/昵称/token）。
- 新增 [ROADMAP.md](./ROADMAP.md) 分阶段路线规划。

## v0.8.2 (2026-12-20)
- **自动更新安全性与可靠性加固（P0/P1）**：
  - 强制所有远程更新源（`url` / `github`）提供合法的 64 位十六进制 `SHA-256`，禁止无哈希安装包通过校验；`verifyInstallerFile` 默认开启 `requireSha256: true` 并在校验失败时删除文件。
  - `github` 模式升级为**多独立通道并行交叉校验**：优先比对官方 Release `latest.json` 与 GitHub API（仅认带 `digest` 的资产，绝不返回 `sha256: null`）；官方不可达时要求至少 **2 个独立镜像域名**的 `(version, sha256)` 完全一致，检测到冲突立即中止。
  - 修复 `downloadFileStream` / `httpGetText` 在连接提前中断或 `Content-Length` 不符时可能永久挂起的问题，增加单次结算保护、响应流 `error`/`aborted`/`close` 监听与半成品清理。
  - 将 `verifyInstallerFile` 纳入备用源重试循环：镜像返回 HTTP 200 HTML 错误页或损坏文件时自动切换下一条镜像/直连源。
  - 更新 `User-Agent` 为 `rift-draft-updater`。
- **多账号战绩与熟练度严格隔离（P1）**：
  - 将离线模拟缓存（`offlineMatches`）与实机登录账号战绩彻底分离；引入 `accountEpoch`、`activeAccountKey` 与 `matchesOwnerKey`。
  - LCU 断开或切换账号时立即清空 `matches`、`masteryMap`、队友内存缓存与开黑汇总，仅预加载当前账号自己的本地缓存；所有异步 SGP/LCU/熟练度/队友战绩写回前二次校验 `accountEpoch`，杜绝旧号延迟响应覆盖新号，并修复切号后 SGP 失败时 LCU 回退被旧战绩阻挡的问题。
- **安装升级兼容性与细节清理（P2）**：
  - 新增 `detectInstalledApp` 严格区分安装版（`rift-draft-server.exe` + `RiftDraft.exe` + `uninstall.exe`）与便携单文件版，避免便携版误走静默覆盖安装。
  - `launchInstallerUpgrade` 改为返回 Promise 并监听子进程 `spawn`/`error` 事件，启动失败可正常回写界面错误提示。
  - 静默覆盖升级移除 `--no-registry`，同步更新 Windows「应用和功能」中的 `DisplayVersion`。
  - 清除 `installer/Installer.cs` 中剩余 4 处用户可见的旧品牌名 `AkariDraft`；清理 `src/server.mjs` 中重复的 `/api/settings/auto-accept` 路由定义。
- **自动化回归测试**：新增 5 组异常场景测试（无/错哈希拦截、多源交叉校验与 API digest、HTTP 200 HTML 故障转移与中途断连、安装版识别与启动报错、多账号切换与异步竞态隔离），共 **53 / 53** 通过。

## v0.8.1 (2026-12-20)
- **项目全面更名为 `RiftDraft`**：
  - 应用标题、托盘宿主（`RiftDraft.exe`）、后端进程（`rift-draft-server.exe`）、安装器（`RiftDraft-Setup-v0.8.1.exe`）、卸载注册表、日志（`rift-draft.log`）、诊断导出文件及一键符文页前缀（`RiftDraft · `）全部统一更名；安装/卸载/符文页仍兼容平滑替换旧版 `AkariDraft`。
  - `.gitignore` 补充 `*-diagnostics.json` 防误传诊断文件。
- **彻底零配置的多通道免代理自动更新**：
  - 内置绑定 GitHub 公开仓库 `173673419-ui/Rift-Draft`，移除更新弹窗中的全部手动输入框；点开弹窗自动触发检查。
  - 启动 5 秒后后台静默检查一次（失败不弹窗打扰），发现新版顶部按钮高亮 `发现 vX.Y.Z`。
  - 内置 3 条国内 GitHub 加速镜像通道（`gh-proxy.com` / `ghfast.top` / `ghproxy.net`）+ 直连自动故障转移，下载后严格核对 PE `MZ` 头与 `SHA-256`。

## v0.8.0 (2026-12-20)
- **软件内检查新版本并安装（国内免代理友好）**：
  - 新增 `src/lib/updater.mjs`：支持三类更新源——**自定义国内 `latest.json` 地址**（Gitee / OSS / COS / R2）、**本地/局域网安装包目录**、**GitHub `owner/repo`（默认走 `https://gh-proxy.com/` 镜像加速并回退直连）**。
  - 安装前强制校验 Windows PE `MZ` 文件头、体积与 `SHA-256`，已安装版自动拉起 `--silent` 静默覆盖升级并重启托盘宿主。
  - `scripts/build-installer.mjs` 打包时自动生成配套 `dist/latest.json`（含 `SHA-256` 校验值）。
  - 顶部状态栏新增「检查更新」按钮与配置弹窗，支持持久化更新源与镜像前缀。
- **阶段页签自动跳转 + 进选人自动唤起窗口**：
  - 顶部新增 **`大厅 / 组队`、`BP 选人`、`本局备战`** 三阶段页签与「自动切页」「进选人弹窗」开关。
  - 随客户端真实阶段自动切换（大厅 → 选人 → 锁英雄备战），且随时可手动点切；进入选人界面时自动唤起/置顶现有 `akari-draft` 小窗（或从托盘重开），游戏中绝不抢焦点。
- **一键配置推荐符文**：
  - `lcu.mjs` 新增严格白名单符文页写入接口（仅限 `/lol-perks/v1/pages`、`/lol-perks/v1/pages/{id}`、`PUT /lol-perks/v1/currentpage`），优先覆盖 `AkariDraft` 专用页，绝不破坏官方预设页。
  - 在「本局备战」卡片与候选英雄出装抽屉的符文栏均新增 **`一键配符文`** 按钮及写入状态反馈。

## v0.7.4 (2026-12-20)
- **新增「自动接受对局」可选开关（默认关闭）**：
  - 默认未勾选，关闭时程序依然保持 100% 纯只读零写请求；唯一白名单写端点硬编码为 `POST /lol-matchmaking/v1/ready-check/accept`。
  - 新增 `src/lib/auto-accept.mjs`：可选 `0 / 1 / 2 / 3` 秒内随机延迟，采用 **`crypto.randomBytes` CSPRNG + Box-Muller 正态变换 + 右偏逻辑反应曲线（混合 18% 尾部抖动）+ 防连拍重值保护**。
  - 定时到期发送接受前二次复检 `GET /lol-matchmaking/v1/ready-check`，若玩家期间手动拒绝或已响应绝不覆盖；新增 `POST /api/settings/auto-accept` 本机配置接口与大厅倒计时提示横幅。

## v0.7.3 (2026-12-20)
- **权重重构（基于本地 512 局时间滚动 L2 逻辑回归回测，数据优先于胜率）**：
  - `Δ胜率` 大幅平滑收紧：先验 `25 → 35` + 置信度阻尼 `eff / (eff + 15)` × `0.28`，封顶 `±12 → ±4.5 Elo`，消除小样本赢几把就撞顶霸榜的现象。
  - `Δ表现` 提权回正：系数 `14 → 20`，封顶 `±7 Elo`，成为个人分核心维度。
  - `Δ熟练度` 下调 0 基准至 `eff=8`（封顶 `+5 Elo`，未玩 `-4 / -8 / -14`），避免常用英雄被误扣负分。
  - 个人总上限默认从 `±30 Elo` 调至 **`±18 Elo`**（滑块范围 `10～45`，旧偏好自动迁移）；开黑语音协同改为 `0.25x`（上限 `+6`），历史组合/风格增加强先验与置信阻尼，并对与个人排位局数重叠的风格分施加最高 `0.25x` 折扣（历史合计 `±6`，总分 `-6 ～ +10 Elo`）。
  - 修复 `party-synergy.mjs` 中 `getMajorPatch` 按小版本误衰减的问题，对齐赛季主版本口径。
- **新增「队友数据雷达」（零额外网络请求）**：
  - 扩展 `extractCompactTeammateRecords` 与 `summarizeTeammateMatches`，保留队友位置、分均死亡、参团率与团队伤害占比。
  - 新增数据优先综合评分（`qualityScore`，0～100）及实战标签：**`大腿` / `绝活` / `稳健` / `补位` / `练英雄` / `连败上头` / `状态低迷`**。
  - 我方阵容栏顶部新增「队友局势」提示条（纯辅助决策，不污染胜率公式）；队友卡片补充场均死亡与悬停数据详情。

## v0.7.2 (2026-12-19)
- **新增大厅开黑状态显示**：
  - `buildPartyContext` 输出按局去重的 `roomTotalWins`、`roomWinrate` 与 `roomTopPairings`（Top 3 组合）。
  - `/api/status` 与 `/api/state` 的 `party` 字段附带脱敏的 `history` 汇总（零 `puuid`/哈希/昵称）。
  - 顶部状态栏新增金色 `开黑 X人` 胶囊，悬停可查看 Top 3 拿手组合。
  - 客户端大厅横幅检测到房间开黑时，直接展示历史同排局数、胜场/胜率及最多 3 组拿手组合筹码。

## v0.7.1 (2026-12-19)
- 修复队友战绩卡片在 `查询战绩中`、`战绩不可用`、`近期无有效对局` 状态下 `textContent` 覆盖抹掉 `同排 X局 Y%` 标签的问题。
- 修复 `includeHovered: false`（取消「计入队友预选」）时，未锁定开黑队友的预选英雄仍计入精准组合默契分的问题。
- 修复老版本升级自动补拉 `allies` 后，若 `totalMatches` 数量不变则前端漏刷推荐列表的问题（补充 `syncedAt` 变化检测）。
- 修复 3/5 排时多组精准组合与风格适配重复叠加的问题（按绝对值降序递减聚合，组合上限 `±7 Elo`，并对与精准组合重叠的风格分施加折扣），`partyReasons` 改为按分值绝对值降序取前 2 条。
- 修复换路查看推荐或队友无预设分路时 `partyRoles` 与 `allyMapWithoutSelf` 脱节的问题，改为优先按 `championKey` 反查实际落位。
- 优化选人期间性能：缓存 `memberStatsByHash` 避免每次 1.2s `/api/state` 轮询全量重扫历史战绩；进入 `ChampSelect` 后仅拉取一次 `/lol-lobby/v2/lobby` 并保留快照。
- `#syncDatasetBtn` 支持按住 `Shift` 点击强制全量重下 DraftGap 数据。

## v0.7.0 (2026-12-19)
- **房间开黑队友配合加权（支持 2 / 3 / 5 排，排除随机匹配路人）**：
  - `lcu.mjs` 新增只读 `GET /lol-lobby/v2/lobby`，精准识别同一房间成员并在 `ChampSelect` 中保留快照。
  - `sgp.mjs` 战绩缓存升级为 `schemaVersion: 2`，为每局排位记录同队 4 人的 12 位不可逆短哈希 + 英雄 + 位置（零明文 `puuid`），旧缓存自动触发一次全量补齐。
  - 新增 `src/lib/party-synergy.mjs` 两层加权：第一层为开黑队友正向 `duoRating` 放大 `1.30x`（封顶 `+10 Elo`，不污染 `纯阵容 XX%`）；第二层为历史默契分（精准组合封顶 `±6` + 2/3/5 排按局去重风格适配封顶 `±5`，合计封顶 `±10 Elo`）。
  - 界面新增金色 `开黑` 徽章、同排胜率及悬停 Top 3 组合提示、推荐卡片 `开黑` 筹码与依据行，以及默认开启的「增强开黑配合」开关。

## v0.6.3 (2026-12-19)
- **「更新数据」改为智能检查更新**：先请求 0.36 MB 的 `current-patch.json` 与 `HEAD 30-days.json` 对比远端版本/日期，已是最新直接刷新缓存时间并提示 `已是最新`，不再盲目重下 52 MB（仍支持 `{ force: true }` 强制重下）。
- **控制参数悬停说明**：在 `个人加权`、`个人上限`、`平滑强度` 旁新增 `?` 提示气泡，方便新手理解作用与推荐设置。
- **校准 `Δ熟练度` 0 基准点**：将 0 基准上移至约 `12` 局常规熟练（未玩 `-8/-16/-24`，`12+` 局封顶 `+8 Elo`），消除常用英雄综合预测胜率相对同分段对手偏高 `+1.5%～+2.5%` 的乐观偏差。

## v0.6.2 (2026-12-19)
- **内存与启动速度根本修复**：新增 `AKDG v1` 二进制打包缓存（`draftgap-v5-packed.bin` / `.bin.gz`），启动时完全跳过约 80 万个嵌套对象的 `JSON.parse()`；保留旧版 `draftgap-v5-slim.json` 自动迁移兼容。
  - `akari-draft.exe` 实测稳态 **RSS 从 `349.0 MB` 降至 `59.8 MB`（-82.9%）**、`heapUsed` 从 `150.6 MB` 降至 **`7.8 MB`（-94.8%）**、`heapTotal` 从 `245.7 MB` 降至 **`12.2 MB`（-95.0%）**；
  - 随包压缩种子从 `4.03 MB` 降至 `3.62 MB`，安装包降至 **`41.79 MB`**。
- **版本号单一来源**：统一从 `package.json` 读取/注入（Node 服务端、`esbuild` SEA 宏、Web 面板徽章、C# `BuildVersion.cs`、单元测试断言）。
- **文档重构**：拆出 `CHANGELOG.md`，重写 [DESIGN.md](./DESIGN.md)，补齐 SmartScreen 误报提醒、隐私与外连域名清单、需定期维护项及「自动化通过 / 实机待联调」状态区分。

## v0.6.1 (2026-12-19)
- 新增仅限本机 `loopback` 的 `POST /api/shutdown`；`TrayHost.exe` 监听子进程 `ExitCode == 0` 同步退出，安装器/卸载器先优雅请求关闭旧进程（遇无权结束的旧版提权进程时弹窗提示手动右键退出后重试）。
- 修复双击托盘图标弹出 2 个小窗的 Bug（移除重复 `DoubleClick`，左键单击加 1s 防抖）并给 `NotifyIcon` 加锁。
- 修复自动识别分路失效（大厅点击不再锁死，进出选人界面均重置，局内原生换位自动跟随，`resolveLockedSelfContext` 尊重手动换位）；`lcu.mjs` 补充 `carry`/`sup` 别名。
- 修复切换 `OP.GG 对位` 失败时仍显示旧国服 101 数据的问题，增加一键「切回国服 101」按钮，数据源偏好写入 `localStorage` 并联动已展开抽屉。
- `match-build.mjs` 加入唯一被动互斥装备组（`凡性的提醒` 与 `多米尼克` 合并为 `重伤+穿甲`）、排除首套核心装重复项、清理 `heavyCc` 误标并新增 `suppression`（压制控制提示水银弯刀/水银饰带而非净化）。

## v0.6.0 (2026-12-19)
- 新增温和 AP/AD 伤害平衡权重（`±5～10 Elo`，辅助位系数 `0.35`，推荐拆解栏新增 `伤害平衡` 筹码）。
- OP.GG 数据源支持 `?target_champion=<opponentId>` 单对位出装（样本不足或失败自动回退常规位置出装）。
- 新增纯本地 `src/lib/match-build.mjs` 与 `POST /api/match-build`（敌方 6 维画像 + 候选池内符文/鞋子重排 + 针对备选大件）。
- 实机锁定英雄后自动置顶「本局备战」卡片并随敌方选人动态更新（离线模拟选中己方英雄即可预览）。

## v0.5.1 (2026-12-19)
- 新增无黑框 Windows 系统托盘宿主 `installer/TrayHost.cs`（`AkariDraft.exe`），后台隐藏拉起 `akari-draft-server.exe`，消除黑色控制台窗口与 PowerShell 提权闪屏。
- 右键托盘菜单提供：`打开面板` / `打开日志目录` / `重启后台服务` / `退出 AkariDraft`。

## v0.5.0 (2026-12-19)
- 使用 Nano Banana 生成定制应用图标并转为透明圆角 PNG 与多尺寸 `.ico`。
- 基于 Node 24 SEA 构建免装 Node.js 单文件 `dist/akari-draft.exe`（内嵌 `public/` 与离线种子）。
- 基于系统内置 `.NET Framework 4.x csc.exe` 编译原生 WinForms GUI 安装器与卸载器，自动创建桌面和开始菜单快捷方式并注册卸载项。

## v0.4.1 (2026-12-19)
- 新增脱敏日志收集器 `src/lib/logger.mjs`（2 MB 轮转）、全局错误捕获、前端 `/api/client-error` 上报与「导出诊断」按钮。
- 内存与 CPU 优化：`packDataset` 压平 TypedArray、增量 `baseDraftRating`、`tasklist` 轻量进程探测、紧凑队友缓存。

## v0.4.0 (2026-12-19)
- 新增腾讯官方 101 (`mlol.qt.qq.com`) 与 `gtimg` 国内免代理首选出装/符文/头像源，保留 OP.GG 作为备用。
- 新增 `scripts/pack-portable.mjs` 与随包压缩离线种子机制。

## v0.3.0 ~ v0.3.1 (2026-12-19)
- 新增推荐英雄下拉出装与符文（按需懒加载 + 30 分钟缓存）与预选英雄针对性 Ban 位加权（`hoverThreat`）。
- 修复 `isSelfSlot` 换位冲突、`pollState` 定时器泄漏、DOM 游离、本机 `Host`/`POST Origin` 校验、赛后自动增量同步、`localStorage` 偏好持久化与大乱斗 `benchEnabled` 提示。

## v0.2.0 ~ v0.2.1 (2026-12-19)
- 新增 AP/AD 伤害构成条与失衡提示、Ban 位推荐（对位/全局 + 队友常用池 + 校准苦主上限）、队友战绩卡片（仅内存缓存，匿名优雅展示）。

## v0.1.0 (2026-12-19)
- 完成国服 `TENCENT_NJ100` 只读探测与首版：LCU/SGP 缓存 + DraftGap `v5` 精简缓存 + Elo 推荐 + 个人加权 + 小窗 Web 面板 + 离线模拟。
