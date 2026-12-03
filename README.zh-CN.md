<div align="center">
  <br />
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/kairos-wordmark-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/kairos-wordmark-light.svg" />
    <img src="docs/assets/kairos-wordmark-light.svg" width="260" alt="Kairos" />
  </picture>

  <p><strong>专注 Crypto 短线永续合约的一站式看盘与推演终端</strong></p>
  <p><em>An all-in-one charting terminal for short-term crypto perpetuals</em></p>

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
