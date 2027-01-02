<div align="center">
  <br />
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/kairos-wordmark-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/kairos-wordmark-light.svg" />
    <img src="docs/assets/kairos-wordmark-light.svg" width="260" alt="Kairos" />
  </picture>

  <p><strong>免费开源、纯本地运行的 TradingView 回放替代方案 —— 专注短线永续合约推演</strong></p>
  <p><em>三周期裸 K 盲测 · 实时叠加币安 / OKX / Hyperliquid 实盘交易员交割单 · 只读合约对账</em></p>

  <p>
    <img src="https://img.shields.io/badge/Go-1.26+-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go 1.26+" />
    <img src="https://img.shields.io/badge/Electron-35-2B2E3A?style=flat-square&logo=electron&logoColor=9FEAF9" alt="Electron 35" />
    <img src="https://img.shields.io/badge/React-19-1C1B19?style=flat-square&logo=react&logoColor=61DAFB" alt="React 19" />
    <img src="https://img.shields.io/badge/永续合约-Bybit%20%7C%20Binance%20%7C%20OKX%20%7C%20Hyperliquid-D97757?style=flat-square" alt="Bybit | Binance | OKX | Hyperliquid" />
    <a href="https://github.com/ArchdevilForge/kairos/actions/workflows/ci.yml">
      <img src="https://img.shields.io/github/actions/workflow/status/ArchdevilForge/kairos/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" />
    </a>
    <a href="https://github.com/ArchdevilForge/kairos/releases">
      <img src="https://img.shields.io/github/v/release/ArchdevilForge/kairos?style=flat-square&color=788C5D&label=Release" alt="Release" />
    </a>
    <img src="https://img.shields.io/badge/License-MIT-C99A4E?style=flat-square" alt="MIT License" />
  </p>

  <p>
    <a href="README.md">English</a> | <strong>中文</strong>
    &nbsp;&nbsp;·&nbsp;&nbsp;
    <a href="#界面预览">界面预览</a> ·
    <a href="#核心能力">核心能力</a> ·
    <a href="docs/90-engineering/DESK_UI_ARCHITECTURE.md">UI 与 JSX</a> ·
    <a href="#下载安装">下载安装</a> ·
    <a href="#快速开始">快速开始</a>
  </p>
</div>

---

## 界面预览

<table>
  <tr>
    <th align="center">看盘 · TradingView 单行工具栏与币种标签栏</th>
    <th align="center">选币雷达 · 分页标签弹窗（零滚动条）</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/preview-watch-toolbar.png" alt="TradingView 单行无框看盘工具栏与币种标签栏" /></td>
    <td align="center"><img src="docs/assets/preview-watch-screener.png" alt="三标签分页选币雷达弹窗" /></td>
  </tr>
  <tr>
    <th align="center">复盘 · 高对比入出场标注、浮窗与底部回放栏</th>
    <th align="center">统计 · 单屏三标签（无整页滚动条）</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/preview-review-replay.png" alt="复盘高对比度入出场标注与底部 Bar Replay" /></td>
    <td align="center"><img src="docs/assets/preview-stats-tabs.png" alt="单屏标签化统计工作区" /></td>
  </tr>
  <tr>
    <th align="center">训练 · 默认最小化可拖拽快捷下单浮窗</th>
    <th align="center">训练 · 双栏分页模拟交易账本（零滚动条）</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/preview-train-dock.png" alt="三周期训练与默认最小化单行快捷下单浮窗" /></td>
    <td align="center"><img src="docs/assets/preview-train-blotter.png" alt="双栏分页模拟交易面板" /></td>
  </tr>
</table>

展开态浮窗截图、完整热键表与核心 JSX 写法见 [docs/90-engineering/DESK_UI_ARCHITECTURE.md](docs/90-engineering/DESK_UI_ARCHITECTURE.md)。

---

## 核心能力

- **看盘**：TradingView 式单行无框工具栏（`1m..1d | 真龙头 ☆ | 单图▾ | 叠加▾ | 选币/自选 | 异动•`），支持可拖动/固定币种标签（`Alt+1..9` / `Alt+W` / `Ctrl+Shift+T`）、多币同屏与分页式选币雷达/期权/异动弹窗。
- **复盘**：高对比度 Canvas `▲`/`▼`/`◆` 入出场节点、右上实际杠杆浮窗、BTC 日线情绪周期与密集时段统计，底部 Bar Replay 回放栏。
- **训练**：`1h / 15m / 5m` 三周期裸 K 盲测，默认最小化可拖拽快捷下单条（`TrainQuickOrderDock`），默认点图直设止损并显示距市价 `%`，支持 `1/2/3`、`L/S`、`H/C`、`T/E`、`P/F`、`B/Shift+B` 热键及双栏分页账本。
- **统计与显示**：单屏三标签统计页（`资金曲线 / 分品种与记录 / R 倍数分布`）无整页滚动条；统一单色轨道加载动画；支持 Electron 矢量缩放（`Ctrl + / - / 0`）与弹窗宽度档位。
- **多所合约只读**：行情数据源与 `GET`-only 只读对账均可在 Bybit / Binance / OKX 间独立配置，仅接入 USDT 永续合约，绝不自动下单。

