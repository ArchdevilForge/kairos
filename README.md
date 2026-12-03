<div align="center">
  <br />
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/kairos-wordmark-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/kairos-wordmark-light.svg" />
    <img src="docs/assets/kairos-wordmark-light.svg" width="260" alt="Kairos" />
  </picture>

  <p><strong>Free local alternative to TradingView Bar Replay for short-term crypto perpetuals</strong></p>
  <p><em>3-TF naked-K drills · live Binance / OKX / Hyperliquid trader overlays · read-only perpetuals reconciliation</em></p>

  <p>
    <img src="https://img.shields.io/badge/Go-1.26+-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go 1.26+" />
    <img src="https://img.shields.io/badge/Electron-35-2B2E3A?style=flat-square&logo=electron&logoColor=9FEAF9" alt="Electron 35" />
    <img src="https://img.shields.io/badge/React-19-1C1B19?style=flat-square&logo=react&logoColor=61DAFB" alt="React 19" />
    <img src="https://img.shields.io/badge/Perpetuals-Bybit%20%7C%20Binance%20%7C%20OKX%20%7C%20Hyperliquid-D97757?style=flat-square" alt="Bybit | Binance | OKX | Hyperliquid" />
    <a href="https://github.com/ArchdevilForge/kairos/actions/workflows/ci.yml">
      <img src="https://img.shields.io/github/actions/workflow/status/ArchdevilForge/kairos/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" />
    </a>
    <a href="https://github.com/ArchdevilForge/kairos/releases">
      <img src="https://img.shields.io/github/v/release/ArchdevilForge/kairos?style=flat-square&color=788C5D&label=Release" alt="Release" />
    </a>
    <img src="https://img.shields.io/badge/License-MIT-C99A4E?style=flat-square" alt="MIT License" />
  </p>

  <p>
    <strong>English</strong> | <a href="README.zh-CN.md">中文</a>
    &nbsp;&nbsp;·&nbsp;&nbsp;
    <a href="#preview">Preview</a> ·
    <a href="#highlights">Highlights</a> ·
    <a href="#download--install">Download</a> ·
    <a href="#quick-start">Quick Start</a>
  </p>
</div>

---

## Preview

![Kairos Desk overview](docs/assets/kairos-desk-overview.gif)

<table>
  <tr>
    <th align="center">Train · 3-TF Replay, Trader Setup Jump & Paper Execution</th>
    <th align="center">Multi-Exchange · Perpetual Feeds, Read-Only API & Theme</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/kairos-train-drill.gif" alt="Kairos 3-TF training and live trader setup jump" /></td>
    <td align="center"><img src="docs/assets/kairos-settings-exchanges.gif" alt="Multi-exchange perpetuals and read-only API setup" /></td>
  </tr>
</table>

<table>
  <tr>
    <th align="center">Live Trader Overlay · Binance / OKX / Hyperliquid</th>
    <th align="center">Market Context · 24 Shared Historical Milestones</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/preview-watch-traders.png" alt="Live trader deliveries and open positions overlay" /></td>
    <td align="center"><img src="docs/assets/preview-watch-events.png" alt="24 shared historical market milestones popover" /></td>
  </tr>
  <tr>
    <th align="center">Blind 3-TF Drill · Zero-Lookahead Markers & SL/TP</th>
    <th align="center">Light Theme · Dual-Chart Synchronized Layout</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/preview-train-traders.png" alt="3-TF blind drill with zero-lookahead trader overlay" /></td>
    <td align="center"><img src="docs/assets/preview-light-theme.png" alt="Light theme dual perpetual chart workspace" /></td>
  </tr>
</table>

---

## Highlights

- **Watch**: Real-time single, split, or 4-pane synchronized USDT perpetual charts with SMC structure overlays, persistent multi-timeframe drawings, and anomaly alerts.
- **Live Trader Deliveries**: Toggle public copy-trade & on-chain perpetual deliveries (`Binance` / `OKX` / `Hyperliquid`, plus manual `0x` wallet or trader UID lookup) directly onto Watch and Train charts with 1-click setup jumps.
- **Train & Shared Milestones**: `1h` / `15m` / `5m` naked-K replay with zero-lookahead trader overlays (`<= cursorTs`), 24 synchronized macro/crypto event nodes, click-to-set SL/TP, ruler measurement, and realistic taker-fee accounting.
- **Review & Stats**: Causal cursor replay paired with executed fills, behavioral gate checks, and equity curves.
- **Multi-Exchange Perpetuals (Read-Only)**: Independently switch USDT perpetual feeds and `GET`-only account reconciliation across Bybit, Binance, and OKX. Zero automatic order placement.

---

## Kairos vs TradingView Bar Replay

| Capability | Kairos Desk | TradingView Bar Replay |
| --- | --- | --- |
| Pricing & Privacy | Free, open-source, runs locally | Paid tier required for multi-TF replay |
| 3-TF Synchronized Drill | Native `1h` / `15m` / `5m` naked-K + deep history | Requires multi-pane layout subscription |
| Zero-Lookahead Enforcement | Strict causal cursor (`<= cursorTs`) across Watch/Train/Review | Manual chart hiding |
| Live Trader Overlays | Built-in `Binance` / `OKX` / `Hyperliquid` delivery markers & setup jump | Not built in |
| Paper Risk & Fee Model | Click-to-set SL/TP, leverage caps & exchange taker fees | Basic paper trading panel |
| Exchange Reconciliation | Read-only (`GET`-only) Bybit / Binance / OKX perpetuals sync | Broker integration only |

---

## FAQ

**Which exchanges and markets does Kairos support?**  
Kairos connects exclusively to USDT perpetual futures (no spot). Market data feeds and `GET`-only account reconciliation support Bybit, Binance Futures, and OKX SWAP, while public live trader overlays cover Binance Futures, OKX SWAP, and Hyperliquid on-chain perpetuals.

**Does Kairos place automated orders or hold private keys?**  
No. Kairos is strictly local-first and read-only. Account synchronization only uses `GET` endpoints (positions and fills), and credentials are stored locally in `~/.config/kairos/secrets.env` (`0600`).

**How does zero-lookahead training work?**  
In Train (`1h` / `15m` / `5m`) and Review, all bars, fills, equity calculations, and overlaid live trader deliveries strictly filter to `<= cursorTs`, stripping future close prices until the cursor advances past them.

**Can I use Kairos as a TradingView Bar Replay alternative offline or with deep crypto history?**  
Yes. Kairos fetches and caches deep historical candles locally in SQLite so you can jump randomly across 1–5+ years of history or across 24 curated market milestones without hitting paywalls.

---

## Download & Install

Prebuilt **Kairos Desk** packages (with bundled `kairosd` sidecar and `SHA256SUMS.txt` checksums) are available on [GitHub Releases](https://github.com/ArchdevilForge/kairos/releases):

| OS | Arch | Package |
| --- | --- | --- |
| Linux | x64 | `.AppImage` / `.tar.gz` |
| macOS | arm64 | `.dmg` / `.zip` |
| Windows | x64 | `.exe` / `.zip` |

---

## Quick Start

Build and launch from source (`Go 1.26+`, `Node.js`, and `pnpm`):

```bash
go build -o kairosd ./cmd/kairosd
pnpm --dir desktop install && pnpm --dir desktop run build
pnpm --dir desktop run desktop
```

Launching the desktop app starts `./kairosd` automatically and reads `config/config.yaml` or `~/.config/kairos/config.yaml` ([config/config.yaml.example](config/config.yaml.example)). Read-only API keys stay local in `~/.config/kairos/secrets.env` (`0600`).

---

License: [MIT](LICENSE)
