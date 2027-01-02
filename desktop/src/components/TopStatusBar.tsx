import React, { useMemo, useRef } from 'react';
import {
  Activity,
  BarChart3,
  Command,
  Crosshair,
  Eye,
  History,
  Keyboard,
  Moon,
  Search,
  Settings,
  ShieldAlert,
  Sun,
} from 'lucide-react';
import type { DeskStatus, SymbolMove } from '../types/kairos';
import { useI18n } from '../i18n';
import {
  formatExchangeLabel,
  resolveAccountExchange,
  resolveMarketExchange,
  sameSymbol,
} from '../utils/doctrine';
import { isLightTheme, type ThemeId } from '../utils/themes';

export type WorkspaceTab = 'watch' | 'review' | 'stats' | 'train';

export interface TopStatusBarProps {
  activeView: WorkspaceTab;
  onChangeView: (view: WorkspaceTab) => void;
  status: DeskStatus;
  activeSymbol: string;
  wsConnected?: boolean;
  theme: ThemeId;
  onToggleTheme: () => void;
  onOpenCommandPalette: () => void;
  onOpenSettings: () => void;
  onOpenShortcuts?: () => void;
  onSelectSymbol?: (symbol: string) => void;
}

function cleanSymbol(sym: string): string {
  return sym.replace(/:USDT$/, '');
}

function shortTicker(sym: string): string {
  return sym.replace(/\/USDT(:USDT)?$/i, '').replace(/:USDT$/i, '');
}

