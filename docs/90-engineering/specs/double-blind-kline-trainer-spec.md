# Specification: Kairos Double-Blind K-Line Trainer (`kairos-train` / `TrainWorkspace`)

- **Status**: Frozen Design Specification (v1.0)
- **Date**: 2026-11-30
- **Authoritative Alignment**: [KAIROS_DOCTRINE.md](../../10-doctrine/KAIROS_DOCTRINE.md), [LEADER_PULLBACK.md](../../30-playbooks/LEADER_PULLBACK.md), [INDEX.md](../../INDEX.md)
- **Six-Step Trunk Role**: `Learn` 闭环的刻意练习输入源（与 `Observe / Interpret / Select / Decide / Execute` 共用同一套机械引擎，数据以 `mode=training` 与实盘物理隔离）
- **Target Components**: `internal/trainer`, `internal/deskapi`, `internal/decision`, `internal/cycle`, `internal/evaluation`, `internal/cache`, `cmd/kairos-train`, `cmd/kairos-eval`, `desktop/src/views/TrainWorkspace.tsx`, `desktop/src/chart/KairosChart.tsx`

---

## 1. 产品定位与非目标（Design Decisions Freeze）

本规格综合 8 路深度调研与三轮设计访谈拍板，确立以下不可违背的核心立场：

1. **核心训练形态（两阶段融合）**：
   - **Stage A — 极速结构判别（30 秒/题）**：强制在看未来前锁定假设（方向 / 周期 / 理由码 / 结构失效位 / `Pass`），高频训练“管住手 + 结构识别 + 失效位直觉”。
   - **Stage B — 完整持仓战役（可选下钻）**：对任意判别题一键切入 `bar-by-bar` 5m 推进模拟（后台 1m 子 K 线精确消歧撮合），训练持仓纪律、止损不拉大、分批止盈、移动保本与拿住右尾。
2. **教义双轨制**：
   - **默认：Kairos 教义模式** — 物理强制 `Context (1d+4h) → Setup (1h+15m) → Trigger (5m)` 分步解锁，同屏提供匿名大盘广度与基准/相对强弱副图，揭晓时输出人机对照（`CycleMap` + `LeaderPullback` + `BehaviorGate` + `PolicyWave` 机械基线）。
   - **可选：纯裸 K 自由模式** — 不绑定 `leader_pullback_v1`，只强制执行风险纪律（先失效位定仓、不拉大止损、禁免费 Rewind）与全摩擦 R 归因。
3. **铁血双账本（过程分与结果分严格正交）**：
   - 提交后**先结算 Pre-reveal 过程分，再揭晓未来 K 线**。
   - 任一 P0 硬闸门命中 → `ProcessScore = 0` 且**冻结“毒药盈利（TOXIC_WIN）”**（不计入连胜/成长成绩，标红并展示该类违规的历史 `ClusterRobustMean` 负 EV 区间）。
   - 单题聚焦过程反馈；每 **10–20 题 block** 汇总结算一次真实净 R 与四分解 Alpha。
4. **与实盘的关系（高保真镜子，不做硬锁门禁）**：
   - 训练记录全部落 `mode=training`，严禁污染实盘 `synced_trades` 与实盘 `BehaviorGate` 的 cooldown / 24h lock 状态。
   - 在 `kairos-eval` 中支持同口径对比 **Training Alpha vs Live Alpha**。
5. **明确非目标（Explicit Non-Goals）**：
   - 严禁价格上下镜像倒置（Crypto 永续清算与资金费结构不对称，靠真实多空 50/50 分层采样平衡）。
   - 严禁引入 LLM 判方向或生成情绪化“毒舌点评”。
   - 严禁 P&L 排行榜、打卡连击催练 Push、免费 Rewind 撤销重来。
   - 不做爆仓热区、L2 全历史深度、全市场逐笔流（YAGNI）。

---

## 2. 四层严格双盲脱敏与反前视泄漏不变量

### 2.1 四层双盲规范（保留日内相位）

