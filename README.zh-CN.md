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
    <a href="#下载安装">下载安装</a> ·
    <a href="#快速开始">快速开始</a>
  </p>
</div>

---

## 界面预览

![Kairos Desk 界面概览](docs/assets/kairos-desk-overview.gif)

<table>
  <tr>
    <th align="center">训练 · 三周期裸 K、实盘开仓跳转与模拟推演</th>
    <th align="center">多交易所 · 合约数据源、只读 API 与浅色主题切换</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/kairos-train-drill.gif" alt="三周期裸K训练与实盘交割单推演" /></td>
    <td align="center"><img src="docs/assets/kairos-settings-exchanges.gif" alt="三所永续数据源与只读API切换" /></td>
  </tr>
</table>

<table>
  <tr>
    <th align="center">实盘交割单 · Binance / OKX / Hyperliquid 叠加</th>
    <th align="center">市场环境 · 看盘与训练同步 24 个历史关键节点</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/preview-watch-traders.png" alt="看盘实时叠加实盘交易员持仓与交割单" /></td>
    <td align="center"><img src="docs/assets/preview-watch-events.png" alt="24个历史关键节点标注与一键跳转" /></td>
  </tr>
  <tr>
    <th align="center">零前视训练 · 对照实盘交易员推演与点图设止损</th>
    <th align="center">浅色主题 · 双图联动实时持仓线与结构对照</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/preview-train-traders.png" alt="训练严格零前视实盘交割叠加与开仓演练" /></td>
    <td align="center"><img src="docs/assets/preview-light-theme.png" alt="浅色主题双图联动与实盘持仓线" /></td>
  </tr>
</table>

---

## 核心能力

- **看盘**：实时单图、双图与四宫格多周期联动，内置 SMC 结构识别、跨周期持久化画线与盘面异动提醒。
- **实盘交割参考**：自由开关并多选 `Binance`、`OKX` 与 `Hyperliquid` 公开带单及链上永续交易员（支持手输钱包地址或带单 UID），图表实时呈现开/平仓位、持仓线与一键跳转推演。
- **训练与关键节点**：`1h / 15m / 5m` 三周期裸 K 盲测，看盘与训练双向同步 24 个 2020–2025 市场里程碑及自定义事件；训练严格遵守 `<= cursorTs` 零前视过滤，支持点图直设止损与吃单手续费模拟。
- **复盘与统计**：严格按游标还原成交点位与持仓区间，联动行为风控门检查、实盘净值对账与归因统计。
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

前往 [GitHub Releases](https://github.com/ArchdevilForge/kairos/releases) 下载对应平台的 **Kairos Desk** 预编译包（均内置 `kairosd` 后端与 `SHA256SUMS.txt` 校验文件）：

| 平台 | 架构 | 安装包格式 |
| --- | --- | --- |
| Linux | x64 | `.AppImage` / `.tar.gz` |
| macOS | arm64 | `.dmg` / `.zip` |
| Windows | x64 | `.exe` / `.zip` |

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
