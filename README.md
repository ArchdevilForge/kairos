<div align="center">
  <br />
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/kairos-wordmark-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/kairos-wordmark-light.svg" />
    <img src="docs/assets/kairos-wordmark-light.svg" width="260" alt="Kairos" />
  </picture>

  <p><strong>An all-in-one charting terminal for short-term crypto perpetuals</strong></p>
  <p><em>专注 Crypto 短线永续合约的一站式看盘与推演终端</em></p>

  <p>
    <img src="https://img.shields.io/badge/Go-1.26+-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go 1.26+" />
    <img src="https://img.shields.io/badge/Electron-35-2B2E3A?style=flat-square&logo=electron&logoColor=9FEAF9" alt="Electron 35" />
    <img src="https://img.shields.io/badge/React-19-1C1B19?style=flat-square&logo=react&logoColor=61DAFB" alt="React 19" />
    <img src="https://img.shields.io/badge/Perpetuals-Bybit%20%7C%20Binance%20%7C%20OKX-D97757?style=flat-square" alt="Bybit | Binance | OKX" />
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
    <th align="center">Train · 3-TF Naked-K & Historical Milestones</th>
    <th align="center">Multi-Exchange · Bybit / Binance / OKX Perpetuals</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/kairos-train-drill.gif" alt="Kairos naked multi-timeframe training" /></td>
    <td align="center"><img src="docs/assets/kairos-settings-exchanges.gif" alt="Multi-exchange futures and read-only API setup" /></td>
  </tr>
</table>

---

## Highlights

- **Watch**: Real-time single, split, or 4-pane synchronized USDT perpetual charts with SMC overlays, drawing tools, and anomaly alerts.
- **Train**: 3-TF (`1h` / `15m` / `5m`) naked-K replay with random/milestone jumps, click-to-set SL/TP, ruler measurement, and realistic taker-fee accounting.
- **Review**: Strict causal cursor replay tied to executed trades, fills, and notes without future bar leakage.
- **Multi-Exchange Read-Only**: Independently select perpetual market feeds and `GET`-only account reconciliation across Bybit, Binance, and OKX. Zero order placement.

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