| 层级 | 脱敏对象 | 工程实现 |
|---|---|---|
| **L1 身份盲** | 币名、年份日期、绝对价位、小数精度、成交额量级 | 1) Symbol 替换为 `ASSET-XX`；<br>2) **等比对数重标定**：每题独立采样 `A ~ 10^U(1, 3)`（10–1000，**禁止固定归 100**），`p' = p × (A / p_anchor)`；<br>3) 小数位随 `A` 抖动：`d = clamp(round(log10(A)) - 3 + u, 2, 8)`，`u ∈ {-1, 0, +1}`；<br>4) **虚拟日期 + 保留真实 UTC 日内时钟**：将样本起始日对齐到虚拟周一 `2000-01-03`，保留真实的 UTC `00:00 / 08:00 / 16:00` 资金费率结算与美亚盘相位（可选 ±0/1h 整样本一致抖动）；<br>5) 成交量按滚动分位或等比随机因子缩放，`quote_vol` 同步重标定或置空；<br>6) **严禁价格倒置**：`BlindProfile.Mirror` 恒为 `false`。 |
| **L2 结局盲** | 未来涨跌 + 样本总长度 | 前端**隐藏进度条与剩余 bar 数**；样本可推进窗长在 `[N_min, N_max]` 内随机截断；前端内存严禁持有超出当前可揭晓游标（或未到揭晓阶段的）原始映射信息。 |
| **L3 标签盲** | 有效 Setup vs 垃圾震荡陷阱 | 池内混入具有逼真 HL/LH 与假突破的 Null/WINTER 陷阱样本，真实配比不在单题暴露且每轮动态重采样。 |
| **L4 环境盲** | 牛熊年代指纹 | Anchor 与波动率解耦；UI 提供 **「疑似认出此图」** 标记按钮（标记为 `contaminated=true`，剔出能力评估但不惩罚用户）。 |

### 2.2 零前视不变量与现有仓库 P0 修复（Phase 1 必做）

**核心不变量 $I$**：当游标位于 `cursor_ts = c` 时，服务端返回的任何字段仅能由已收盘 K 线集合决定：
$$O(c) = \{ b \mid b.\text{open\_sec} + b.\text{period\_sec} \le c \}$$

必须顺手修复并消除现有代码的 4 处已知缺陷：
1. **修复 P0 边界前视泄漏**：`internal/deskapi/market.go:277` (`synthesizeSingleBar`) 与 `internal/cache/store.go:536` (`GetKlinesUpToForSource`) 对 open 时间戳误用 `<= cursorTS`，在整点边界会泄露最多 59 秒未来 1m K 线。训练引擎与修正后的回放路径必须严格执行 `open_sec + period_sec <= cursor_ts`。
2. **修复 P1 边界幻影 bar**：`cursor_ts == bucket_open` 时，高周期 forming bar 必须为空（不渲染），严禁拼出“1 根未来 1m 组成的 4h bar”。
3. **修复 P2 左缺口开盘价污染**：合成高周期 bar 时强制校验 `slice[0].open_sec == bucket_open` 且 `len(slice)` 连续，缺头直接丢弃或标 `invalid`（同步修 `internal/evaluation/wave_policy.go:98`）。
4. **补齐 `1h` Cycle TF**：`internal/deskapi/server.go:1213` 目前仅算 `{1d, 4h, 15m, 5m}`，需补齐 `1h` 以完整对齐教义 `Setup (1h+15m)`。
5. **自动化反泄漏门禁单测**：引入 **Sentinel 篡改测试**（将所有 `open + period > c` 的 bar 篡改为 `±1e9`，断言接口响应字节完全一致）与 **前缀单调测试**（`c1 < c2` 时已收盘前缀逐字段相等）。

---

## 3. 永续合约撮合引擎与全摩擦模型（`internal/trainer/sim`）

全部撮合、摩擦与合规计算**唯一真相源在 Go 后端**，严禁在前端 TypeScript 重写第二套数学。

### 3.1 决策与 1m 子 K 线消歧规则

