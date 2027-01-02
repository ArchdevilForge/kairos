import type { Bar, TraderDelivery } from '../types/kairos';
import { computeDeliveryPositionSize, toEpochSec } from './deliveryStudy';

export type ReviewPhaseFilter = 'all' | 'phase1';

const CAMPAIGN_GAP_SEC = 48 * 3600;
const BITLANGLANG_PHASE1_END_SEC = 1667088000; // 2022-10-30T00:00:00Z (covers 2022-05-24 ~ 2022-10-29)
const BITLANGLANG_DEFAULT_START_USD = 956;

export interface ReviewCampaign {
  id: string;
  symbol: string;
  traderId: string;
  startSec: number;
  endSec: number;
  trades: TraderDelivery[];
  tradeCount: number;
  wins: number;
  losses: number;
  winRate: number;
  netPnl: number;
  maxMargin: number;
  maxLeverage: number;
  shortScalpCount: number;
  retryAfterLossCount: number;
  sameDirRetryCount: number;
  flipDirRetryCount: number;
  firstTradeId: string;
}

export interface TimelineEvent {
  id: string;
  tradeId: string;
  symbol: string;
  side: 'long' | 'short';
  kind: 'open' | 'tp' | 'sl' | 'close';
  timeSec: number;
  price: number;
  leverage: number;
  notionalUsd: number | null;
  marginUsd: number | null;
  realizedPnl: number | null;
  roiPct: number | null;
  runningEquity: number;
}

export interface EquityPoint {
  timeSec: number;
  equity: number;
  cumPnl: number;
  tradeId: string;
  symbol: string;
}

export interface GrayZoneStats {
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  netPnl: number;
  startCapital: number;
  endEquity: number;
  multiple: number;
  maxDrawdownPct: number;
  maxDdPeakSec: number;
  maxDdTroughSec: number;
  shortScalpCount: number;
  shortScalpPnl: number;
  swingCount: number;
  swingPnl: number;
  sameDirRetryCount: number;
  sameDirRetryPnl: number;
  flipDirRetryCount: number;
  flipDirRetryPnl: number;
  avgNominalLev: number;
  medianEffectiveLev: number;
  maxEffectiveLev: number;
  equityPoints: EquityPoint[];
}

export interface CursorAccountSnapshot {
  equity: number;
  realizedCumPnl: number;
  unrealizedPnl: number;
  multiple: number;
  openNotional: number;
  openMargin: number;
  effectiveLeverage: number;
  maxNominalLeverage: number;
  openCount: number;
  closedCount: number;
  wins: number;
  losses: number;
  primaryOpen: {
    symbol: string;
    side: 'long' | 'short';
    entryPrice: number;
    leverage: number;
    notionalUsd: number;
    openSec: number;
    pnlUsd: number;
  } | null;
  lastClosed: {
    symbol: string;
    side: 'long' | 'short';
    entryPrice: number;
    exitPrice: number;
    openSec: number;
    closeSec: number;
    realizedPnl: number;
    roiPct: number;
  } | null;
  recentEvents: TimelineEvent[];
}

export interface DailyAnchorSnapshot {
  closes: number[];
  ema20: number[];
  lastClose: number;
  lastEma20: number | null;
  rsi14: number | null;
  aboveEma20: boolean | null;
  highPrice: number;
  lowPrice: number;
}

export type BtcMarketRegime = 'bull' | 'bear' | 'range';
export type BtcSentimentCycle = 'ice' | 'winter' | 'autumn' | 'summer' | 'spring' | 'chop';

export interface BtcCycleSnapshot {
  regime: BtcMarketRegime;
  sentiment: BtcSentimentCycle;
  btc30dPct: number;
  rsi14: number | null;
}

export interface ReviewDensityBucket {
  key: string;
  label: string;
  startSec: number;
  endSec: number;
  tradeCount: number;
  wins: number;
  losses: number;
  netPnl: number;
  topSymbol: string;
  topSymbolCount: number;
  firstTradeId: string;
  cycle: BtcCycleSnapshot | null;
}