---

## 对比 TradingView K 线回放

| 核心能力 | Kairos Desk | TradingView Bar Replay |
| --- | --- | --- |
| 费用与隐私 | 免费开源，完全运行在本地设备 | 多周期回放与多窗格需付费订阅 |
| 三周期联动盲测 | 原生 `1h` / `15m` / `5m` 裸 K 与长历史深度回溯 | 需手动分屏与切换布局 |
| 严格零前视防作弊 | 全链路强制 `<= cursorTs` 因果游标截断未来数据 | 依赖人工手动隐藏右侧行情 |
| 实盘交易员交割叠加 | 原生聚合 `Binance` / `OKX` / `Hyperliquid` 实盘交割并一键跳至开仓点 | 无内置实盘带单对照 |
| 止损与真实手续费 | 点图直设止损止盈、杠杆上限与吃单费率模拟 | 仅基础模拟盘面板 |
| 实盘账户对账 | Bybit / Binance / OKX 纯只读 `GET` 永续持仓与成交同步 | 依赖第三方券商接入 |

---

## 常见问题

**Kairos 支持哪些交易所与交易品种？**  
Kairos 仅接入 USDT 永续合约（不含现货）。看盘行情与只读对账支持 Bybit、Binance Futures 与 OKX SWAP；实盘交易员交割单叠加同时覆盖 Binance、OKX 带单榜单以及 Hyperliquid 链上永续地址。

**会读取交易权限或自动下单吗？**  
不会。Kairos 坚持纯本地（Local-First）与只读原则，对账模块仅调用交易所只读 `GET` 接口拉取永续持仓与历史成交；只读凭证保存在本地 `~/.config/kairos/secrets.env`（`0600` 权限）。

**零前视（Zero-Lookahead）训练如何保证不偷看未来 K 线？**  
训练（`1h / 15m / 5m`）与复盘模式下，K 线序列、成交记录、浮盈计算及叠加的实盘交割单都会严格限制在 `<= cursorTs`，未到达的平仓价格与平仓时间会被自动遮蔽。

**相比 TradingView 回放，随机历史训练有哪些便利？**  
Kairos 会在本地 SQLite 缓存多交易所深度历史 K 线，支持按币种、近 30 天至全历史区间随机跳转，或一键切入 24 个内置关键市场事件节点上下文。

---

## 下载安装

前往 [GitHub Releases](https://github.com/ArchdevilForge/kairos/releases) 下载对应平台的 **Kairos Desk** 预编译包（均内置 `kairosd` 后端，并附带 GitHub Artifact Attestations、SPDX SBOM 与 `SHA256SUMS.txt` 校验文件）：

| 平台 | 架构 | 安装包格式 |
| --- | --- | --- |
| Linux | x64 | `.AppImage` / `.tar.gz` |
| macOS | arm64 | `.dmg` / `.zip` |
| Windows | x64 | `.exe` / `.zip` |

### 校验安装包

每个发行版安装包均附带无密钥 GitHub Artifact Attestations（SLSA 构建溯源与 SPDX SBOM）。下载安装包后，可在 Linux、macOS 或 Windows 上使用 [GitHub CLI](https://cli.github.com/) 进行校验：

```bash
# 校验 SLSA 构建溯源
gh attestation verify <installer-file> --owner ArchdevilForge

# 校验 SPDX SBOM 证明
gh attestation verify <installer-file> --owner ArchdevilForge --predicate-type https://spdx.dev/Document
```

你也可以直接查看随发行版发布的 `kairos-<tag>.spdx.json` SBOM 文件，或使用 `SHA256SUMS.txt` 校验文件哈希。

---

## 快速开始

从源码构建并启动桌面终端（需预先安装 `Go 1.26+`、`Node.js` 与 `pnpm`）：

```bash
go build -o kairosd ./cmd/kairosd
pnpm --dir desktop install && pnpm --dir desktop run build
pnpm --dir desktop run desktop
```

启动桌面端会自动拉起本地 `./kairosd`，并读取 `config/config.yaml` 或 `~/.config/kairos/config.yaml`（参考模板：[config/config.yaml.example](config/config.yaml.example)）。只读 API 凭证仅保存于本地 `~/.config/kairos/secrets.env`（`0600`）。

---

License: [MIT](LICENSE)
