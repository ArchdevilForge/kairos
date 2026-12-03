<div align="center">

[English](README.md) | **中文**

# Kairos

**专注 Crypto 短线永续合约的一站式看盘与推演终端。**

支持在 **Bybit**、**币安**、**OKX** 之间自由切换永续合约行情源与只读对账，集成多周期裸 K 盲测训练与零前视复盘。

</div>

---

## 界面预览

![Kairos Desk 界面概览](docs/assets/kairos-desk-overview.gif)

| 训练 · 三周期裸 K 与历史节点推演 | 多交易所 · Bybit / 币安 / OKX 合约配置 |
| :---: | :---: |
| ![三周期裸K模拟训练](docs/assets/kairos-train-drill.gif) | ![三所行情源与只读API切换](docs/assets/kairos-settings-exchanges.gif) |

- **看盘**：实时单图、双图与四宫格多周期联动，内置 SMC 结构标注、尺子/画线工具与异动提示。
- **训练**：`1h / 15m / 5m` 三周期裸 K 盲测，支持随机币种/时间跳转、历史节点代入、点图设止损止盈与真实吃单手续费模拟。
- **复盘**：严格零前视游标回放，完整还原实盘/模拟成交点位、持仓区间与笔记标注。
- **多所只读**：行情数据源与只读账户对账均可独立在 Bybit / Binance / OKX 间切换，仅接入 USDT 永续合约，绝不触发自动下单。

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