export function isBitlanglangTrader(
  traderId: string | null | undefined,
  deliveries: readonly TraderDelivery[],
): boolean {
  if (traderId && traderId.toLowerCase().includes('bitlanglang')) return true;
  return deliveries.some((d) => d.trader_id.toLowerCase().includes('bitlanglang'));
}

export function defaultStartCapital(
  traderId: string | null | undefined,
  deliveries: readonly TraderDelivery[],
): number {
  if (isBitlanglangTrader(traderId, deliveries)) return BITLANGLANG_DEFAULT_START_USD;
  const margins: number[] = [];
  for (const d of deliveries) {
    const pos = computeDeliveryPositionSize(d);
    if (pos.marginUsd != null && pos.marginUsd > 0) margins.push(pos.marginUsd);
  }
  if (margins.length === 0) return 10000;
  margins.sort((a, b) => a - b);
  const med = margins[Math.floor(margins.length / 2)];
  return Math.max(100, Math.round(med * 3));
}

export function filterDeliveriesByPhase(
  deliveries: readonly TraderDelivery[],
  phase: ReviewPhaseFilter,
  traderId: string | null | undefined,
): TraderDelivery[] {
  if (phase === 'all' || deliveries.length === 0) return deliveries as TraderDelivery[];
  if (isBitlanglangTrader(traderId, deliveries)) {
    return deliveries.filter((d) => {
      const open = toEpochSec(d.open_time);
      return open > 0 && open <= BITLANGLANG_PHASE1_END_SEC;
    });
  }
  let minOpen = Infinity;
  for (const d of deliveries) {
    const o = toEpochSec(d.open_time);
    if (o > 0 && o < minOpen) minOpen = o;
  }
  if (!Number.isFinite(minOpen)) return deliveries as TraderDelivery[];
  const cutoff = minOpen + 150 * 86400;
  return deliveries.filter((d) => {
    const o = toEpochSec(d.open_time);
    return o > 0 && o <= cutoff;
  });
}

function isSameBaseSymbol(a: string, b: string): boolean {
  const norm = (s: string) =>
    s
      .toUpperCase()
      .replace(/\/USDT(:USDT)?$/i, '')
      .replace(/:USDT$/i, '');
  return norm(a) === norm(b);
}

/**
 * Groups consecutive deliveries on the same symbol separated by <= 48h into
 * campaign episodes for video-style multi-trade playback.
 */
export function buildReviewCampaigns(deliveries: readonly TraderDelivery[]): ReviewCampaign[] {
  if (deliveries.length === 0) return [];
  const sorted = [...deliveries].sort((a, b) => toEpochSec(a.open_time) - toEpochSec(b.open_time));
  const lastBySym = new Map<string, ReviewCampaign>();
  const campaigns: ReviewCampaign[] = [];

  for (const d of sorted) {
    const openSec = toEpochSec(d.open_time);
    const closeSec = toEpochSec(d.close_time);
    if (openSec <= 0) continue;
    const endSec = closeSec >= openSec ? closeSec : openSec;
    const symKey = d.symbol
      .toUpperCase()
      .replace(/\/USDT(:USDT)?$/i, '')
      .replace(/:USDT$/i, '');
    const prev = lastBySym.get(symKey);

    if (prev && openSec - prev.endSec <= CAMPAIGN_GAP_SEC) {
      prev.trades.push(d);
      prev.endSec = Math.max(prev.endSec, endSec);
    } else {
      const created: ReviewCampaign = {
        id: `camp-${symKey}-${openSec}-${d.id}`,
        symbol: d.symbol,
        traderId: d.trader_id,
        startSec: openSec,
        endSec,
        trades: [d],
        tradeCount: 0,
        wins: 0,
        losses: 0,
        winRate: 0,
        netPnl: 0,
        maxMargin: 0,
        maxLeverage: 0,
        shortScalpCount: 0,
        retryAfterLossCount: 0,
        sameDirRetryCount: 0,
        flipDirRetryCount: 0,
        firstTradeId: d.id,
      };
      campaigns.push(created);
      lastBySym.set(symKey, created);
    }
  }

  for (const c of campaigns) {
    c.tradeCount = c.trades.length;
    for (let i = 0; i < c.trades.length; i += 1) {
      const d = c.trades[i];
      const o = toEpochSec(d.open_time);
      const cl = toEpochSec(d.close_time);
      const dur = cl > o ? cl - o : 0;
      c.netPnl += d.realized_pnl;
      if (d.realized_pnl >= 0) c.wins += 1;
      else c.losses += 1;
      if (dur <= 600) c.shortScalpCount += 1;
      const pos = computeDeliveryPositionSize(d);
      if (pos.marginUsd != null && pos.marginUsd > c.maxMargin) c.maxMargin = pos.marginUsd;
      if (Number.isFinite(d.leverage) && d.leverage > c.maxLeverage) c.maxLeverage = d.leverage;

      if (i > 0) {
        const prev = c.trades[i - 1];
        const prevClose = toEpochSec(prev.close_time) || toEpochSec(prev.open_time);
        if (prev.realized_pnl < 0 && o - prevClose <= 900) {
          c.retryAfterLossCount += 1;
          if (prev.side === d.side) c.sameDirRetryCount += 1;
          else c.flipDirRetryCount += 1;
        }
      }
    }
    c.winRate = c.tradeCount > 0 ? (c.wins / c.tradeCount) * 100 : 0;
  }

  return campaigns.sort((a, b) => b.endSec - a.endSec);
}

