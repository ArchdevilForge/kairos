<div align="center">

**English** | [中文](README.zh-CN.md)

# Kairos

**An all-in-one charting terminal for short-term crypto perpetuals.**

Switch live USDT perpetual feeds across **Bybit**, **Binance**, and **OKX**, drill naked multi-timeframe price action against historical milestones, and review real fills with zero lookahead.

</div>

---

## Preview

![Kairos Desk overview](docs/assets/kairos-desk-overview.gif)

| Train · 3-TF Naked-K & Historical Milestones | Multi-Exchange · Bybit / Binance / OKX |
| :---: | :---: |
| ![Kairos naked multi-timeframe training](docs/assets/kairos-train-drill.gif) | ![Multi-exchange futures & read-only API setup](docs/assets/kairos-settings-exchanges.gif) |

- **Watch**: Real-time single, split, or 4-pane synchronized perpetual charts with SMC overlays, drawing tools, and anomaly alerts.
- **Train**: 3-TF (`1h` / `15m` / `5m`) naked-K replay with random/milestone jumps, click-to-set SL/TP, ruler measurement, and realistic fee accounting.
- **Review**: Causal cursor replay tied to executed trades, fills, and behavioral notes without future bar leakage.
- **Multi-Exchange Read-Only**: Independently pick market feed and read-only (`GET`-only) perpetual account reconciliation across Bybit, Binance, and OKX.

---

## Download & Install

Prebuilt **Kairos Desk** binaries (with bundled `kairosd` sidecar and `SHA256SUMS.txt`) are published on [GitHub Releases](https://github.com/ArchdevilForge/kairos/releases):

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

Launching the desktop app starts `./kairosd` automatically and reads `config/config.yaml` or `~/.config/kairos/config.yaml` ([config/config.yaml.example](config/config.yaml.example)). Read-only API credentials are stored locally in `~/.config/kairos/secrets.env` (`0600`) — Kairos never places orders.

---

License: [MIT](LICENSE)
