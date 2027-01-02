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
    <a href="docs/90-engineering/DESK_UI_ARCHITECTURE.md">UI & JSX</a> ·
    <a href="#download--install">Download</a> ·
    <a href="#quick-start">Quick Start</a>
  </p>
</div>

---

## Preview

<table>
  <tr>
    <th align="center">Watch · TradingView Single-Row Toolbar & Symbol Tabs</th>
    <th align="center">Screener · Tabbed & Paginated Radar / Watchlist / Options</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/preview-watch-toolbar.png" alt="TradingView single-row Watch toolbar and tabs" /></td>
    <td align="center"><img src="docs/assets/preview-watch-screener.png" alt="Tabbed paginated Screener modal" /></td>
  </tr>
  <tr>
    <th align="center">Review · High-Contrast Markers, HUD & Bar Replay</th>
    <th align="center">Stats · Single-Screen Tabbed Overview (No Scroll)</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/preview-review-replay.png" alt="Review replay with high-contrast entry/exit markers" /></td>
    <td align="center"><img src="docs/assets/preview-stats-tabs.png" alt="Single-screen tabbed Stats workspace" /></td>
  </tr>
  <tr>
    <th align="center">Train · Default-Minimized Draggable Quick Order Dock</th>
    <th align="center">Train · Wide 2-Column Paginated Blotter Modal</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/preview-train-dock.png" alt="3-TF Train workspace with minimized quick order pill" /></td>
    <td align="center"><img src="docs/assets/preview-train-blotter.png" alt="2-column paginated paper trading blotter" /></td>
  </tr>
</table>

See [docs/90-engineering/DESK_UI_ARCHITECTURE.md](docs/90-engineering/DESK_UI_ARCHITECTURE.md) for expanded dock screenshots, hotkey tables, and key JSX component patterns.

---

## Highlights

- **Watch**: TradingView-style single-row toolbar (`1m..1d | Leader ☆ | Layout▾ | Layers▾ | Screener | Alerts•`), ergonomic symbol tabs (drag reorder, pin, right-click menu, `Alt+1..9` / `Alt+W` / `Ctrl+Shift+T`), multi-symbol grid, and paginated Screener/Options/Queue modals.
- **Review**: High-contrast Canvas `▲`/`▼`/`◆` entry/exit markers, floating effective-leverage HUD, BTC daily cycle density buckets, and bottom Bar Replay dock.
- **Train**: `1h` / `15m` / `5m` naked-K replay with default-minimized draggable quick-order dock (`TrainQuickOrderDock`), default chart click = Stop Loss with live distance `%`, hotkeys (`1/2/3`, `L/S`, `H/C`, `T/E`, `P/F`, `B/Shift+B`), and wide 2-column paginated blotter.
- **Stats & Display**: Single-screen tabbed Stats workspace (`Equity / Symbols & Recent / R Distribution`) with zero page scroll, monochrome orbital loaders, and crisp Electron `setZoomFactor` scaling (`Ctrl + / - / 0`).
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

Prebuilt **Kairos Desk** packages (with bundled `kairosd` sidecar, GitHub Artifact Attestations, SPDX SBOM, and `SHA256SUMS.txt` checksums) are available on [GitHub Releases](https://github.com/ArchdevilForge/kairos/releases):

| OS | Arch | Package |
| --- | --- | --- |
| Linux | x64 | `.AppImage` / `.tar.gz` |
| macOS | arm64 | `.dmg` / `.zip` |
| Windows | x64 | `.exe` / `.zip` |

### Verify Downloads

Every release installer is signed with keyless GitHub Artifact Attestations (SLSA build provenance and SPDX SBOM). After downloading an installer, verify it on Linux, macOS, or Windows with the [GitHub CLI](https://cli.github.com/):

```bash
# Verify SLSA build provenance
gh attestation verify <installer-file> --owner ArchdevilForge

# Verify SPDX SBOM attestation
gh attestation verify <installer-file> --owner ArchdevilForge --predicate-type https://spdx.dev/Document
```

You can also inspect the attached `kairos-<tag>.spdx.json` SBOM file directly or verify file hashes against `SHA256SUMS.txt`.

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