/**
 * Computes full-period equity curve, drawdowns, nominal vs effective leverage,
 * and gray-zone behavior attribution strictly from chronological deliveries.
 */
export function computeGrayZoneStats(
  deliveries: readonly TraderDelivery[],
  startCapital: number,
): GrayZoneStats {
  const safeStart = Number.isFinite(startCapital) && startCapital > 0 ? startCapital : 1000;
  if (deliveries.length === 0) {
    return {
      totalTrades: 0,
      wins: 0,
      losses: 0,
      winRate: 0,
      netPnl: 0,
      startCapital: safeStart,
      endEquity: safeStart,
      multiple: 1,
      maxDrawdownPct: 0,
      maxDdPeakSec: 0,
      maxDdTroughSec: 0,
      shortScalpCount: 0,
      shortScalpPnl: 0,
      swingCount: 0,
      swingPnl: 0,
      sameDirRetryCount: 0,
      sameDirRetryPnl: 0,
      flipDirRetryCount: 0,
      flipDirRetryPnl: 0,
      avgNominalLev: 0,
      medianEffectiveLev: 0,
      maxEffectiveLev: 0,
      equityPoints: [],
    };
  }

  const byClose = [...deliveries].sort((a, b) => {
    const ca = toEpochSec(a.close_time) || toEpochSec(a.open_time);
    const cb = toEpochSec(b.close_time) || toEpochSec(b.open_time);
    return ca - cb;
  });

  let equity = safeStart;
  let peakEquity = safeStart;
  let peakSec = toEpochSec(byClose[0].open_time);
  let maxDdPct = 0;
  let maxDdPeakSec = peakSec;
  let maxDdTroughSec = peakSec;
  let wins = 0;
  let losses = 0;
  let shortScalpCount = 0;
  let shortScalpPnl = 0;
  let swingCount = 0;
  let swingPnl = 0;
  let sameDirRetryCount = 0;
  let sameDirRetryPnl = 0;
  let flipDirRetryCount = 0;
  let flipDirRetryPnl = 0;
  let nominalSum = 0;
  let nominalCnt = 0;
  const effLevs: number[] = [];
  let maxEffLev = 0;
  const points: EquityPoint[] = [];

  for (let i = 0; i < byClose.length; i += 1) {
    const d = byClose[i];
    const openSec = toEpochSec(d.open_time);
    const closeSec = toEpochSec(d.close_time) || openSec;
    const dur = closeSec > openSec ? closeSec - openSec : 0;

    if (d.realized_pnl >= 0) wins += 1;
    else losses += 1;

    if (dur <= 600) {
      shortScalpCount += 1;
      shortScalpPnl += d.realized_pnl;
    }
    if (dur > 4 * 3600) {
      swingCount += 1;
      swingPnl += d.realized_pnl;
    }

    if (Number.isFinite(d.leverage) && d.leverage > 0) {
      nominalSum += d.leverage;
      nominalCnt += 1;
    }

    const pos = computeDeliveryPositionSize(d);
    if (pos.notionalUsd != null && pos.notionalUsd > 0 && equity > 1) {
      const eff = Math.min(200, pos.notionalUsd / equity);
      effLevs.push(eff);
      if (eff > maxEffLev) maxEffLev = eff;
    }

    if (i > 0) {
      const prev = byClose[i - 1];
      const prevClose = toEpochSec(prev.close_time) || toEpochSec(prev.open_time);
      if (prev.realized_pnl < 0 && openSec - prevClose <= 900 && openSec >= prevClose - 60) {
        if (prev.side === d.side) {
          sameDirRetryCount += 1;
          sameDirRetryPnl += d.realized_pnl;
        } else {
          flipDirRetryCount += 1;
          flipDirRetryPnl += d.realized_pnl;
        }
      }
    }

    equity += d.realized_pnl;
    if (equity > peakEquity) {
      peakEquity = equity;
      peakSec = closeSec;
    } else if (peakEquity > 0) {
      const dd = ((peakEquity - equity) / peakEquity) * 100;
      if (dd > maxDdPct) {
        maxDdPct = dd;
        maxDdPeakSec = peakSec;
        maxDdTroughSec = closeSec;
      }
    }
    points.push({
      timeSec: closeSec,
      equity,
      cumPnl: equity - safeStart,
      tradeId: d.id,
      symbol: d.symbol,
    });
  }

  effLevs.sort((a, b) => a - b);
  const medianEff = effLevs.length > 0 ? effLevs[Math.floor(effLevs.length / 2)] : 0;

  return {
    totalTrades: byClose.length,
    wins,
    losses,
    winRate: (wins / byClose.length) * 100,
    netPnl: equity - safeStart,
    startCapital: safeStart,
    endEquity: equity,
    multiple: safeStart > 0 ? equity / safeStart : 1,
    maxDrawdownPct: maxDdPct,
    maxDdPeakSec,
    maxDdTroughSec,
    shortScalpCount,
    shortScalpPnl,
    swingCount,
    swingPnl,
    sameDirRetryCount,
    sameDirRetryPnl,
    flipDirRetryCount,
    flipDirRetryPnl,
    avgNominalLev: nominalCnt > 0 ? nominalSum / nominalCnt : 0,
    medianEffectiveLev: medianEff,
    maxEffectiveLev: maxEffLev,
    equityPoints: points,
  };
}

