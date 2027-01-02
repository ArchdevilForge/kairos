import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_WINDOW_WIDTH = 1480;
export const DEFAULT_WINDOW_HEIGHT = 920;
export const MIN_WINDOW_WIDTH = 1120;
export const MIN_WINDOW_HEIGHT = 700;

export const DEFAULT_SHELL_PREFERENCES = Object.freeze({
  chimeEnabled: true,
  locale: 'zh',
  osNotificationsEnabled: true,
  suppressWhenFocused: true,
  closeToTray: true,
});

export function normalizeLocale(value, fallback = 'zh') {
  if (value === 'en' || value === 'zh') return value;
  return fallback === 'en' ? 'en' : 'zh';
}

export function normalizeShellPreferences(raw, fallback = DEFAULT_SHELL_PREFERENCES) {
  const base = fallback || DEFAULT_SHELL_PREFERENCES;
  if (!raw || typeof raw !== 'object') {
    return {
      chimeEnabled: Boolean(base.chimeEnabled),
      locale: normalizeLocale(base.locale),
      osNotificationsEnabled: Boolean(base.osNotificationsEnabled),
      suppressWhenFocused: Boolean(base.suppressWhenFocused),
      closeToTray: Boolean(base.closeToTray),
    };
  }
  return {
    chimeEnabled:
      typeof raw.chimeEnabled === 'boolean' ? raw.chimeEnabled : Boolean(base.chimeEnabled),
    locale: normalizeLocale(raw.locale, base.locale),
    osNotificationsEnabled:
      typeof raw.osNotificationsEnabled === 'boolean'
        ? raw.osNotificationsEnabled
        : Boolean(base.osNotificationsEnabled),
    suppressWhenFocused:
      typeof raw.suppressWhenFocused === 'boolean'
        ? raw.suppressWhenFocused
        : Boolean(base.suppressWhenFocused),
    closeToTray:
      typeof raw.closeToTray === 'boolean' ? raw.closeToTray : Boolean(base.closeToTray),
  };
}

export function normalizeWindowBounds(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const width = Number(raw.width);
  const height = Number(raw.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const x = raw.x === undefined || raw.x === null ? null : Number(raw.x);
  const y = raw.y === undefined || raw.y === null ? null : Number(raw.y);
  const hasPos = Number.isFinite(x) && Number.isFinite(y);
  return {
    x: hasPos ? Math.round(x) : null,
    y: hasPos ? Math.round(y) : null,
    width: Math.round(width),
    height: Math.round(height),
    isMaximized: Boolean(raw.isMaximized),
  };
}

export function createDefaultShellState() {
  return {
    preferences: { ...DEFAULT_SHELL_PREFERENCES },
    windowBounds: null,
    trayNoticeShown: false,
  };
}

export function loadShellState(filePath) {
  const defaults = createDefaultShellState();
  if (!filePath) return defaults;
  try {
    if (!fs.existsSync(filePath)) return defaults;
    const rawText = fs.readFileSync(filePath, 'utf8');
    if (!rawText.trim()) return defaults;
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return defaults;
    }
    return {
      preferences: normalizeShellPreferences(parsed.preferences, defaults.preferences),
      windowBounds: normalizeWindowBounds(parsed.windowBounds),
      trayNoticeShown: Boolean(parsed.trayNoticeShown),
    };
  } catch {
    return defaults;
  }
}

export function saveShellStateAtomic(filePath, state) {
  if (!filePath) return false;
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = {
    preferences: normalizeShellPreferences(state?.preferences),
    windowBounds: normalizeWindowBounds(state?.windowBounds),
    trayNoticeShown: Boolean(state?.trayNoticeShown),
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore temp cleanup failure
    }
    return false;
  }
}

export function clampWindowBounds(savedBounds, screenApi) {
  const normalized = normalizeWindowBounds(savedBounds);
  const primaryDisplay = screenApi?.getPrimaryDisplay?.() || null;

  if (!normalized) {
    const workArea = primaryDisplay?.workArea;
    const width = workArea
      ? Math.min(DEFAULT_WINDOW_WIDTH, Math.max(1, workArea.width))
      : DEFAULT_WINDOW_WIDTH;
    const height = workArea
      ? Math.min(DEFAULT_WINDOW_HEIGHT, Math.max(1, workArea.height))
      : DEFAULT_WINDOW_HEIGHT;
    return {
      width,
      height,
      isMaximized: false,
    };
  }

  let display = primaryDisplay;
  if (
    normalized.x !== null &&
    normalized.y !== null &&
    typeof screenApi?.getDisplayMatching === 'function'
  ) {
    try {
      display =
        screenApi.getDisplayMatching({
          x: normalized.x,
          y: normalized.y,
          width: normalized.width,
          height: normalized.height,
        }) || primaryDisplay;
    } catch {
      display = primaryDisplay;
    }
  }

  const workArea = display?.workArea;
  if (!workArea || !Number.isFinite(workArea.width) || !Number.isFinite(workArea.height)) {
    const result = {
      width: Math.max(MIN_WINDOW_WIDTH, normalized.width),
      height: Math.max(MIN_WINDOW_HEIGHT, normalized.height),
      isMaximized: normalized.isMaximized,
    };
    if (normalized.x !== null && normalized.y !== null) {
      result.x = normalized.x;
      result.y = normalized.y;
    }
    return result;
  }

  const effectiveMinW = Math.min(MIN_WINDOW_WIDTH, workArea.width);
  const effectiveMinH = Math.min(MIN_WINDOW_HEIGHT, workArea.height);
  const clampedWidth = Math.min(Math.max(normalized.width, effectiveMinW), workArea.width);
  const clampedHeight = Math.min(Math.max(normalized.height, effectiveMinH), workArea.height);

  if (normalized.x === null || normalized.y === null) {
    return {
      width: clampedWidth,
      height: clampedHeight,
      isMaximized: normalized.isMaximized,
    };
  }

  const maxX = workArea.x + workArea.width - clampedWidth;
  const maxY = workArea.y + workArea.height - clampedHeight;
  const clampedX = Math.min(Math.max(normalized.x, workArea.x), maxX);
  const clampedY = Math.min(Math.max(normalized.y, workArea.y), maxY);

  return {
    x: Math.round(clampedX),
    y: Math.round(clampedY),
    width: Math.round(clampedWidth),
    height: Math.round(clampedHeight),
    isMaximized: normalized.isMaximized,
  };
}

