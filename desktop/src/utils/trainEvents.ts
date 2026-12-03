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

/** Curated historical crypto milestones (UTC timestamps) for Watch & Train replay context. */
export const BUILTIN_TRAIN_EVENTS: readonly TrainKeyEvent[] = [
  {
    id: 'builtin-2025-10-10-flush',
    time: utcSec(2025, 10, 10, 21, 0),
    title: '1011 极端去杠杆闪崩',
    note: '关税突发利空叠加连环强平，山寨流动性瞬间抽干后深幅反弹',
    tone: 'bear',
    builtin: true,
  },
  {
    id: 'builtin-2025-05-22-ath',
    time: utcSec(2025, 5, 22, 12, 0),
    title: 'BTC 突破 111K 新高',
    note: 'ETF 持续净流入推动结构性趋势放量突破历史前高',
    symbol: 'BTC/USDT:USDT',
    tone: 'bull',
    builtin: true,
  },
  {
    id: 'builtin-2025-04-09-pause',
    time: utcSec(2025, 4, 9, 17, 15),
    title: '对等关税暂缓 90 天轧空',
    note: '美股与 Crypto 同步暴力拉升，空头踩踏引发日内巨阳反包',
    tone: 'bull',
    builtin: true,
  },
  {
    id: 'builtin-2025-04-02-tariff',
    time: utcSec(2025, 4, 2, 20, 0),
    title: '对等关税冲击急跌',
    note: '宏观贸易关税超预期升级，风险资产联动快速下杀与高波动消化',
    tone: 'bear',
    builtin: true,
  },
  {
    id: 'builtin-2025-03-02-reserve',
    time: utcSec(2025, 3, 2, 16, 0),
    title: '美加密战略储备消息脉冲',
    note: '周末突发储备公告引发脉冲暴涨，随后回踩消化获利盘与消息差',
    tone: 'warn',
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
    id: 'builtin-2025-01-27-deepseek',
    time: utcSec(2025, 1, 27, 4, 0),
    title: 'DeepSeek 算力冲击避险',
    note: 'AI 算力叙事重估触发美股科技链下挫，Crypto 与算力标的联动回撤',
    tone: 'warn',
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
    id: 'builtin-2024-12-18-fomc',
    time: utcSec(2024, 12, 18, 19, 0),
    title: '12 月鹰派 FOMC 点阵图急挫',
    note: '美联储下调明年降息预期次数，美元走强引发高位多头获利了结',
    tone: 'bear',
    builtin: true,
  },
  {
    id: 'builtin-2024-12-05-100k',
    time: utcSec(2024, 12, 5, 2, 30),
    title: 'BTC 首破 10 万美元关口',
    note: '整数大关放量突破，高资金费率与情绪亢奋后引发快速洗盘插针',
    symbol: 'BTC/USDT:USDT',
    tone: 'bull',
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
    id: 'builtin-2024-09-18-fed50',
    time: utcSec(2024, 9, 18, 18, 0),
    title: '美联储降息 50bp 开启宽松',
    note: '四年来首次降息且幅度达 50bp，流动性转向推动趋势结构确立',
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
    id: 'builtin-2024-07-23-eth-etf',
    time: utcSec(2024, 7, 23, 13, 30),
    title: 'ETH 现货 ETF 正式上市交易',
    note: '灰度 ETHE 抛压与净流入对冲，利好落地初期呈现宽幅震荡格局',
    symbol: 'ETH/USDT:USDT',
    tone: 'info',
    builtin: true,
  },
  {
    id: 'builtin-2024-05-20-eth-sec',
    time: utcSec(2024, 5, 20, 19, 30),
    title: 'ETH ETF 预期突发反转拉升',
    note: 'SEC 批准概率骤升触发 ETH 单日暴涨近 20%，山寨情绪全面激活',
    symbol: 'ETH/USDT:USDT',
    tone: 'bull',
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
    id: 'builtin-2023-06-15-blackrock',
    time: utcSec(2023, 6, 15, 19, 0),
    title: '贝莱德提交 BTC ETF 申请',
    note: '传统资管巨头入场重塑熊市预期，走出底部区间开启右侧放量上行',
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

export const KEY_EVENTS_CHANGED_EVENT = 'kairos-key-events-changed';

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
    window.dispatchEvent(new CustomEvent(KEY_EVENTS_CHANGED_EVENT));
  } catch {
    // Ignore storage error.
  }
}