- **决策层**：5m 已收盘 bar。用户下单后，订单进入 `next-bar` 队列，最早在下一根 5m（即其第 1 根 1m 子 bar）生效，**严禁在决策 bar 同根成交**。
- **成交层**：每推进 1 根 5m bar，后端展开对应的 5 根 1m 子 K 线逐分钟结算：
  1. **跳空判定**：若某根 1m 的 `open` 已越过止损/限价，按 `open`（含滑点）成交，不按理想委托价。
  2. **限价单默认 `Cross-1-tick`**：买限价需 `low < limit - 1 tick`、卖限价需 `high > limit + 1 tick` 才成交（避免触价排队乐观偏差）。
  3. **同 1m 双触歧义**：若止损与止盈落在同一根 1m 的 `[low, high]` 内，默认采用 **悲观优先（Stop-First）**，同时在订单流水写入 `ambiguous: true, resolved_by: "stop_first"`，长期输出策略 `ambiguity_rate`。
  4. **分批止盈与移动保本（BE）**：支持 TP1/TP2/TP3 独立子单（同 1m 多档按距入场由近到远触发）；移动保本支持在 TP1 后或手动移至入场价，同时记录 `R_at_BE` 与 `R_if_held` 供复盘对比。

### 3.2 下单面板强制流（把教义 §9 刻成肌肉记忆）

```text
Step 1: 在图上点击/输入「结构失效位 (Invalidation / Stop Price)」  [必填]
Step 2: 选择单笔最大亏损预算 $R（默认取 config，$2–$4 口径）       [必填]
Step 3: 确认方向（Kairos 模式下受 Context 约束）                    [必填]
Step 4: 引擎自动计算并常驻 HUD（杠杆只读，禁止手动输入杠杆）：
        - stop_pct        = |entry - stop| / entry
        - notional        = R / stop_pct
        - implied_lev     = notional / bankroll   (超 5x alt / 10x BTC·ETH 直接拒单)
        - fee_R           = (fee_in + fee_out) / stop_pct   (Binance VIP0: 0.02% / 0.05%)
        - funding_R       = funding_rate / stop_pct         (跨 00/08/16 UTC 实扣)
        - liq_distance    = 逐仓强平距离（基于 markPrice + MMR tier）
```

**下单前硬不变量**：
- `isolated == true`
- `implied_lev <= max_lev(symbol)`
- `liq_distance_pct > 2 * stop_pct`（数学上保证爆仓不可达，强平触发视为引擎自检 bug）
- `stop_pct >= min_stop_pct`（若 `< 0.5%`，HUD 强警示 `fee_R >= 20%`）
- 复用 `internal/evaluation/friction.go:201` (`ComputeFullFrictionNetR`) 计算动态滑点、双边手续费与跨结算资金费。

---

## 4. 铁血双账本评分、归因与 Tilt 诊断

### 4.1 非补偿三层评分模型（废弃 `stats.go:575` 可补偿标量）

```text
Layer 1: P0 硬闸门（布尔，任一命中 → ProcessScore = 0 且 ResultReward 冻结）
Layer 2: ProcessScore（0–100，6 个子分加权；拆分为 Pre-reveal 先锁 + Post-reveal 修正）
Layer 3: OutcomeScore（全摩擦净 NetR，独立账本，每 10–20 题汇总结算）
```

**P0 硬闸门清单**（复用 `internal/decision/behavior_gate.go:247` + 新增）：
1. `GATE_NO_VALID_TICKET`（跳过 Context→Setup→Trigger 顺序）
2. `GATE_NO_STOP` / `GATE_NO_STOP_BASIS`（无止损或无失效依据）
3. `GATE_RISK_TOO_LARGE` / `GATE_LEVERAGE_EXCEEDED`
4. `GATE_COUNTER_CYCLE`（Kairos 模式下逆势开仓且未走合规 Counter-Trend C 级路径）
5. **`GATE_STOP_WIDENED`（新增）**：持仓期任意时刻 `risk_t = sgn·(entry - stop_t) > 1.05 · risk_0`（向扩大亏损方向拉大止损 = 扛单，直接 P0；向盈利方向收紧/移保本合规并加分）。