export function shouldShowNotification(prefs, { isMainWindowFocused = false, bypassGate = false } = {}) {
  if (bypassGate) return true;
  const normalized = normalizeShellPreferences(prefs);
  if (!normalized.osNotificationsEnabled) return false;
  if (normalized.suppressWhenFocused && isMainWindowFocused) return false;
  return true;
}

export function isNotificationSilent(prefs, { silent } = {}) {
  if (typeof silent === 'boolean') return silent;
  const normalized = normalizeShellPreferences(prefs);
  return !normalized.chimeEnabled;
}

export function getApplicationMenuTemplate(platform) {
  if (platform === 'darwin') {
    return [
      { role: 'appMenu' },
      { role: 'editMenu' },
      { role: 'windowMenu' },
    ];
  }
  return null;
}

export function shortCoin(sym) {
  return String(sym || '')
    .replace(/\/USDT(:USDT)?$/i, '')
    .replace(/:USDT$/i, '');
}

const PULSE_NOTIFY_TITLE = {
  zh: {
    IMPULSE_UP: '大盘脉冲上攻',
    IMPULSE_DOWN: '大盘脉冲下杀',
    TRENDING_UP: '大盘延续上攻',
    TRENDING_DOWN: '大盘延续下跌',
    STRESS_UP: '大盘极端上攻',
    STRESS_DOWN: '大盘极端下跌',
  },
  en: {
    IMPULSE_UP: 'Broad Rally Impulse',
    IMPULSE_DOWN: 'Broad Drop Impulse',
    TRENDING_UP: 'Trending Rally',
    TRENDING_DOWN: 'Trending Drop',
    STRESS_UP: 'Extreme Rally Stress',
    STRESS_DOWN: 'Extreme Drop Stress',
  },
};

export function getPulseNotifyTitle(state, locale = 'zh') {
  const lang = normalizeLocale(locale);
  return PULSE_NOTIFY_TITLE[lang][state] || state;
}

export function formatPulseNotification(pulse, nextState, nextDir, locale = 'zh') {
  const lang = normalizeLocale(locale);
  const breadth =
    nextDir === 'down'
      ? Number(pulse?.down_breadth_60s || 0)
      : Number(pulse?.up_breadth_60s || 0);
  const med60 = Number(pulse?.median_return_60s || 0);
  const rawMovers =
    nextDir === 'down'
      ? pulse?.snapshot?.laggards
      : pulse?.snapshot?.leaders;
  const movers = Array.isArray(rawMovers)
    ? rawMovers
        .filter((m) => m?.symbol && m.symbol.toUpperCase() !== 'MARKET')
        .slice(0, 3)
    : [];
  const topSym = movers.length > 0 ? movers[0].symbol : undefined;
  const topLabels = movers
    .map((m) => {
      const coin = shortCoin(m.symbol);
      const ret = Number(m.return_pct || 0);
      return `${coin} ${ret >= 0 ? '+' : ''}${ret.toFixed(2)}%`;
    })
    .join(' · ');

  const medStr = `${med60 >= 0 ? '+' : ''}${med60.toFixed(2)}%`;
  const breadthStr = `${(breadth * 100).toFixed(0)}%`;
  const summary =
    lang === 'en'
      ? `60s median ${medStr} · breadth ${breadthStr}`
      : `60s 中位 ${medStr} · 广度 ${breadthStr}`;

  return {
    title: `MarketPulse · ${getPulseNotifyTitle(nextState, lang)}`,
    body: topLabels ? `${summary} | ${topLabels}` : summary,
    symbol: topSym,
  };
}

