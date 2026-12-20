# RiftDraft

英雄联盟国服轻量 BP 助手：结合个人排位数据与 DraftGap Elo 阵容算法，提供选人/Ban 位推荐、房间开黑协同、队友数据雷达、锁阵专属出装与一键配符文。免装 Node.js，开箱即用。

> 当前版本：**`v0.9.2`** · 更新记录见 [CHANGELOG.md](./CHANGELOG.md) · 架构与维护说明见 [DESIGN.md](./DESIGN.md)

## 核心功能

- **BP 选人与 Ban 位推荐**：默认启用**混合模式（国服 101 优先 + DraftGap 5v5 交互补充）**，支持在 **翡翠+ / 钻石+ / 大师+ / 峡谷之巅 / 铂金+ / 所有段位** 与 **外服 DraftGap** 间自由切换（出装符文段位同步联动），并叠加纯阵容分层（辅助分仅同层内排序）与个人真实对局表现加权。
- **房间开黑协同**：自动识别 2/3/5 排房间队友（排除随机匹配路人），大厅直接展示历史同排局数/胜率与 Top 3 拿手组合，选人时叠加语音协同与组合默契。
- **队友数据雷达**：零额外请求分析可见队友近 20 局数据，识别 **`大腿 / 绝活 / 稳健 / 补位 / 练英雄 / 连败上头`** 标签并给出局势提示。
- **锁阵本局备战 & 一键配符文**：锁定英雄后自动切换备战视图，基于敌方阵容推荐针对符文、鞋子与备选大件（国内免代理腾讯 101 优先，可选 OP.GG 单对位数据），支持一键写入客户端 `RiftDraft` 专用符文页。
- **贴心交互体验**：顶部「大厅 / 组队 · BP 选人 · 本局备战」阶段页签自动跟随、进选人自动唤起窗口、默认关闭的可选拟人随机延迟「自动接受对局」。
- **零配置免代理自更新**：内置绑定 GitHub Releases 与多条国内加速镜像通道自动故障转移，启动后后台静默检查，发现新版一键校验 SHA-256 并覆盖重启。

## 下载与安装

1. 前往 [Releases 最新版本](https://github.com/173673419-ui/Rift-Draft/releases/latest) 下载 `RiftDraft-Setup-vX.Y.Z.exe` 并双击安装。
2. 首次运行若 Windows SmartScreen 弹出拦截提示，点击 **「更多信息」→「仍要运行」** 即可（个人开源打包未购买商业代码签名证书）。
3. 若国服 WeGame 启动的客户端带有管理员权限，启动时请允许 UAC 提权以正常读取选人状态。
4. 安装后程序驻留系统托盘（无黑色控制台窗口），左键单击打开面板，右键可重启或退出。

## 安全与隐私边界

- **默认只读**：默认状态下对 LCU / SGP / 腾讯 101 / OP.GG 仅发 `GET` 请求；仅在用户主动开启或点击后调用两个白名单写端点：
  - 勾选「自动接受对局」（默认关闭）：`POST /lol-matchmaking/v1/ready-check/accept`
  - 点击「一键配符文」：`/lol-perks/v1/pages`（优先覆盖 `RiftDraft` 专用页，绝不触碰官方预设页）与 `PUT /lol-perks/v1/currentpage`
- **尊重匿名保护**：不绕过排位匿名，不做自动秒选/秒 Ban/改召唤师技能。
- **本地脱敏存储**：战绩缓存仅存脱敏统计字段与 12 位不可逆短哈希，不存 `puuid`、昵称或 token。

## 开发者命令

```powershell
npm install          # 仅构建期 devDependencies，运行时零依赖
npm run start:app    # 开发态直跑并打开 Edge/Chrome 小窗
npm test             # 运行全部零网络单元测试
npm run build:all    # 重生成图标 + 单文件 exe + GUI 安装包 + dist/latest.json
```

## 致谢

参考了以下 MIT 协议开源项目：[LeagueAkari](https://github.com/LeagueAkari/LeagueAkari) 与 [DraftGap](https://github.com/vigovlugt/draftgap)。