export const TopStatusBar: React.FC<TopStatusBarProps> = ({
  activeView,
  onChangeView,
  status,
  activeSymbol,
  wsConnected = false,
  theme,
  onToggleTheme,
  onOpenCommandPalette,
  onOpenSettings,
  onOpenShortcuts,
  onSelectSymbol,
}) => {
  const { locale, toggleLocale, t } = useI18n();
  const marketExchange = resolveMarketExchange(status);
  const marketLabel = formatExchangeLabel(marketExchange, locale);
  const activeExchange = resolveAccountExchange(status);
  const exchangeLabel = formatExchangeLabel(activeExchange, locale);
  const accountConfigured = Boolean(
    status.accounts?.[activeExchange]?.configured ?? status.account?.configured,
  );
  const pulse = status.pulse;
  const lockedList = status.gate_health?.locked_24h_symbols ?? [];
  const cooldownList = status.gate_health?.active_cooldowns ?? [];
  const lockedCount = lockedList.length;
  const cooldownCount = cooldownList.length;
  const hasActivePulse = Boolean(
    pulse?.state && pulse.state !== 'QUIET' && pulse.state !== 'DECAY',
  );
  const isDownPulse = Boolean(pulse?.state?.includes('DOWN'));
  const isStressPulse = Boolean(pulse?.state?.startsWith('STRESS'));

  const rawMovers = isDownPulse
    ? pulse?.snapshot?.laggards
    : pulse?.snapshot?.leaders;
  const moverChips: SymbolMove[] =
    hasActivePulse && Array.isArray(rawMovers)
      ? rawMovers
          .filter((m) => Boolean(m?.symbol) && m.symbol.toUpperCase() !== 'MARKET')
          .slice(0, 3)
      : [];

  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const tabOptions = useMemo<
    ReadonlyArray<{ value: WorkspaceTab; label: React.ReactNode }>
  >(
    () => [
      {
        value: 'watch',
        label: (
          <>
            <Eye className="hidden h-3 w-3 opacity-80 sm:inline-block" />
            <span>{t('top.tab.watch')}</span>
          </>
        ),
      },
      {
        value: 'review',
        label: (
          <>
            <History className="hidden h-3 w-3 opacity-80 sm:inline-block" />
            <span>{t('top.tab.review')}</span>
          </>
        ),
      },
      {
        value: 'stats',
        label: (
          <>
            <BarChart3 className="hidden h-3 w-3 opacity-80 sm:inline-block" />
            <span>{t('top.tab.stats')}</span>
          </>
        ),
      },
      {
        value: 'train',
        label: (
          <>
            <Crosshair className="hidden h-3 w-3 opacity-80 sm:inline-block" />
            <span>{t('top.tab.train')}</span>
          </>
        ),
      },
    ],
    [t],
  );

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const count = tabOptions.length;
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % count;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + count) % count;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = count - 1;
    if (nextIdx !== null) {
      e.preventDefault();
      onChangeView(tabOptions[nextIdx].value);
      tabButtonRefs.current[nextIdx]?.focus();
    }
  };

  let alertPill: {
    text: string;
    shortText: string;
    color: string;
    bg: string;
    title: string;
    quiet?: boolean;
    live?: boolean;
  };
  if (lockedCount > 0) {
    alertPill = {
      text: t('top.pulse.lockedText'),
      shortText: t('top.pulse.lockedText'),
      color: 'var(--pnl-neg)',
      bg: 'var(--candle-bear-soft)',
      title: t('top.pulse.lockedTitle', { symbols: lockedList.join(', ') }),
      live: true,
    };
  } else if (cooldownCount > 0) {
    alertPill = {
      text: t('top.pulse.cooldownText'),
      shortText: t('top.pulse.cooldownText'),
      color: 'var(--state-warn)',
      bg: 'var(--state-warn-soft)',
      title: t('top.pulse.cooldownTitle', { count: cooldownCount }),
      live: true,
    };
  } else if (hasActivePulse) {
    const med60 =
      pulse.median_return_60s ?? pulse.snapshot?.median_return_60s ?? 0;
    const rawBreadth = isDownPulse
      ? (pulse.down_breadth_60s ?? pulse.snapshot?.down_breadth_60s ?? 0)
      : (pulse.up_breadth_60s ?? pulse.snapshot?.up_breadth_60s ?? 0);
    const breadthPct = Math.round(rawBreadth * 100);
    const regimePrefix = isStressPulse
      ? t('top.pulse.regimeStress')
      : isDownPulse
        ? t('top.pulse.regimeDown')
        : t('top.pulse.regimeUp');
    const med = `${med60 >= 0 ? '+' : ''}${med60.toFixed(2)}`;
    const side = isDownPulse ? t('top.pulse.sideBear') : t('top.pulse.sideBull');
    alertPill = {
      text: t('top.pulse.activeText', { regime: regimePrefix, breadth: breadthPct }),
      shortText: `${breadthPct}%`,
      color: isDownPulse ? 'var(--pnl-neg)' : 'var(--pnl-pos)',
      bg: isDownPulse ? 'var(--candle-bear-soft)' : 'var(--candle-bull-soft)',
      title: t('top.pulse.activeTitle', { med, side, breadth: breadthPct }),
      live: true,
    };
  } else {
    alertPill = {
      text: t('top.pulse.quietText'),
      shortText: t('top.pulse.quietText'),
      color: 'var(--text-muted)',
      bg: 'transparent',
      title:
        pulse?.state === 'DECAY'
          ? t('top.pulse.decayTitle')
          : t('top.pulse.quietTitle'),
      quiet: true,
      live: false,
    };
  }

  return (
    <header
      className="flex h-[44px] shrink-0 items-center justify-between gap-2 border-b px-3 select-none sm:gap-4 sm:px-5"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      {/* Left: Brand + WS Link + Editorial Underline Tabs + Command Trigger */}
      <div className="flex h-full min-w-0 items-center gap-2 sm:gap-4">
        <div
          className="hidden items-center gap-2 pr-1 min-[440px]:flex sm:pr-2"
          title={wsConnected ? t('top.wsConnectedTitle') : t('top.wsDisconnectedTitle')}
        >
          <span
            className="font-editorial text-[17px] font-medium tracking-[-0.02em]"
            style={{ color: 'var(--text-primary)' }}
          >
            Kairos
          </span>
        </div>

        <nav
          role="tablist"
          aria-label={t('top.workspaceSwitcherAria')}
          className="flex h-full shrink-0 items-stretch gap-1 sm:gap-3"
        >
          {tabOptions.map((opt, idx) => {
            const active = opt.value === activeView;
            return (
              <button
                key={opt.value}
                ref={(el) => {
                  tabButtonRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                onClick={() => onChangeView(opt.value)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                className="relative inline-flex h-full shrink-0 items-center gap-1.5 px-1.5 text-[12px] whitespace-nowrap transition-colors duration-150 hover:text-[var(--text-primary)] sm:px-2"
                style={{
                  color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                  fontWeight: active ? 600 : 400,
                }}
              >
                {opt.label}
                {active ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-0.5 bottom-[-1px] left-0.5 h-[1.5px] rounded-full"
                    style={{ backgroundColor: 'var(--accent-brand)' }}
                  />
                ) : null}
              </button>
            );
          })}
        </nav>

        <span
          aria-hidden="true"
          className="hidden h-4 w-px shrink-0 sm:inline-block"
          style={{ backgroundColor: 'var(--border-hairline)' }}
        />

        <button
          type="button"
          onClick={onOpenCommandPalette}
          className="kairos-btn flex h-[27px] min-w-0 items-center gap-1.5 rounded-[5px] border border-transparent px-2 text-[12px]"
          style={{
            backgroundColor: 'transparent',
            color: 'var(--text-primary)',
          }}
          title={t('top.commandPaletteTitle')}
        >
          <Search
            className="hidden h-3 w-3 shrink-0 sm:inline-block"
            style={{ color: 'var(--text-muted)' }}
          />
          <span className="tabular-nums truncate font-medium">
            {cleanSymbol(activeSymbol)}
          </span>
          <kbd className="kairos-kbd hidden shrink-0 gap-0.5 sm:inline-flex">
            <Command className="h-2.5 w-2.5" aria-hidden="true" />
            <span>K</span>
          </kbd>
        </button>

        <button
          type="button"
          onClick={onOpenSettings}
          className="kairos-btn hidden h-[27px] shrink-0 items-center gap-1 rounded-[5px] border border-transparent px-1.5 font-mono text-[10px] font-medium uppercase tracking-wider sm:inline-flex"
          style={{
            color: 'var(--text-muted)',
          }}
          title={t('top.marketBadgeTitle', { exchange: marketLabel })}
        >
          <span
            className="inline-block h-1.5 w-1.5 rounded-full opacity-75"
            style={{ backgroundColor: 'var(--accent-brand)' }}
          />
          <span>{marketExchange.toUpperCase()}</span>
        </button>
      </div>

      {/* Center: Compact pulse indicator on narrow viewports + full MarketPulse & Top-3 movers on md+ */}
      <div className="flex min-w-0 items-center justify-center gap-1.5">
        {/* Compact pulse badge for < md viewports when active or locked */}
        {alertPill.live ? (
          <div
            className="flex shrink-0 items-center gap-1 rounded-[6px] px-2 py-0.5 text-[11px] font-medium tabular-nums md:hidden"
            style={{
              backgroundColor: alertPill.bg,
              color: alertPill.color,
            }}
            title={alertPill.title}
          >
            <span className="relative flex h-1.5 w-1.5 shrink-0">
              <span
                className="kairos-pulse-ring absolute inline-flex h-full w-full rounded-full"
                style={{ backgroundColor: alertPill.color }}
              />
              <span
                className="relative inline-flex h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: alertPill.color }}
              />
            </span>
            <span className="whitespace-nowrap">{alertPill.shortText}</span>
          </div>
        ) : null}

        {/* Full pulse capsule on md+ */}
        <div
          className="hidden shrink-0 items-center gap-1.5 rounded-[6px] px-2.5 py-0.5 text-[11px] font-medium tabular-nums transition-colors duration-150 md:flex"
          style={{
            backgroundColor: alertPill.bg,
            color: alertPill.color,
          }}
          title={alertPill.title}
        >
          {alertPill.live ? (
            <span className="relative flex h-2 w-2 shrink-0 items-center justify-center">
              <span
                className="kairos-pulse-ring absolute inline-flex h-full w-full rounded-full"
                style={{ backgroundColor: alertPill.color }}
              />
              <span
                className="relative inline-flex h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: alertPill.color }}
              />
            </span>
          ) : lockedCount > 0 || cooldownCount > 0 ? (
            <ShieldAlert className="h-3 w-3 shrink-0" />
          ) : (
            <Activity className="h-3 w-3 shrink-0" />
          )}
          <span className="whitespace-nowrap">{alertPill.text}</span>
        </div>

        {moverChips.length > 0 ? (
          <div className="hidden min-w-0 items-center gap-1 lg:flex">
            {moverChips.map((chip) => {
              const ret = Number(chip.return_pct ?? 0);
              const isSelected = sameSymbol(chip.symbol, activeSymbol);
              return (
                <button
                  key={chip.symbol}
                  type="button"
                  onClick={() => onSelectSymbol?.(chip.symbol)}
                  className="kairos-btn tabular-nums flex shrink-0 items-center gap-1 rounded-[5px] border px-1.5 py-0.5 text-[11px]"
                  style={{
                    backgroundColor: isSelected ? 'var(--bg-elevated)' : 'var(--bg-canvas)',
                    borderColor: isSelected ? 'var(--accent-brand)' : 'var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                  title={t('top.moverChipTitle', {
                    symbol: cleanSymbol(chip.symbol),
                    rel: `${chip.relative_pct >= 0 ? '+' : ''}${Number(chip.relative_pct ?? 0).toFixed(2)}`,
                  })}
                >
                  <span className="font-medium">{shortTicker(chip.symbol)}</span>
                  <span style={{ color: ret >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}>
                    {ret >= 0 ? '+' : ''}
                    {ret.toFixed(2)}%
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* Right: Language, Shortcuts, Theme & Settings */}
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={toggleLocale}
          className="kairos-btn flex h-7 items-center gap-0.5 rounded-[5px] border border-transparent px-2 text-[11px] font-medium"
          title={t('top.langToggleTitle')}
          aria-label={t('top.langToggleAria')}
        >
          <span
            style={{
              color: locale === 'zh' ? 'var(--text-primary)' : 'var(--text-muted)',
            }}
          >
            中
          </span>
          <span style={{ color: 'var(--border-strong)' }}>/</span>
          <span
            style={{
              color: locale === 'en' ? 'var(--text-primary)' : 'var(--text-muted)',
            }}
          >
            EN
          </span>
        </button>

        {onOpenShortcuts ? (
          <button
            type="button"
            onClick={onOpenShortcuts}
            className="kairos-btn hidden h-7 w-7 items-center justify-center rounded-[6px] border border-transparent sm:flex"
            style={{ color: 'var(--text-secondary)' }}
            title={t('top.shortcutsTitle')}
            aria-label={t('top.shortcutsAria')}
          >
            <Keyboard className="h-3.5 w-3.5" />
          </button>
        ) : null}

        <button
          type="button"
          onClick={onToggleTheme}
          className="kairos-btn flex h-7 w-7 items-center justify-center rounded-[6px] border border-transparent"
          style={{ color: 'var(--text-secondary)' }}
          title={isLightTheme(theme) ? t('top.themeToDark') : t('top.themeToLight')}
          aria-label={t('top.themeAria')}
        >
          {isLightTheme(theme) ? (
            <Sun className="h-3.5 w-3.5" />
          ) : (
            <Moon className="h-3.5 w-3.5" />
          )}
        </button>

        <button
          type="button"
          onClick={onOpenSettings}
          data-account-configured={accountConfigured ? 'true' : 'false'}
          className="kairos-btn relative flex h-7 w-7 items-center justify-center rounded-[6px] border border-transparent"
          style={{
            color: accountConfigured ? 'var(--text-secondary)' : 'var(--state-warn)',
            backgroundColor: accountConfigured ? 'transparent' : 'var(--state-warn-soft)',
          }}
          title={
            accountConfigured
              ? t('top.settingsTitle', { exchange: exchangeLabel })
              : t('top.settingsUnconfiguredTitle', { exchange: exchangeLabel })
          }
          aria-label={t('top.settingsAria')}
        >
          <Settings className="h-3.5 w-3.5" />
          {!accountConfigured ? (
            <span
              aria-hidden="true"
              className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: 'var(--state-warn)' }}
            />
          ) : null}
        </button>
      </div>
    </header>
  );
};