/**
 * Computes strict zero-lookahead account balance, effective leverage, open positions,
 * and recent execution ticker at `cursorTs`.
 */
export function snapshotAccountAtCursor(
  deliveries: readonly TraderDelivery[],
  cursorTs: number,
  startCapital: number,
  activeSymbol: string,
  activeMarkPrice: number,
  maxRecentEvents = 40,
): CursorAccountSnapshot {
  const safeStart = Number.isFinite(startCapital) && startCapital > 0 ? startCapital : 1000;
  let realizedCum = 0;
  let closedCount = 0;
  let wins = 0;
  let losses = 0;
  let openNotional = 0;
  let openMargin = 0;
  let maxNomLev = 0;
  let openCount = 0;
  let unrealizedPnl = 0;
  let primaryOpen: CursorAccountSnapshot['primaryOpen'] = null;
  let lastClosed: CursorAccountSnapshot['lastClosed'] = null;
  let lastCloseSec = -1;

  const events: TimelineEvent[] = [];
  const byClose = [...deliveries].sort((a, b) => {
    const ca = toEpochSec(a.close_time) || toEpochSec(a.open_time);
    const cb = toEpochSec(b.close_time) || toEpochSec(b.open_time);
    return ca - cb;
  });

  for (const d of byClose) {
    const openSec = toEpochSec(d.open_time);
    const closeSec = toEpochSec(d.close_time);
    if (openSec <= 0 || openSec > cursorTs) continue;
    const pos = computeDeliveryPositionSize(d);
    const isClosed =
      closeSec > 0 && (closeSec > openSec ? closeSec <= cursorTs : cursorTs >= openSec + 60);

    events.push({
      id: `open-${d.id}`,
      tradeId: d.id,
      symbol: d.symbol,
      side: d.side,
      kind: 'open',
      timeSec: openSec,
      price: d.entry_price,
      leverage: d.leverage,
      notionalUsd: pos.notionalUsd,
      marginUsd: pos.marginUsd,
      realizedPnl: null,
      roiPct: null,
      runningEquity: safeStart + realizedCum,
    });

    if (isClosed) {
      realizedCum += d.realized_pnl;
      closedCount += 1;
      if (d.realized_pnl >= 0) wins += 1;
      else losses += 1;

      const evKind: TimelineEvent['kind'] =
        d.realized_pnl > 0 ? 'tp' : d.realized_pnl < 0 ? 'sl' : 'close';
      events.push({
        id: `close-${d.id}`,
        tradeId: d.id,
        symbol: d.symbol,
        side: d.side,
        kind: evKind,
        timeSec: closeSec,
        price: d.exit_price,
        leverage: d.leverage,
        notionalUsd: pos.notionalUsd,
        marginUsd: pos.marginUsd,
        realizedPnl: d.realized_pnl,
        roiPct: d.roi_pct,
        runningEquity: safeStart + realizedCum,
      });

      if (closeSec >= lastCloseSec) {
        lastCloseSec = closeSec;
        lastClosed = {
          symbol: d.symbol,
          side: d.side,
          entryPrice: d.entry_price,
          exitPrice: d.exit_price,
          openSec,
          closeSec,
          realizedPnl: d.realized_pnl,
          roiPct: d.roi_pct,
        };
      }
    } else {
      openCount += 1;
      const notional = pos.notionalUsd ?? 0;
      openNotional += notional;
      openMargin += pos.marginUsd ?? 0;
      if (d.leverage > maxNomLev) maxNomLev = d.leverage;

      let uPnl = 0;
      if (
        activeMarkPrice > 0 &&
        d.entry_price > 0 &&
        isSameBaseSymbol(d.symbol, activeSymbol) &&
        notional > 0
      ) {
        const dir = d.side === 'short' ? -1 : 1;
        uPnl = ((activeMarkPrice - d.entry_price) / d.entry_price) * notional * dir;
        unrealizedPnl += uPnl;
      }
      if (!primaryOpen || isSameBaseSymbol(d.symbol, activeSymbol)) {
        primaryOpen = {
          symbol: d.symbol,
          side: d.side,
          entryPrice: d.entry_price,
          leverage: d.leverage,
          notionalUsd: notional,
          openSec,
          pnlUsd: uPnl,
        };
      }
    }
  }

  events.sort((a, b) => b.timeSec - a.timeSec);
  const equity = safeStart + realizedCum + unrealizedPnl;
  const effLev = equity > 1 ? openNotional / equity : 0;

  return {
    equity,
    realizedCumPnl: realizedCum,
    unrealizedPnl,
    multiple: safeStart > 0 ? equity / safeStart : 1,
    openNotional,
    openMargin,
    effectiveLeverage: effLev,
    maxNominalLeverage: maxNomLev,
    openCount,
    closedCount,
    wins,
    losses,
    primaryOpen,
    lastClosed,
    recentEvents: events.slice(0, maxRecentEvents),
  };
}

