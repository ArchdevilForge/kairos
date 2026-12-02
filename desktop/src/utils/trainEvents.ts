export type TrainEventTone = 'info' | 'warn' | 'bear' | 'bull';

export interface TrainKeyEvent {
  id: string;
  time: number;
  title: string;
  note: string;
  symbol?: string;
  tone: TrainEventTone;
  builtin?: boolean;
}

export const TRAIN_KEY_EVENTS_STORAGE_KEY = 'kairos.train.keyEvents.v1';
const MAX_CUSTOM_EVENTS = 100;

function utcSec(year: number, month: number, day: number, hour = 0, minute = 0): number {
  return Math.floor(Date.UTC(year, month - 1, day, hour, minute, 0) / 1000);
}

/** Curated historical crypto milestones (UTC timestamps) for zero-lookahead replay context. */
export const BUILTIN_TRAIN_EVENTS: readonly TrainKeyEvent[] = [
  {
    id: 'builtin-2025-04-02-tariff',
    time: utcSec(2025, 4, 2, 20, 0),
    title: '对等关税冲击急跌',
    note: '宏观贸易关税超预期升级，风险资产联动快速下杀与高波动消化',
    tone: 'bear',
    builtin: true,
  },
  {
    id: 'builtin-2025-02-21-bybit',
    time: utcSec(2025, 2, 21, 15, 0),
    title: 'Bybit 被盗黑天鹅',
    note: '约 15 亿美元 ETH 冷钱包被盗，短线恐慌下杀并引发流动性再平衡',
    symbol: 'ETH/USDT:USDT',
    tone: 'bear',
    builtin: true,
  },
  {
    id: 'builtin-2025-01-18-trump',
    time: utcSec(2025, 1, 18, 2, 0),
    title: 'TRUMP 币链上虹吸',
    note: '名人 Meme 极速吸金，市场资金虹吸导致多数币种流动性剧烈分化',
    tone: 'warn',
    builtin: true,
  },
  {
    id: 'builtin-2024-11-06-election',
    time: utcSec(2024, 11, 6, 3, 0),
    title: '美国大选行情启动',
    note: '政策预期转向宽松，突破前高开启放量单边趋势环境',
    tone: 'bull',
    builtin: true,
  },
  {
    id: 'builtin-2024-08-05-yen',
    time: utcSec(2024, 8, 5, 0, 0),
    title: '805 日元套息闪崩',
    note: '日本央行加息触发全球套息交易集中平仓，高杠杆连环清算插针',
    tone: 'bear',
    builtin: true,
  },
  {
    id: 'builtin-2024-04-20-halving',
    time: utcSec(2024, 4, 20, 0, 9),
    title: 'BTC 第四次减半',
    note: '区块奖励降至 3.125 BTC，事件落地前后维持宽幅高波动震荡',
    symbol: 'BTC/USDT:USDT',
    tone: 'info',
    builtin: true,
  },
  {
    id: 'builtin-2024-01-10-etf',
    time: utcSec(2024, 1, 10, 21, 0),
    title: 'BTC 现货 ETF 获批',
    note: 'SEC 正式批准现货 ETF，机构合规资金通道开启与预期兑现博弈',
    symbol: 'BTC/USDT:USDT',
    tone: 'bull',
    builtin: true,
  },
  {
    id: 'builtin-2023-03-10-svb',
    time: utcSec(2023, 3, 10, 16, 0),
    title: 'SVB 倒闭与 USDC 脱锚',
    note: '美国区域银行风波导致稳定币折价，随后避险资金回流加密龙头',
    tone: 'warn',
    builtin: true,
  },
  {
    id: 'builtin-2022-11-08-ftx',
    time: utcSec(2022, 11, 8, 16, 0),
    title: 'FTX 挤兑暴雷',
    note: '头部交易所流动性危机爆发，行业信用坍塌与极端情绪踩踏',
    tone: 'bear',
    builtin: true,
  },
  {
    id: 'builtin-2022-05-09-luna',
    time: utcSec(2022, 5, 9, 16, 0),
    title: 'LUNA/UST 脱锚崩盘',
    note: '算法稳定币死亡螺旋触发连环去杠杆，系统性风险集中释放',
    tone: 'bear',
    builtin: true,
  },
  {
    id: 'builtin-2021-11-10-top',
    time: utcSec(2021, 11, 10, 14, 0),
    title: '2021 牛市见顶冲高回落',
    note: '高通胀数据公布前后冲高放量滞涨，周期顶部派发结构逐步形成',
    tone: 'warn',
    builtin: true,
  },
  {
    id: 'builtin-2021-05-19-crash',
    time: utcSec(2021, 5, 19, 12, 0),
    title: '519 杠杆瀑布清算',
    note: '监管清退叠加高杠杆连环爆仓，日内极深插针后缩量反弹洗盘',
    tone: 'bear',
    builtin: true,
  },
  {
    id: 'builtin-2020-03-12-312',
    time: utcSec(2020, 3, 12, 10, 0),
    title: '312 流动性危机',
    note: '全球疫情引发美元流动性枯竭，资产无差别抛售与连环清算',
    tone: 'bear',
    builtin: true,
  },
];

function isValidTone(raw: unknown): raw is TrainEventTone {
  return raw === 'info' || raw === 'warn' || raw === 'bear' || raw === 'bull';
}

function isValidEvent(raw: unknown): raw is TrainKeyEvent {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    typeof r.time === 'number' &&
    Number.isFinite(r.time) &&
    r.time > 0 &&
    typeof r.title === 'string' &&
    r.title.trim().length > 0 &&
    typeof r.note === 'string' &&
    (r.symbol === undefined || typeof r.symbol === 'string') &&
    isValidTone(r.tone)
  );
}

/** Load user-created historical key-event annotations from localStorage. */
export function loadCustomTrainEvents(): TrainKeyEvent[] {
  try {
    const raw = window.localStorage.getItem(TRAIN_KEY_EVENTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(isValidEvent)
      .slice(0, MAX_CUSTOM_EVENTS)
      .map((ev) => ({ ...ev, builtin: false }));
  } catch {
    return [];
  }
}

/** Persist user-created historical key-event annotations to localStorage. */
export function saveCustomTrainEvents(events: readonly TrainKeyEvent[]): void {
  try {
    const clean = events
      .filter((ev) => !ev.builtin)
      .slice(0, MAX_CUSTOM_EVENTS);
    window.localStorage.setItem(TRAIN_KEY_EVENTS_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // Ignore storage error.
  }
}
