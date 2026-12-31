# Kairos Desk UI Architecture (v0.6.0)

本文记录当前 Kairos Desk 的布局规范、关键组件 JSX 用法与实拍界面截图。全站遵循三个硬约束：

1. **零侧边栏**：所有辅助面板（选币、异动队列、交易员叠加、账本、设置、事件节点）统一走 Portal 弹窗（`ModalShell`）或悬浮拖窗，避免挤压 K 线画布。
2. **TradingView 式单行收敛**：顶部只保留一条无框单行工具栏，次级视图开关收进 `ToolbarDropdown`；回放控制统一沉底至 `38px` Bar Replay 栏。
3. **无大滚动条**：弹窗与统计页优先采用宽屏左右分栏、下划线标签页和 `PaginationBar` 分页替代长列表下拉滚动。

---

## 1. 页面布局与最新截图

### 看盘页（`WatchWorkspace`）

单行无框工具栏（`1m..1d | 真龙头 ☆ | 单图▾ | 叠加▾ | 选币/自选 | 异动• | OHLC | SMC`）+ 顶部币种标签栏（`WatchSymbolTabs`，支持拖动排序、固定标签、右键菜单、`Alt+1..9` / `Alt+W` / `Ctrl+Shift+T` 与最近关闭恢复）。

![Watch single-row toolbar](../assets/preview-watch-toolbar.png)

选币雷达弹窗（`WatchScreenerPanel`）拆为 `筛选雷达 / 自选监控 / 期权波动` 三个下划线标签，并按每页 `6`/`7` 条分页，零滚动条。

![Watch Screener modal](../assets/preview-watch-screener.png)

### 复盘页（`ReviewWorkspace`）

顶部单行上下文条 + 无框工具栏（`单笔 / 全部交割(N)`、`战役/曲线`、`显示•▾`），画布内叠加高对比度 `▲`/`▼`/`◆` 入出场节点与右上悬浮账户 HUD，底部 Bar Replay 栏支持播放段/跳入场/步进与倍速。

![Review replay layout](../assets/preview-review-replay.png)

### 训练页（`TrainWorkspace`）

顶部收敛为单行无框控制条（`自由缩放 / 同步缩放 / 实盘交割` 收入 `视图 ▾`），底部对齐复盘页 `38px` 回放栏。图表右下默认挂载 **单行最小化可拖拽浮窗**（`TrainQuickOrderDock`，`182×34px`），点开后可快选份数、改杠杆/保证金、默认点图直接设止损并显示距市价 `%`。

| 默认最小化单行浮窗（`182×34px`） | 展开拖拽态（持仓 + 保本/减半/平仓） |
| --- | --- |
| ![Train default collapsed dock](../assets/preview-train-dock.png) | ![Train expanded dock](../assets/preview-train-dock-open.png) |

模拟交易完整账本弹窗由窄单栏升级为 `size="xl"` 左右双栏，左栏账户与下单/持仓一屏铺开，右栏成交记录按每页 `7` 条分页。

![Train 2-column blotter](../assets/preview-train-blotter.png)

### 统计页（`StatsWorkspace`）

整页无纵向滚动条，顶部 KPI 栏下方以 `资金曲线 / 分品种与记录 / R 倍数分布` 三个下划线标签切换，表格均按每页 `6` 条分页。

![Stats single-screen tabs](../assets/preview-stats-tabs.png)

---

## 2. 核心 JSX 结构

### 2.1 统一悬浮下拉菜单（`ToolbarDropdown`）

```tsx
<ToolbarDropdown
  label={locale === 'zh' ? '叠加' : 'Layers'}
  icon={<Layers className="h-3.5 w-3.5" />}
  activeDot={traderOverlayEnabled || eventsPanelOpen}
  items={[
    {
      id: 'traders',
      label: t('watch.traders.btn'),
      icon: <Users className="h-3.5 w-3.5" />,
      active: traderOverlayEnabled,
      meta: traderOverlayCount > 0 ? traderOverlayCount : undefined,
      onSelect: () => {
        setTraderOverlayEnabled(!traderOverlayEnabled);
        setTraderPanelOpen(true);
      },
    },
    {
      id: 'events',
      label: t('watch.events.btn'),
      icon: <Bookmark className="h-3.5 w-3.5" />,
      active: eventsPanelOpen,
      onSelect: () => setEventsPanelOpen((v) => !v),
    },
  ]}
/>
```

### 2.2 可拖拽快捷下单浮窗（`TrainQuickOrderDock`）

默认折叠为单行操作条（`localStorage.getItem('kairos.train.quickDock.collapsed') !== '0'`），拖拽通过 `window` 级 `pointermove` / `pointerup` 监听并限制在图表容器边界内。