**6 个过程子分**：
- `S_seq` (20%)：顺序与 Context/Setup 逻辑自洽
- `S_stop` (25%)：止损落在合理结构区间（`0.3·ATR15m ≤ |entry-stop| ≤ 2.0·ATR15m` 且未拉大）
- `S_size` (15%)：符合 R 预算且 ≤ 个人近 10 局中位数 `1.5×`
- `S_exit` (20%)：直接调用 `AuditExit`（`behavior_gate.go:548`）矩阵（保护性止损 = 1.0，合规离场 = 1.0，早平建议 = 0.7，真 churn = 0）
- `S_patience` (10%)：**护手优先防守得分**
  - Pass 掉烂行情（机械基线 `NetR ≤ -0.5R` 或 `StopHitFirst`）：`+1.0`
  - Pass 掉无优势行情（`-0.5R < NetR < +0.3R`）：`+0.5`
  - Pass 掉大行情（`NetR ≥ +1.5R` 且过程完整）：**单次不扣过程分**（记入反事实 `FearIndex` / `AversionBias`）；仅当**连续 ≥3 次放弃完整 A 级机会**（`PASS_PARALYSIS`）才扣过程分
- `S_review` (10%)：揭晓后完成复盘确认再进入下一题

### 4.2 四象限激励与人机对照

| 象限 | 条件 | 系统行为 |
|---|---|---|
| `CLEAN_WIN` | `Process ≥ 70` 且 `NetR > 0` | 计入有效成绩与合规连胜 |
| `RIGHTEOUS_LOSS` | `Process ≥ 70` 且 `NetR ≤ 0` | **明确正反馈**（保护性止损不扣反加，标明“设计内正常止损”） |
| `TOXIC_WIN` | `Process < 70` 或 P0 命中，且 `NetR > 0` | **红灯警告 + 冻结该笔盈利不计入成绩** + 用 `ClusterRobustMean` 展示同类违规的历史负 EV 95% CI |
| `FATAL_LOSS` | 坏过程 + 亏损 | 同违规码累计 3 次触发对应弱点专项强化题包 |

**人机对照（Kairos 模式揭晓层）**：
- 揭晓时展示机器 `CycleMap`（含证据码 + 预热 hysteresis）、`LegacyClimate`（明确标 `display only`）、`LeaderPullback` Grade/HardFailures（区分 `doctrine_fail` 与历史不可测的 `data_missing` 如 spread）、`PolicyWave` 机械基线结果。
- 追踪三类核心研究指标（**禁止以“猜对机器率”为主 KPI**）：① 按 `hard_failure` 分组的人机分歧率；② 机器漏报率（机器判 D 但机械基线达标 → 反向产出 `docs/40-research/hypotheses/` 假设）；③ `no_trade` 正确弃权率。

### 4.3 四分解正交归因与六维雷达

直接复用 `internal/evaluation/attribution.go:205`（保留 `round3` 量化与残差 ≡ 0.000R 断言）：
$$\text{NetR}_{\text{drill}} = \text{PoolMean}_{\text{mech}} + \text{SelectionAlpha} + \text{TimingAlpha} + \text{ManagementAlpha}$$

**六维能力雷达**（带样本硬闸门 `n_drills ≥ 20` 且 `n_distinct_waves ≥ 8`、`50 + 50·tanh(x/s)` 有界映射、`ClusterRobustMean` 95% 置信灰带、4 周平台期护栏）：
1. 周期判别力（Context 命中率 + Confidence ECE/Brier）
2. 过滤/管住手（`no_trade` 正确弃权率 + 反向 churn）
3. 入场择时力（`TimingAlpha` + `EntryQuality` + `ChasePenalty`）
4. 止损纪律（止损合规率 + 零拉大止损率）
5. 持盈拿单力（`ManagementAlpha` + MFE `Capture` + `RightTailTrunc` 右尾截断率 + `BESqueeze`）
6. 抗 Tilt 情绪稳定度

### 4.4 训练期 Tilt 检测（最高二级强介入，不设 30 分钟硬锁）