/**
 * Computes daily EMA20 and Wilder RSI14 strictly from closed daily bars <= cursorTs.
 */
export function computeDailyAnchor(
  bars1d: readonly Bar[],
  cursorTs: number,
): DailyAnchorSnapshot | null {
  const closed = bars1d.filter((b) => b.time + 86400 <= cursorTs && b.close > 0);
  if (closed.length < 5) return null;
  const slice = closed.slice(-45);
  const closes = slice.map((b) => b.close);
  let highPrice = slice[0].high;
  let lowPrice = slice[0].low;
  for (const b of slice) {
    if (b.high > highPrice) highPrice = b.high;
    if (b.low < lowPrice) lowPrice = b.low;
  }

  const ema20: number[] = [];
  if (closes.length >= 20) {
    let sum = 0;
    for (let i = 0; i < 20; i += 1) sum += closes[i];
    let ema = sum / 20;
    for (let i = 0; i < closes.length; i += 1) {
      if (i < 19) ema20.push(NaN);
      else if (i === 19) ema20.push(ema);
      else {
        ema = closes[i] * (2 / 21) + ema * (19 / 21);
        ema20.push(ema);
      }
    }
  }

  let rsi14: number | null = null;
  if (closes.length >= 15) {
    let gains = 0;
    let losses = 0;
    for (let i = closes.length - 14; i < closes.length; i += 1) {
      const diff = closes[i] - closes[i - 1];
      if (diff >= 0) gains += diff;
      else losses -= diff;
    }
    const avgGain = gains / 14;
    const avgLoss = losses / 14;
    rsi14 = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }

  const lastClose = closes[closes.length - 1];
  const lastEmaRaw = ema20.length > 0 ? ema20[ema20.length - 1] : NaN;
  const lastEma20 = Number.isFinite(lastEmaRaw) ? lastEmaRaw : null;

  return {
    closes,
    ema20,
    lastClose,
    lastEma20,
    rsi14,
    aboveEma20: lastEma20 != null ? lastClose >= lastEma20 : null,
    highPrice,
    lowPrice,
  };
}

