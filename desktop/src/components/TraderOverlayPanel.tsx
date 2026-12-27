import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Crosshair,
  Eye,
  EyeOff,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Users,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type { DeskClient } from '../services/deskClient';
import type {
  TraderDelivery,
  TraderLivePosition,
  TraderProfile,
  TraderRecordsResponse,
  TraderSource,
} from '../types/kairos';
import { MAX_SELECTED_TRADERS, type SelectedTraderEntry } from '../utils/traderOverlayStore';
import { fmtPrice, fmtUsd } from '../utils/format';

export interface TraderOverlayPanelProps {
  open: boolean;
  onClose: () => void;
  client: DeskClient;
  activeSymbol: string;
  mode: 'watch' | 'train';
  cursorTs?: number | null;
  enabled: boolean;
  onToggleEnabled: () => void;
  selected: readonly SelectedTraderEntry[];
  recordsByTrader: Record<string, TraderRecordsResponse>;
  loadingRecords: boolean;
  onToggleTrader: (trader: Pick<TraderProfile, 'id' | 'source' | 'external_id' | 'nickname'>) => void;
  onSelectTraders: (
    traders: readonly Pick<TraderProfile, 'id' | 'source' | 'external_id' | 'nickname'>[],
  ) => void;
  onClearTraders: () => void;
  onAddCustomTrader: (source: TraderSource, externalId: string) => void;
  onRefreshRecords: (force?: boolean) => void;
  onJumpToDelivery?: (symbol: string, openTimeSec: number, traderName: string) => void;
  onSwitchSymbol?: (symbol: string) => void;
  align?: 'left' | 'right';
}