监控行为节奏遥测：步进加速（决策时长跌破会话中位数 50%）、Context 页停留 `< 2s`、连续跳过复盘 ≥2 次、连亏后零 Pass 连续强开 ≥3 局、仓位升级 ≥1.5×、30min 内反手。
- **Level 1（`TiltIndex 0.4–0.6`）**：顶部内联冷静横幅 + 快捷单选「计划内 / 反应性」。
- **Level 2（`TiltIndex ≥ 0.6`）**：强制 **60 秒冷静倒计时** + 必须完成上一局复盘 + 未来 5 局 R 预算锁定在个人中位数。全部介入事件落库以检验介入有效性。

---

## 5. 离线题库构建、自动打标与自适应调度

### 5.1 存储与离线数据包（`cmd/kairos-train seed`）

- **唯一历史真相源**：**Binance Vision** (`data.binance.vision/data/futures/um/monthly/klines/` + `markPriceKlines` + `fundingRate`)。
  - **精选 30–50 个币种 × 2–3 年**：包含 BTC/ETH、主流山寨、高波动热点币，以及 **已退市死币（`FTTUSDT`、`LUNAUSDT` 等）**，根除幸存者偏差。
- **紧凑存储格式**：主数据集存放在 `~/.local/share/kairos/train-packs/<pack-id>/`，采用 **zstd 压缩列式/分块文件（或 Parquet+Zstd）+ `manifest.json`（含 SHA-256 与版本）**。30 币 × 3 年 5m 仅约 **240–320 MB**（比 SQLite 小 5.6×）；`1m` 子 K 线仅针对挖掘出的候选切片窗按需抽取打包。
- **训练状态落库**：在现有 `~/.local/share/kairos/kairos.db` 新增 `trainer_sessions`、`trainer_attempts`、`trainer_orders`、`trainer_skill_state` 四张独立表，与实盘表完全隔离；画线使用 `TRAIN:<session_id>` 命名空间。

### 5.2 两遍自动挖掘打标 & 样本配比

对离线包跑因果特征扫描（复用 `BuildCausalSeasonTimeline`、`detectPhase`、`RollingZScore`、`ComputeOutcome` 同时计算 `LongR` 与 `ShortR`）：

| 题桶 | 占比 | 判定标准 | 训练目标 |
|---|---|---|---|
| 死鱼 / 垃圾震荡（WINTER 陷阱） | **35%** | `max(|LongR|, |ShortR|) < 0.5R` 或 `WINTER` 低效震荡 | 练“管住手”一等公民 Pass |
| 单边主升 / 主跌（SUMMER） | **20%** | 顺势 `NetR ≥ 1.5R` | 练方向顺势与持盈 |
| 真突破 / 龙头回踩 | **15%** | 匹配 `leader_pullback` / `SetupPoint1-2` | 练 Kairos 核心 Playbook |
| 假突破 / 扫止损诱多诱空 | **15%** | 破位后 k 根内收回 + 反向走势 | 练识别陷阱与防追高 |
| 极端插针 / 爆仓级联 | **10%** | 极端影线/高 ATR 突发 | 练不可控风险回避 |
| **自有实盘脱敏探针** | **5%** | 从 `synced_trades` / `trading-journal.jsonl` 切窗脱敏（每笔生成 3 变体防认出） | 盲测自己真实亏钱场景 |

### 5.3 自适应抽样与防背答案

- **维度级 Glicko-2**：维护 8–12 个能力维度（复用 `SetupPoint` / `SeasonRegime` / `WARN_*` 枚举），含 `Rating` 与不确定度 `RD`。
- **题族级 FSRS-6**（`desired_retention = 0.9`）：错题按**错误模式家族**排期，复习时抽同家族未见标的/年份样本，叠加 **14 天窗口哈希去重 + 窗口起止 ±3~20 根重切 + 重新生成脱敏缩放因子**，彻底杜绝背图。

---

## 6. 桌面端 UI 架构与键盘流设计（`TrainWorkspace`）