export function formatInPlayNotification(a, locale = 'zh') {
  const lang = normalizeLocale(locale);
  const d = a?.data || {};
  const coin = shortCoin(a?.symbol);
  const dir = d.direction === 'short' ? 'short' : 'long';
  const dirLabel =
    lang === 'en'
      ? dir === 'short'
        ? 'Breakdown'
        : 'Breakout'
      : dir === 'short'
        ? '下行破位'
        : '上行突破';
  const prefix =
    lang === 'en'
      ? a?.severity === 'HIGH'
        ? 'Strong Anomaly'
        : 'In-Play Alert'
      : a?.severity === 'HIGH'
        ? '强异动'
        : '异动启动';
  const title = `${prefix} · ${coin} ${dirLabel}`;

  const factors = Array.isArray(d.factors) ? d.factors : [];
  const tags = [];
  if (factors.includes('rvol') && Number(d.rvol) > 0) {
    tags.push(`RVOL ${Number(d.rvol).toFixed(1)}×`);
  }
  if (factors.includes('rs_vs_btc')) {
    const rs15 = Number(d.rs_vs_btc_15m_pct || 0);
    const rs1h = Number(d.rs_vs_btc_1h_pct || 0);
    const rs = Math.abs(rs15) >= Math.abs(rs1h) ? rs15 : rs1h;
    const tf = Math.abs(rs15) >= Math.abs(rs1h) ? '15m' : '1h';
    tags.push(`RS ${tf} ${rs >= 0 ? '+' : ''}${rs.toFixed(1)}%`);
  }
  if (factors.includes('box_breakout') || d.box_breakout) {
    tags.push(
      lang === 'en'
        ? `24h ${dir === 'short' ? 'Low' : 'High'} Break`
        : `突破24h${dir === 'short' ? '低' : '高'}`,
    );
  }
  if (factors.includes('oi_delta') && d.oi_ready) {
    const oi = Number(d.oi_delta_pct || 0);
    tags.push(`OI ${oi >= 0 ? '+' : ''}${oi.toFixed(1)}%`);
  }
  const price = Number(d.price || 0);
  if (price > 0) {
    const formattedPrice = price < 1 ? price.toPrecision(4) : price.toFixed(price < 10 ? 3 : 2);
    tags.push(lang === 'en' ? `Price ${formattedPrice}` : `现价 ${formattedPrice}`);
  }
  return {
    title,
    body:
      tags.length > 0
        ? tags.join(' · ')
        : lang === 'en'
          ? `Bar-close multi-factor ${dirLabel}`
          : `闭线多因子 ${dirLabel}`,
  };
}

export function formatLegacyAnomalyNotification(a, locale = 'zh') {
  const lang = normalizeLocale(locale);
  const coin = shortCoin(a?.symbol);
  const evType = a?.event_type || '';
  const chg = Number(a?.data?.change_pct || 0);
  const chgStr = `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`;
  const detail =
    chg !== 0
      ? lang === 'en'
        ? `Change ${chgStr}`
        : `变动 ${chgStr}`
      : evType;
  return {
    title: lang === 'en' ? `Anomaly Alert · ${coin}` : `异动告警 · ${coin}`,
    body: detail,
  };
}

export function formatTicketNotification(ticket, locale = 'zh') {
  const lang = normalizeLocale(locale);
  const dir = String(ticket?.direction || '').toUpperCase();
  const dirZh = dir === 'SHORT' ? '做空' : dir === 'LONG' ? '做多' : dir;
  if (lang === 'en') {
    return {
      title: `Decision Ticket · ${ticket?.symbol || ''}`,
      body: `${dir} Grade ${ticket?.grade || ''} · ${ticket?.playbook_id || ''}`,
    };
  }
  return {
    title: `决策票 · ${ticket?.symbol || ''}`,
    body: `${dirZh} ${ticket?.grade || ''}级 · ${ticket?.playbook_id || ''}`,
  };
}

export function formatNoticeNotification(notice, locale = 'zh') {
  const lang = normalizeLocale(locale);
  const fallbackBody = lang === 'en' ? 'Scene detected' : '检测到交易场景';
  return {
    title: lang === 'en' ? `Notice · ${notice?.symbol || ''}` : `异动提示 · ${notice?.symbol || ''}`,
    body: notice?.trigger_facts?.fact_summary || notice?.env?.box_state || fallbackBody,
  };
}

export function getTrayMenuLabels(locale = 'zh') {
  const lang = normalizeLocale(locale);
  if (lang === 'en') {
    return {
      open: 'Open Kairos',
      syncNow: 'Sync Account Now',
      quit: 'Quit Kairos & Stop Daemon',
    };
  }
  return {
    open: '打开 Kairos',
    syncNow: '立即同步账户',
    quit: '退出 Kairos 并停止守护进程',
  };
}

export function getTrayHideNotice(locale = 'zh') {
  const lang = normalizeLocale(locale);
  if (lang === 'en') {
    return {
      title: 'Kairos is still running in the tray',
      body: 'Reopen from the system tray, or change close behavior in Settings → Preferences.',
    };
  }
  return {
    title: 'Kairos 已最小化到系统托盘',
    body: '可在系统托盘重新打开，或在「设置 → 偏好与声音」中修改关闭窗口行为。',
  };
}