function fmtCompactUsd(v: number, signed = false): string {
  if (!Number.isFinite(v)) return '--';
  const sign = signed ? (v > 0 ? '+' : v < 0 ? '-' : '') : v < 0 ? '-' : '';
  const abs = Math.abs(v);
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function fmtStampShort(epochSec: number): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return '--';
  const d = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function stripQuote(sym: string): string {
  return sym.replace(/:USDT$/i, '');
}

function sourceLabel(src: TraderSource, importedLabel: string, snapshotLabel: string): string {
  if (src === 'binance') return 'BN';
  if (src === 'okx') return 'OKX';
  if (src === 'imported') return importedLabel;
  if (src === 'snapshot') return snapshotLabel;
  return 'HL';
}

export const TraderOverlayPanel: React.FC<TraderOverlayPanelProps> = ({
  open,
  onClose,
  client,
  activeSymbol,
  mode,
  cursorTs,
  enabled,
  onToggleEnabled,
  selected,
  recordsByTrader,
  loadingRecords,
  onToggleTrader,
  onSelectTraders,
  onClearTraders,
  onAddCustomTrader,
  onRefreshRecords,
  onJumpToDelivery,
  onSwitchSymbol,
  align = 'right',
}) => {
  const { t } = useI18n();
  const [tab, setTab] = useState<'board' | 'deliveries'>(() =>
    selected.length > 0 ? 'deliveries' : 'board',
  );
  const [sourceFilter, setSourceFilter] = useState<TraderSource | 'all'>('all');
  const [sortBy, setSortBy] = useState<'roi' | 'pnl' | 'winrate' | 'aum'>('roi');
  const [searchQuery, setSearchQuery] = useState('');
  const [boardList, setBoardList] = useState<TraderProfile[]>([]);
  const [loadingBoard, setLoadingBoard] = useState(false);
  const [boardErr, setBoardErr] = useState<string | null>(null);
  const [customSource, setCustomSource] = useState<TraderSource>('hyperliquid');
  const [customId, setCustomId] = useState('');
  const [onlyCurrentSymbol, setOnlyCurrentSymbol] = useState(false);

  useEffect(() => {
    if (!open) return;
    const ac = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoadingBoard(true);
      setBoardErr(null);
      try {
        const res = await client.getPublicTraders({
          source: sourceFilter,
          sort: sortBy,
          q: searchQuery,
          limit: 80,
          signal: ac.signal,
        });
        if (!ac.signal.aborted) {
          setBoardList(res.traders);
          if (res.traders.length === 0 && res.warnings && res.warnings.length > 0) {
            setBoardErr(res.warnings[0]);
          }
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          setBoardErr(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!ac.signal.aborted) {
          setLoadingBoard(false);
        }
      }
    }, searchQuery.trim() ? 280 : 0);

    return () => {
      window.clearTimeout(timer);
      ac.abort();
    };
  }, [client, open, searchQuery, sortBy, sourceFilter]);

  const selectedMap = useMemo(() => {
    const m = new Map<string, SelectedTraderEntry>();
    for (const s of selected) m.set(s.id, s);
    return m;
  }, [selected]);

  const mergedPositions = useMemo(() => {
    if (mode === 'train') return [] as Array<TraderLivePosition & { colorVar: string }>;
    const out: Array<TraderLivePosition & { colorVar: string }> = [];
    for (const sel of selected) {
      const rec = recordsByTrader[sel.id];
      if (!rec) continue;
      for (const p of rec.positions) {
        if (onlyCurrentSymbol && p.symbol !== activeSymbol) continue;
        out.push({ ...p, colorVar: sel.colorVar });
      }
    }
    return out;
  }, [activeSymbol, mode, onlyCurrentSymbol, recordsByTrader, selected]);

  const mergedDeliveries = useMemo(() => {
    const out: Array<TraderDelivery & { colorVar: string }> = [];
    for (const sel of selected) {
      const rec = recordsByTrader[sel.id];
      if (!rec) continue;
      for (const d of rec.deliveries) {
        if (onlyCurrentSymbol && d.symbol !== activeSymbol) continue;
        if (mode === 'train' && cursorTs && cursorTs > 0 && d.open_time > cursorTs) {
          continue;
        }
        out.push({ ...d, colorVar: sel.colorVar });
      }
    }
    out.sort((a, b) => b.open_time - a.open_time);
    return out;
  }, [activeSymbol, cursorTs, mode, onlyCurrentSymbol, recordsByTrader, selected]);

  const hiddenSelectedNames = useMemo(() => {
    const names: string[] = [];
    for (const sel of selected) {
      if (recordsByTrader[sel.id]?.hidden) {
        names.push(sel.nickname);
      }
    }
    return names;
  }, [recordsByTrader, selected]);

  if (!open) return null;

  return (
    <div
      className={`kairos-floating kairos-animate-popover absolute top-1 ${
        align === 'left' ? 'left-3' : 'right-3'
      } z-[65] w-[620px] max-w-[calc(100vw-24px)] rounded-[8px]`}
      role="dialog"
      aria-label={t('traders.panelTitle')}
    >
      {/* Header */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-[11px]"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <div className="flex items-center gap-2 font-semibold">
          <Users className="h-3.5 w-3.5" style={{ color: 'var(--accent-brand)' }} />
          <span>{t('traders.panelTitle')}</span>
          <span
            className="rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
            style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-secondary)' }}
          >
            {t('traders.selectedCount', { count: selected.length })}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleEnabled}
            className="kairos-press flex items-center gap-1 rounded-[5px] border px-2 py-0.5 text-[10px] font-semibold"
            style={{
              backgroundColor: enabled ? 'var(--accent-brand-soft)' : 'var(--bg-canvas)',
              borderColor: enabled ? 'var(--accent-brand)' : 'var(--border-hairline)',
              color: enabled ? 'var(--accent-brand)' : 'var(--text-muted)',
            }}
          >
            {enabled ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
            <span>{enabled ? t('traders.toggleOn') : t('traders.toggleOff')}</span>
          </button>

          <button
            type="button"
            onClick={() => onRefreshRecords(true)}
            disabled={loadingRecords || selected.length === 0}
            className="kairos-btn rounded-[5px] border border-transparent p-1 disabled:opacity-40"
            style={{ color: 'var(--text-secondary)' }}
            title={t('traders.loadingRecords')}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingRecords ? 'animate-spin' : ''}`} />
          </button>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="kairos-btn rounded-[5px] border border-transparent p-1"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Sub-Tabs & Selected Chips */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-[10px]"
        style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
      >
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setTab('board')}
            className="kairos-btn rounded-[5px] border px-2 py-0.5 font-medium"
            style={{
              backgroundColor: tab === 'board' ? 'var(--bg-elevated)' : 'transparent',
              borderColor: tab === 'board' ? 'var(--accent-brand)' : 'transparent',
              color: tab === 'board' ? 'var(--text-primary)' : 'var(--text-secondary)',
            }}
          >
            {t('traders.tabBoard')}
          </button>
          <button
            type="button"
            onClick={() => setTab('deliveries')}
            className="kairos-btn rounded-[5px] border px-2 py-0.5 font-medium"
            style={{
              backgroundColor: tab === 'deliveries' ? 'var(--bg-elevated)' : 'transparent',
              borderColor: tab === 'deliveries' ? 'var(--accent-brand)' : 'transparent',
              color: tab === 'deliveries' ? 'var(--text-primary)' : 'var(--text-secondary)',
            }}
          >
            {t('traders.tabDeliveries')} ({mergedDeliveries.length})
          </button>
        </div>

        {selected.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1">
            {selected.map((sel) => (
              <span
                key={sel.id}
                className="flex items-center gap-1 rounded-[4px] border py-0.5 pr-0.5 pl-1.5 text-[10px]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              >
                <span
                  className="inline-block h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: sel.colorVar }}
                />
                <span className="max-w-[82px] truncate">{sel.nickname}</span>
                <button
                  type="button"
                  onClick={() =>
                    onToggleTrader({
                      id: sel.id,
                      source: sel.source,
                      external_id: sel.externalId,
                      nickname: sel.nickname,
                    })
                  }
                  aria-label={t('traders.removeTrader', { name: sel.nickname })}
                  title={t('traders.removeTrader', { name: sel.nickname })}
                  className="kairos-btn grid h-6 w-6 place-items-center rounded-[3px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <X className="h-2.5 w-2.5" aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
      </div>

      {tab === 'board' ? (
        <div className="space-y-2 p-2.5 text-[10px]">
          {/* Source filter + Sort + Search */}
          <div className="flex flex-wrap items-center gap-1.5">
            <div
              className="inline-flex items-center rounded-[5px] border p-0.5"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
            >
              {(['all', 'imported', 'binance', 'okx', 'hyperliquid'] as const).map((src) => {
                const active = sourceFilter === src;
                return (
                  <button
                    key={src}
                    type="button"
                    onClick={() => setSourceFilter(src)}
                    className="rounded-[4px] px-2 py-0.5 font-medium"
                    style={{
                      backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
                      color: active ? 'var(--accent-brand)' : 'var(--text-secondary)',
                    }}
                  >
                    {src === 'all'
                      ? t('traders.sourceAll')
                      : src === 'imported'
                        ? t('traders.sourceImported')
                        : src === 'binance'
                          ? 'Binance'
                          : src === 'okx'
                            ? 'OKX'
                            : 'Hyperliquid'}
                  </button>
                );
              })}
            </div>

            <select
              aria-label="Sort"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as 'roi' | 'pnl' | 'winrate' | 'aum')}
              className="rounded-[5px] border px-1.5 py-1 text-[10px]"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-secondary)',
              }}
            >
              <option value="roi">{t('traders.sortRoi')}</option>
              <option value="pnl">{t('traders.sortPnl')}</option>
              <option value="winrate">{t('traders.sortWin')}</option>
              <option value="aum">{t('traders.sortAum')}</option>
            </select>

            <div className="relative min-w-[160px] flex-1">
              <Search
                className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2"
                style={{ color: 'var(--text-muted)' }}
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('traders.searchPlaceholder')}
                className="w-full rounded-[5px] border py-1 pr-2 pl-6 text-[10px]"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>
          </div>

          {/* Manual add by wallet / trader code */}
          <div className="flex items-center gap-1.5">
            <select
              aria-label="Source"
              value={customSource}
              onChange={(e) => setCustomSource(e.target.value as TraderSource)}
              className="rounded-[5px] border px-1.5 py-1 text-[10px]"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-secondary)',
              }}
            >
              <option value="hyperliquid">Hyperliquid</option>
              <option value="okx">OKX</option>
              <option value="binance">Binance</option>
            </select>
            <input
              type="text"
              value={customId}
              onChange={(e) => setCustomId(e.target.value)}
              placeholder={t('traders.customPlaceholder')}
              className="min-w-0 flex-1 rounded-[5px] border px-2 py-1 font-mono text-[10px]"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-primary)',
              }}
            />
            <button
              type="button"
              disabled={!customId.trim()}
              onClick={() => {
                onAddCustomTrader(customSource, customId);
                setCustomId('');
                setTab('deliveries');
              }}
              className="kairos-press flex shrink-0 items-center gap-1 rounded-[5px] px-2.5 py-1 font-semibold disabled:opacity-45"
              style={{ backgroundColor: 'var(--accent-brand)', color: 'var(--bg-canvas)' }}
            >
              <Plus className="h-3 w-3" />
              <span>{t('traders.customAdd')}</span>
            </button>
          </div>

          {/* Selection shortcuts + cap hint */}
          <div className="flex items-center justify-between gap-2">
            <span style={{ color: 'var(--text-muted)' }}>
              {t('traders.maxSelected', { count: MAX_SELECTED_TRADERS })}
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={
                  loadingBoard ||
                  selected.length >= MAX_SELECTED_TRADERS ||
                  !boardList.some((trader) => !selectedMap.has(trader.id))
                }
                onClick={() => onSelectTraders(boardList)}
                className="kairos-btn rounded-[5px] border px-2 py-0.5 font-medium disabled:opacity-40"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--accent-brand-text)',
                }}
              >
                {t('traders.selectAll')}
              </button>
              <button
                type="button"
                disabled={selected.length === 0}
                onClick={onClearTraders}
                className="kairos-btn rounded-[5px] border px-2 py-0.5 font-medium disabled:opacity-40"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-secondary)',
                }}
              >
                {t('traders.clearAll')}
              </button>
            </div>
          </div>

          {/* Board rows */}
          <div
            className="max-h-[280px] divide-y overflow-y-auto rounded-[6px] border"
            style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
          >
            {loadingBoard && boardList.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-8" style={{ color: 'var(--text-secondary)' }}>
                <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: 'var(--accent-brand)' }} />
                <span>{t('traders.loadingList')}</span>
              </div>
            ) : boardList.length === 0 ? (
              <div className="p-4 text-center" style={{ color: 'var(--text-muted)' }}>
                {boardErr ? `${boardErr}` : t('traders.emptyBoard')}
              </div>
            ) : (
              boardList.map((tr) => {
                const pinned = selectedMap.get(tr.id);
                return (
                  <button
                    key={tr.id}
                    type="button"
                    aria-pressed={Boolean(pinned)}
                    disabled={!pinned && selected.length >= MAX_SELECTED_TRADERS}
                    onClick={() => onToggleTrader(tr)}
                    className="kairos-list-item kairos-row flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left disabled:opacity-50"
                    style={{
                      backgroundColor: pinned ? 'var(--bg-elevated)' : 'transparent',
                      borderColor: 'var(--border-hairline)',
                    }}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border"
                        style={{
                          backgroundColor: pinned ? pinned.colorVar : 'transparent',
                          borderColor: pinned ? pinned.colorVar : 'var(--border-strong)',
                          color: 'var(--bg-canvas)',
                        }}
                      >
                        {pinned ? <Check className="h-2.5 w-2.5" /> : null}
                      </span>
                      <span
                        className="shrink-0 rounded px-1 py-0.5 font-mono text-[9px] font-semibold"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        {sourceLabel(
                          tr.source,
                          t('traders.sourceImported'),
                          t('traders.sourceSnapshot'),
                        )}
                      </span>
                      <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                        {tr.nickname}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-3 font-mono tabular-nums">
                      <span
                        className="font-semibold"
                        style={{
                          color: tr.snapshot
                            ? 'var(--text-muted)'
                            : tr.roi_30d >= 0
                              ? 'var(--pnl-pos)'
                              : 'var(--pnl-neg)',
                        }}
                      >
                        {tr.snapshot
                          ? t('traders.sourceSnapshot')
                          : `${tr.roi_30d >= 0 ? '+' : ''}${tr.roi_30d.toFixed(1)}%`}
                      </span>
                      <span
                        className="w-[62px] text-right"
                        style={{ color: tr.pnl_30d >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}
                      >
                        {fmtCompactUsd(tr.pnl_30d, true)}
                      </span>
                      <span className="hidden w-[44px] text-right sm:inline" style={{ color: 'var(--text-secondary)' }}>
                        {tr.win_rate > 0 ? `${tr.win_rate.toFixed(0)}%` : '--'}
                      </span>
                      <span className="hidden w-[58px] text-right sm:inline" style={{ color: 'var(--text-muted)' }}>
                        {fmtCompactUsd(tr.aum)}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-2 p-2.5 text-[10px]">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setOnlyCurrentSymbol(false)}
                className="kairos-btn rounded-[5px] border px-2 py-0.5"
                style={{
                  backgroundColor: !onlyCurrentSymbol ? 'var(--bg-elevated)' : 'transparent',
                  borderColor: !onlyCurrentSymbol ? 'var(--accent-brand)' : 'var(--border-hairline)',
                  color: !onlyCurrentSymbol ? 'var(--text-primary)' : 'var(--text-secondary)',
                }}
              >
                {t('traders.filterAllSymbols')}
              </button>
              <button
                type="button"
                onClick={() => setOnlyCurrentSymbol(true)}
                className="kairos-btn rounded-[5px] border px-2 py-0.5 font-mono"
                style={{
                  backgroundColor: onlyCurrentSymbol ? 'var(--bg-elevated)' : 'transparent',
                  borderColor: onlyCurrentSymbol ? 'var(--accent-brand)' : 'var(--border-hairline)',
                  color: onlyCurrentSymbol ? 'var(--text-primary)' : 'var(--text-secondary)',
                }}
              >
                {t('traders.filterSymbol')} ({stripQuote(activeSymbol)})
              </button>
            </div>

            {hiddenSelectedNames.length > 0 ? (
              <span style={{ color: 'var(--state-warn)' }}>
                {hiddenSelectedNames.join(', ')}: {t('traders.hiddenRecords')}
              </span>
            ) : null}
          </div>

          {selected.length === 0 ? (
            <div className="py-8 text-center" style={{ color: 'var(--text-muted)' }}>
              {t('traders.emptySelected', { count: MAX_SELECTED_TRADERS })}
            </div>
          ) : (
            <div
              className="max-h-[300px] divide-y overflow-y-auto rounded-[6px] border"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
            >
              {mergedPositions.map((p, idx) => (
                <div
                  key={`${p.trader_id}-${p.symbol}-${idx}`}
                  className="kairos-list-item flex items-center justify-between gap-2 px-2.5 py-1.5 font-mono tabular-nums"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className="inline-block h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: p.colorVar }}
                    />
                    <span className="truncate font-sans font-medium" style={{ color: 'var(--text-primary)' }}>
                      {p.trader_name}
                    </span>
                    <span
                      className="rounded px-1 py-0.5 text-[9px] font-semibold"
                      style={{
                        backgroundColor:
                          p.side === 'long' ? 'var(--candle-bull-soft)' : 'var(--candle-bear-soft)',
                        color: p.side === 'long' ? 'var(--candle-bull)' : 'var(--candle-bear)',
                      }}
                    >
                      LIVE {p.side === 'long' ? 'L' : 'S'} {p.leverage > 0 ? `${Math.round(p.leverage)}x` : ''}
                    </span>
                    <span style={{ color: 'var(--text-secondary)' }}>{stripQuote(p.symbol)}</span>
                    <span style={{ color: 'var(--text-muted)' }}>@ {fmtPrice(p.entry_price)}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span style={{ color: p.unrealized_pnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}>
                      {fmtUsd(p.unrealized_pnl, true)}
                    </span>
                    {onSwitchSymbol ? (
                      <button
                        type="button"
                        onClick={() => {
                          onSwitchSymbol(p.symbol);
                          onClose();
                        }}
                        className="kairos-btn rounded-[4px] border px-1.5 py-0.5 font-sans text-[10px]"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          borderColor: 'var(--border-hairline)',
                          color: 'var(--accent-info)',
                        }}
                      >
                        {t('traders.switchWatch')}
                      </button>
                    ) : null}
                  </div>
                </div>
              ))}

              {mergedDeliveries.length === 0 && mergedPositions.length === 0 ? (
                <div className="py-8 text-center" style={{ color: 'var(--text-muted)' }}>
                  {loadingRecords ? t('traders.loadingRecords') : t('traders.noDeliveries')}
                </div>
              ) : (
                mergedDeliveries.map((d) => (
                  <div
                    key={d.id}
                    className="kairos-list-item kairos-row flex items-center justify-between gap-2 px-2.5 py-1.5 font-mono tabular-nums"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: d.colorVar }}
                        />
                        <span className="font-sans font-medium" style={{ color: 'var(--text-primary)' }}>
                          {d.trader_name}
                        </span>
                        <span
                          className="rounded px-1 py-0.5 text-[9px] font-semibold"
                          style={{
                            backgroundColor:
                              d.side === 'long' ? 'var(--candle-bull-soft)' : 'var(--candle-bear-soft)',
                            color: d.side === 'long' ? 'var(--candle-bull)' : 'var(--candle-bear)',
                          }}
                        >
                          {d.side === 'long' ? 'L' : 'S'}
                          {d.leverage > 0 ? ` ${Math.round(d.leverage)}x` : ''}
                        </span>
                        <span style={{ color: 'var(--text-primary)' }}>{stripQuote(d.symbol)}</span>
                        <span style={{ color: 'var(--text-muted)' }}>{fmtStampShort(d.open_time)}</span>
                      </div>
                      <div style={{ color: 'var(--text-secondary)' }}>
                        {fmtPrice(d.entry_price)}
                        {d.exit_price > 0 ? ` -> ${fmtPrice(d.exit_price)}` : ''}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <div className="text-right">
                        <div
                          className="font-semibold"
                          style={{
                            color:
                              d.realized_pnl > 0
                                ? 'var(--pnl-pos)'
                                : d.realized_pnl < 0
                                  ? 'var(--pnl-neg)'
                                  : 'var(--text-secondary)',
                          }}
                        >
                          {fmtUsd(d.realized_pnl, true)} ({d.roi_pct >= 0 ? '+' : ''}
                          {d.roi_pct.toFixed(1)}%)
                        </div>
                      </div>

                      {onJumpToDelivery ? (
                        <button
                          type="button"
                          onClick={() => {
                            onJumpToDelivery(d.symbol, d.open_time, d.trader_name);
                            onClose();
                          }}
                          className="kairos-btn flex items-center gap-1 rounded-[4px] border px-1.5 py-0.5 font-sans text-[10px]"
                          style={{
                            backgroundColor: 'var(--bg-surface)',
                            borderColor: 'var(--border-hairline)',
                            color: 'var(--accent-brand)',
                          }}
                        >
                          <Crosshair className="h-2.5 w-2.5" />
                          <span>{t('traders.jumpTrain')}</span>
                        </button>
                      ) : onSwitchSymbol ? (
                        <button
                          type="button"
                          onClick={() => {
                            onSwitchSymbol(d.symbol);
                            onClose();
                          }}
                          className="kairos-btn rounded-[4px] border px-1.5 py-0.5 font-sans text-[10px]"
                          style={{
                            backgroundColor: 'var(--bg-surface)',
                            borderColor: 'var(--border-hairline)',
                            color: 'var(--accent-info)',
                          }}
                        >
                          {t('traders.switchWatch')}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