/**
 * Classifies BTC macro market regime (bull/bear/range) and doctrine sentiment cycle
 * strictly from closed BTC daily candles <= targetTs (zero lookahead).
 */
export function classifyBtcMarketCycle(
  btc1d: readonly Bar[],
  targetTs: number,
): BtcCycleSnapshot | null {
  if (!btc1d || btc1d.length < 35 || targetTs <= 0) return null;
  // Binary search upper bound of closed daily bars (time + 86400 <= targetTs)
  let lo = 0;
  let hi = btc1d.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (btc1d[mid].time + 86400 <= targetTs) lo = mid + 1;
    else hi = mid;
  }
  const count = lo;
  if (count < 32) return null;

  const start = Math.max(0, count - 70);
  const closes: number[] = [];
  let high60 = -Infinity;
  for (let i = start; i < count; i += 1) {
    const b = btc1d[i];
    if (b.close <= 0) continue;
    closes.push(b.close);
    if (i >= count - 60 && b.high > high60) high60 = b.high;
  }
  if (closes.length < 31) return null;

  const last = closes[closes.length - 1];
  const prev30 = closes[closes.length - 31];
  const ret30 = prev30 > 0 ? ((last - prev30) / prev30) * 100 : 0;
  const dd60 = high60 > 0 ? ((last - high60) / high60) * 100 : 0;

  const calcEma = (period: number): number | null => {
    if (closes.length < period) return null;
    let sum = 0;
    for (let i = 0; i < period; i += 1) sum += closes[i];
    let ema = sum / period;
    const k = 2 / (period + 1);
    for (let i = period; i < closes.length; i += 1) {
      ema = closes[i] * k + ema * (1 - k);
    }
    return ema;
  };
  const ema20 = calcEma(20);
  const ema50 = calcEma(50);

  let rsi14: number | null = null;
  if (closes.length >= 15) {
    let gains = 0;
    let losses = 0;
    for (let i = closes.length - 14; i < closes.length; i += 1) {
      const diff = closes[i] - closes[i - 1];
      if (diff >= 0) gains += diff;
      else losses -= diff;
    }
    const ag = gains / 14;
    const al = losses / 14;
    rsi14 = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }

  let regime: BtcMarketRegime = 'range';
  if (ema50 != null && ema20 != null) {
    if (last > ema50 && ema20 > ema50 && ret30 > 6) regime = 'bull';
    else if (last < ema50 && ema20 < ema50 && ret30 < -6) regime = 'bear';
  } else if (ret30 > 10) {
    regime = 'bull';
  } else if (ret30 < -10) {
    regime = 'bear';
  }

  let sentiment: BtcSentimentCycle = 'chop';
  if (dd60 <= -25 && rsi14 != null && rsi14 <= 32) {
    sentiment = 'ice';
  } else if (regime === 'bear' || (ema50 != null && last < ema50 && ret30 < -10)) {
    sentiment = 'winter';
  } else if (
    ema20 != null &&
    ema50 != null &&
    last > ema20 &&
    ema20 > ema50 &&
    (rsi14 == null || rsi14 >= 58)
  ) {
    sentiment = 'summer';
  } else if (ret30 > 18 && rsi14 != null && rsi14 >= 68) {
    sentiment = 'autumn';
  } else if (ema20 != null && last > ema20 && ret30 > 0) {
    sentiment = 'spring';
  } else if (ema20 != null && ema50 != null && last < ema20 && last > ema50) {
    sentiment = 'autumn';
  }

  return {
    regime,
    sentiment,
    btc30dPct: ret30,
    rsi14,
  };
}