```tsx
<TrainQuickOrderDock
  markPrice={markPrice}
  selectedTranches={selectedTranches}
  marginText={marginText}
  leverage={leverage}
  notional={orderValidation.notional}
  slInput={slInput}
  tpInput={tpInput}
  slDistPct={slTpDistance.slDistPct}
  slIsWide={slTpDistance.slIsWide}
  slEstPnlUsd={slTpDistance.slEstPnlUsd}
  pickTarget={pickTarget}
  drawModeActive={sharedDrawMode !== 'none'}
  position={positionSummary}
  onSelectTranche={handleSelectTranche}
  onOpenPosition={openPaperPosition}
  onCloseHalf={() => closePartialPosition(0.5)}
  onCloseAll={handleCloseAll}
  onSetBreakevenSl={handleSetBreakevenSl}
  onTogglePickTarget={togglePickMode}
  onOpenBlotter={() => setBlotterOpen(true)}
/>
```

### 2.3 双栏无滚动弹窗 + 统一分页（`ModalShell` + `PaginationBar`）

```tsx
<ModalShell
  onClose={() => setBlotterOpen(false)}
  title={t('train.panelTitle')}
  icon={<Wallet className="h-3.5 w-3.5" />}
  size="xl"
  bodyClassName="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:grid-cols-[1.08fr_1fr]"
  bodyStyle={{ backgroundColor: 'var(--bg-canvas)' }}
>
  <div className="flex min-h-0 flex-col space-y-2 overflow-hidden px-5 py-2.5 md:border-r">
    {/* Account KPI + Order / Position Ticket */}
  </div>
  <div className="flex min-h-0 flex-col overflow-hidden">
    {/* 7 items per page */}
    <PaginationBar
      page={safePage}
      pageSize={7}
      totalItems={trades.length}
      onChangePage={setTradeLogPage}
    />
  </div>
</ModalShell>
```

### 2.4 统计页单屏标签切换（`StatsWorkspace`）

```tsx
<div className="flex h-full w-full flex-col overflow-hidden">
  <div className="mx-auto flex min-h-0 w-full max-w-[1120px] flex-1 flex-col gap-4 px-4 py-4 sm:px-8 sm:py-5">
    {/* Header + 4-col KPI Band */}
    {/* Underline Tabs: overview | breakdown | rdist */}
    {statsTab === 'overview' ? <EquityCurve points={stats.equity_curve ?? []} height={openPositions.length > 0 ? 220 : 320} /> : null}
    {statsTab === 'breakdown' ? (
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-8 overflow-hidden lg:grid-cols-5 lg:gap-10">
        {/* bySymbol + recentRecords, each paginated with pageSize={6} */}
      </div>
    ) : null}
    {statsTab === 'rdist' ? <section className="kairos-contain-panel flex min-h-0 flex-1 flex-col overflow-hidden" /> : null}
  </div>
</div>
```

---

## 3. 快捷键（训练页）

| 按键 | 作用 |
| --- | --- |
| `1` / `2` / `3` | 快选 1 / 2 / 3 份仓位（空仓生效） |
| `L` / `S` | 开多 / 开空（空仓生效） |
| `H` / `C` | 减仓 50% / 全部平仓（持仓生效） |
| `T` / `E` | 切换止盈点选（后自动回切止损） / 移至保本止损 |
| `P` / `F` | 播放暂停 / 快进至止盈止损 |
| `B` / `Shift+B` | 展开或收起快捷浮窗 / 打开完整账本弹窗 |
| `Space` / `→` / `R` | `+1` 根 / `+stepBars` 根 / 随机训练 |

---

## 4. 组件索引

- [ToolbarDropdown.tsx](../../desktop/src/components/ToolbarDropdown.tsx)：Portal 悬浮菜单，支持激活圆点与 `Esc` 关闭。
- [TrainQuickOrderDock.tsx](../../desktop/src/components/TrainQuickOrderDock.tsx)：默认最小化、可拖拽记忆位置的快捷下单条。
- [ModalShell.tsx](../../desktop/src/components/ModalShell.tsx)：全站唯一 Portal 弹窗壳（`sm / md / lg / xl` + 全局 `modalScale`）。
- [PaginationBar.tsx](../../desktop/src/components/PaginationBar.tsx)：无框分页控件，仅多页时显示。
- [displayPrefs.ts](../../desktop/src/utils/displayPrefs.ts)：`uiScale`（经 Electron `kairos:set-zoom` 矢量缩放）、`modalScale`、`chartFontSize`、`showChartGrid`、`reducedMotion`。
- [Skeleton.tsx](../../desktop/src/components/Skeleton.tsx)：单色轨道加载环与中性进度条。