### 6.1 紧凑三栏主屏布局

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ TopStatusBar: [Watch] [Review] [Stats] [Train (双盲训练)]   Mode: Kairos|裸K │
├────────────────────────────────────────────────────────────────────────────┤
│ 匿名基准带 (仅 Kairos 模式，固定 72px 高):                                   │
│  [市场广度 Up/Down 条]  [匿名基准曲线 X + RS 相对强弱迷你副图]  [UTC 14:25]  │
├────────────────────────────────────────────────────────┬───────────────────┤
│ 主画布 (KairosChart + syncCharts):                      │ 右侧决策面板 320px │
│                                                        │ ───────────────── │
│  [Stage 1 Context]: 1d + 4h 双图联动                    │ ① Context 快捷选   │
│      ↓ 提交 Context 后物理解锁                          │ ② Setup 相对强弱   │
│  [Stage 2/3 Setup+Trigger]: 1h / 15m / 5m 三图联动      │ ③ Trigger 失效位   │
│  (未解锁周期 DOM 层不渲染；支持 1-5 快捷键放大单图)      │ ④ $R 预算 + HUD   │
│                                                        │   fee_R / liq_dist│
│  [揭晓态]: 叠加 ticketPrimitive + 人机对照抽屉          │ [Pass][Long][Short]│
│           + 底部「一键下钻：跑完整 5m 持仓战役」         │ [疑似认出]         │
└────────────────────────────────────────────────────────┴───────────────────┘
```

### 6.2 零废话键盘流快捷键

- `1`–`5`：切换/聚焦已解锁周期（`1d/4h/1h/15m/5m`）
- `Q / W / E`：快速选定 Context/方向（上行 / 中性震荡 / 下行）
- `P`：提交 `Pass`（弹出快捷理由码数字键 `1–6` 秒确认）
- `L` / `S`：进入做多 / 做空失效位点图模式（单击图表直接定止损价，实时计算仓位与 `fee_R`）
- `Enter`：锁定当前 Stage / 提交决策
- `Space` / `→`（战役模式）：推进下一根 5m bar（严禁 `←` 免费回退）
- `B`（战役模式）：移保本；`T`：分批止盈；`X`：市价全平

### 6.3 前端组件最小侵入改动

- [KairosChart.tsx](../../../desktop/src/chart/KairosChart.tsx)：新增 `tickFormatterOverride`、`timeFormatterOverride`、`priceFormatterOverride` 与 `disableAutoShiftRight` 四个可选 prop；训练模式下数组只 append 不 trim 头部，保持 `canIncrementalUpdate` 零卡顿。
- [TopStatusBar.tsx](../../../desktop/src/components/TopStatusBar.tsx) & [App.tsx](../../../desktop/src/App.tsx)：挂载 `'train'` 一级 Tab（视觉主题带明显 `TRAINING SANDBOX` 标识，防止与实盘混淆）。

---

## 7. API 契约（挂在 `cmd/kairosd` 的 `internal/deskapi`）

| 端点 | 方法 | 职责 |
|---|---|---|
| `/api/v1/train/packs` | `GET` | 列出本地已构建的离线题库包与样本分桶统计 |
| `/api/v1/train/session` | `POST` | 创建训练会话（指定模式 `kairos|naked`、题库包、专项池、batch 大小） |
| `/api/v1/train/next` | `POST` | 按 Glicko-2 + FSRS-6 抽取下一题，仅返回 **Stage 1（1d+4h+基准带）脱敏载荷**（严禁携带真实 symbol/未来 bar） |
| `/api/v1/train/stage` | `POST` | 提交 Stage 1/2 事前假设，校验通过后解锁并返回下一周期脱敏切片 |
| `/api/v1/train/commit` | `POST` | 锁定最终决策（`Pass/Long/Short` + 失效位 + 理由码 + confidence），**立即返回 Pre-reveal 过程分与 P0 检查结果** |
| `/api/v1/train/reveal` | `POST` | 揭晓未来走势、人机对照（CycleMap/Playbook/PolicyWave）与单题过程复盘（隐藏单题净 R 直至 block 末，或按配置展示） |
| `/api/v1/train/campaign/start` | `POST` | 对当前题切入 Stage B 完整 `bar-by-bar` 持仓战役 |
| `/api/v1/train/campaign/step` | `POST` | 推进 5m bar（前端本地推进渲染；下单/改止损/移保本/分批/平仓走 Go 后端 1m 消歧撮合） |
| `/api/v1/train/block/summary` | `GET` | 每 10–20 题汇总：净 R 权益曲线、四象限分布、毒药盈利清单、四分解 Alpha |
| `/api/v1/train/diagnostics` | `GET` | 六维雷达（含 95% CI 与样本闸门）、瓶颈处方、Tilt 历史日志 |

---

## 8. 三期开发路线图与验收标准

### Phase 1：底座修复 + 离线题库 + 极速判别闭环（可立刻高强度练盘）
- **前置修复**：修 `market.go:277` / `store.go:536` / `wave_policy.go:98` 的 P0-P2 前视与缺口缺陷；补 `1h` Cycle TF；写入 Sentinel 篡改单测。
- **离线题库工具（`cmd/kairos-train seed`）**：支持拉取 Binance Vision 月度 UM 永续 5m/1m/funding/markPrice（含 FTT/LUNA 退市币）、压缩打包、两遍自动打标分桶，以及混入本地脱敏 `synced_trades`。
- **Go 核心引擎（`internal/trainer`）**：四层脱敏管线、Stage 1→2→3 物理分步解锁 API、铁血双账本（Pre-reveal 过程分 + P0 闸门 + 护手优先 Pass 评分 + 毒药盈利冻结）、人机对照（预热 hysteresis + `data_missing` 分类）。
- **前端 `TrainWorkspace` v1**：紧凑三栏主屏 + 匿名基准带 + `KairosChart` 脱敏适配 + 全键盘极速判别流 + 每 10/20 题 Block 汇总。
- **Phase 1 验收**：Sentinel 反泄漏单测 100% 通过；`assert_blind_payload_clean` 校验无真实 symbol/真实时间/未来 bar 泄露；能在 10 分钟内流畅刷完 1 组 20 题（Kairos 模式与裸 K 模式均可跑通）。

### Phase 2：完整 `bar-by-bar` 持仓战役 + 1m 消歧撮合 + Tilt 介入
- **1m 子 K 线撮合引擎（`internal/trainer/sim`）**：5m 推进 + 1m 逐分钟消歧（跳空/Cross-1-tick 限价/Stop-First 悲观兜底 + `ambiguity_rate`）、强制「失效位→$R→只读杠杆」面板、全摩擦（VIP0 费率/波动滑点/8h funding/mark price 强平断言）、分批止盈/移保本、`GATE_STOP_WIDENED` 持仓拉大止损 P0 检测。
- **前端战役模式**：从判别题一键下钻，支持 `Space/→` 零延迟推图、图上拖拽/点击设止损目标、常驻 `fee_R`/`funding_R` HUD。
- **Tilt 检测引擎**：步进速度/跳过复盘/连亏零 Pass 遥测 + 迟滞 `TiltIndex` + Level 1 横幅 / Level 2 强制 60 秒冷静冷却。
- **Phase 2 验收**：单测覆盖 1m 双触歧义、跳空穿损、拉大止损 P0 触发、强平前置拦截；与 `ComputeFullFrictionNetR` 数值零偏差。

### Phase 3：自适应调度 + 成长诊断雷达 + `kairos-eval` 同口径对照
- **自适应题库引擎**：维度级 Glicko-2（8–12 维）+ 题族级 FSRS-6（`desired_retention=0.9` + 14 天去重 + 窗口重切）+ 专项弱点地狱池（假突破池 / 震荡纯 Pass 池 / 亏后报复诱导池）。
- **诊断与归因视图**：四分解正交归因（断言残差 ≡ 0.000R）、六维能力雷达（`n ≥ 20 & waves ≥ 8` 样本闸门 + 95% 置信灰带 + 4 周平台期护栏）、单一瓶颈与处方输出、Calibration ECE 曲线。
- **`kairos-eval` 打通**：支持 `kairos-eval train --compare-live`，在严格隔离前提下并排对比训练期与实盘的 `SelectionAlpha / TimingAlpha / ManagementAlpha` 及 `BehaviorGate` 合规趋势；支持 `kairos-train` 无头批量验证。
- **Phase 3 验收**：4 周训练效果可被客观量化验收（Process adherence ≥ 85%、Off-plan ≤ 10%、ECE 下降、同 setup MAE 下降而 MFE 不降）。