/**
 * Buckets deliveries into weekly windows to spotlight trade-dense periods
 * annotated with real BTC bull/bear/range & sentiment cycle tags.
 */
export function buildDensityBuckets(
  deliveries: readonly TraderDelivery[],
  btc1d: readonly Bar[],
): ReviewDensityBucket[] {
  if (deliveries.length === 0) return [];
  const weekSec = 7 * 86400;
  // Monday 1970-01-05T00:00:00Z = 345600
  const alignMonday = (sec: number) => Math.floor((sec - 345600) / weekSec) * weekSec + 345600;

  const map = new Map<
    number,
    {
      startSec: number;
      endSec: number;
      trades: TraderDelivery[];
      symCounts: Map<string, { sym: string; count: number; firstId: string }>;
      wins: number;
      losses: number;
      netPnl: number;
    }
  >();

  for (const d of deliveries) {
    const o = toEpochSec(d.open_time);
    const cl = toEpochSec(d.close_time);
    if (o <= 0) continue;
    const wk = alignMonday(o);
    let b = map.get(wk);
    if (!b) {
      b = {
        startSec: o,
        endSec: cl >= o ? cl : o,
        trades: [],
        symCounts: new Map(),
        wins: 0,
        losses: 0,
        netPnl: 0,
      };
      map.set(wk, b);
    }
    b.trades.push(d);
    if (o < b.startSec) b.startSec = o;
    if (cl > b.endSec) b.endSec = cl;
    b.netPnl += d.realized_pnl;
    if (d.realized_pnl >= 0) b.wins += 1;
    else b.losses += 1;
    const keySym = d.symbol
      .toUpperCase()
      .replace(/\/USDT(:USDT)?$/i, '')
      .replace(/:USDT$/i, '');
    const sc = b.symCounts.get(keySym);
    if (sc) sc.count += 1;
    else b.symCounts.set(keySym, { sym: d.symbol, count: 1, firstId: d.id });
  }

  const out: ReviewDensityBucket[] = [];
  for (const [wk, b] of Array.from(map.entries()).sort((a, z) => a[0] - z[0])) {
    const dt = new Date(wk * 1000);
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const day = String(dt.getUTCDate()).padStart(2, '0');
    let topSym = b.trades[0].symbol;
    let topCount = 0;
    let firstId = b.trades[0].id;
    for (const sc of b.symCounts.values()) {
      if (sc.count > topCount) {
        topCount = sc.count;
        topSym = sc.sym;
        firstId = sc.firstId;
      }
    }
    out.push({
      key: `wk-${wk}`,
      label: `${y}-${m}-${day}`,
      startSec: b.startSec,
      endSec: b.endSec,
      tradeCount: b.trades.length,
      wins: b.wins,
      losses: b.losses,
      netPnl: b.netPnl,
      topSymbol: topSym,
      topSymbolCount: topCount,
      firstTradeId: firstId,
      cycle: classifyBtcMarketCycle(btc1d, b.endSec),
    });
  }
  return out;
}
