import React, { useEffect, useMemo, useState } from 'react';
import { Check, Crosshair, Eye, EyeOff, Plus, RefreshCw, Search, Users, X } from 'lucide-react';
import { ModalShell } from './ModalShell';
import { PaginationBar } from './PaginationBar';
import { TraderRowSkeleton } from './Skeleton';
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
  onToggleTrader: (
    trader: Pick<TraderProfile, 'id' | 'source' | 'external_id' | 'nickname'>,
  ) => void;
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
}) => {
  const { t } = useI18n();
  const [tab, setTab] = useState<'board' | 'deliveries'>(() =>
    selected.length > 0 ? 'deliveries' : 'board',
  );
  const [sourceFilter, setSourceFilter] = useState<TraderSource | 'all'>('all');
  const [sortBy, setSortBy] = useState<'roi' | 'pnl' | 'winrate' | 'aum'>('roi');
  const [searchQuery, setSearchQuery] = useState('');
  const [boardList, setBoardList] = useState<TraderProfile[]>([]);
  const [boardPage, setBoardPage] = useState(1);
  const [deliveryPage, setDeliveryPage] = useState(1);
  const [loadingBoard, setLoadingBoard] = useState(true);
  const [boardLoaded, setBoardLoaded] = useState(false);
  const [boardErr, setBoardErr] = useState<string | null>(null);
  const [customSource, setCustomSource] = useState<TraderSource>('hyperliquid');
  const [customId, setCustomId] = useState('');
  const [onlyCurrentSymbol, setOnlyCurrentSymbol] = useState(false);

  useEffect(() => {
    if (!open) return;
    const ac = new AbortController();
    setLoadingBoard(true);
    const timer = window.setTimeout(
      async () => {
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
            setBoardLoaded(true);
            if (res.traders.length === 0 && res.warnings && res.warnings.length > 0) {
              setBoardErr(res.warnings[0]);
            }
          }
        } catch (err) {
          if (!ac.signal.aborted) {
            setBoardLoaded(true);
            setBoardErr(err instanceof Error ? err.message : String(err));
          }
        } finally {
          if (!ac.signal.aborted) {
            setLoadingBoard(false);
          }
        }
      },
      searchQuery.trim() ? 220 : 0,
    );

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
    <ModalShell
      onClose={onClose}
      title={t('traders.panelTitle')}
      icon={<Users className="h-3.5 w-3.5" />}
      size="lg"
      bodyClassName=""
      titleMeta={
        <span
          className="rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
          style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-secondary)' }}
        >
          {t('traders.selectedCount', { count: selected.length })}
        </span>
      }
      headerActions={
        <>
          <button
            type="button"
            onClick={onToggleEnabled}
            className="flex items-center gap-1.5 rounded-[6px] px-2.5 py-1 text-[11.5px] font-medium transition-colors"
            style={{
              backgroundColor: enabled ? 'var(--bg-active)' : 'transparent',
              color: enabled ? 'var(--text-primary)' : 'var(--text-muted)',
            }}
          >
            {enabled ? (
              <Eye className="h-3.5 w-3.5" style={{ color: 'var(--accent-brand)' }} />
            ) : (
              <EyeOff className="h-3.5 w-3.5" />
            )}
            <span>{enabled ? t('traders.toggleOn') : t('traders.toggleOff')}</span>
          </button>

          <button
            type="button"
            onClick={() => onRefreshRecords(true)}
            disabled={loadingRecords || selected.length === 0}
            className="kairos-btn grid h-7 w-7 place-items-center rounded-[6px] border border-transparent hover:bg-[var(--bg-hover)] disabled:opacity-40"
            style={{ color: 'var(--text-secondary)' }}
            title={t('traders.loadingRecords')}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingRecords ? 'animate-spin' : ''}`} />
          </button>
        </>
      }
      subHeader={
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-5"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex items-center gap-4">
            {(
              [
                { id: 'board', label: t('traders.tabBoard') },
                {
                  id: 'deliveries',
                  label: `${t('traders.tabDeliveries')} (${mergedDeliveries.length})`,
                },
              ] as const
            ).map((item) => {
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className="relative py-2.5 text-[12px] font-medium transition-colors"
                  style={{ color: active ? 'var(--text-primary)' : 'var(--text-muted)' }}
                >
                  {item.label}
                  {active ? (
                    <span
                      aria-hidden="true"
                      className="absolute right-0 bottom-0 left-0 h-[1.5px]"
                      style={{ backgroundColor: 'var(--accent-brand)' }}
                    />
                  ) : null}
                </button>
              );
            })}
          </div>

          {selected.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 py-1.5">
              {selected.map((sel) => (
                <span
                  key={sel.id}
                  className="flex items-center gap-1 rounded-[5px] py-0.5 pr-0.5 pl-2 text-[11px]"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <span
                    className="inline-block h-1.5 w-1.5 rounded-full"
                    style={{ backgroundColor: sel.colorVar }}
                  />
                  <span className="max-w-[84px] truncate">{sel.nickname}</span>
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
                    className="grid h-5 w-5 place-items-center rounded-[4px] hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          ) : null}
        </div>
      }
    >
      {tab === 'board' ? (
        <div className="flex flex-col text-[12px]">
          {/* Source filter + Sort + Search */}
          <div
            className="flex flex-wrap items-center gap-2 border-b px-5 py-2.5"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div className="inline-flex items-center gap-0.5 text-[11.5px]">
              {(['all', 'imported', 'binance', 'okx', 'hyperliquid'] as const).map((src) => {
                const active = sourceFilter === src;
                return (
                  <button
                    key={src}
                    type="button"
                    onClick={() => setSourceFilter(src)}
                    className="rounded-[5px] px-2 py-1 font-medium transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                      color: active ? 'var(--text-primary)' : 'var(--text-muted)',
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

            <div className="relative min-w-[160px] flex-1">
              <Search
                className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2"
                style={{ color: 'var(--text-muted)' }}
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('traders.searchPlaceholder')}
                className="w-full rounded-[6px] border py-1.5 pr-2.5 pl-8 text-[12px] outline-none focus:border-[var(--accent-brand)]"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>

            <select
              aria-label="Sort"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as 'roi' | 'pnl' | 'winrate' | 'aum')}
              className="rounded-[6px] border px-2 py-1.5 text-[11.5px]"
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
          </div>

          {/* Selection shortcuts */}
          <div className="flex items-center justify-between gap-2 px-5 py-2 text-[11px]">
            <span style={{ color: 'var(--text-muted)' }}>
              {t('traders.maxSelected', { count: MAX_SELECTED_TRADERS })}
            </span>
            <div className="flex items-center gap-3">
              <button
                type="button"
                disabled={
                  loadingBoard ||
                  selected.length >= MAX_SELECTED_TRADERS ||
                  !boardList.some((trader) => !selectedMap.has(trader.id))
                }
                onClick={() => onSelectTraders(boardList)}
                className="font-medium disabled:opacity-35 hover:underline"
                style={{ color: 'var(--accent-brand-text)' }}
              >
                {t('traders.selectAll')}
              </button>
              <button
                type="button"
                disabled={selected.length === 0}
                onClick={onClearTraders}
                className="font-medium disabled:opacity-35 hover:underline"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('traders.clearAll')}
              </button>
            </div>
          </div>

          {/* Hairline Board rows (paginated, no scrollbar) */}
          {(() => {
            const pageSize = 7;
            const totalPages = Math.max(1, Math.ceil(boardList.length / pageSize));
            const safePage = Math.min(Math.max(1, boardPage), totalPages);
            const pageBoard = boardList.slice((safePage - 1) * pageSize, safePage * pageSize);
            return (
              <>
                <div
                  className="min-h-0 flex-1 overflow-hidden border-t"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  {(loadingBoard || !boardLoaded) && boardList.length === 0 ? (
                    <TraderRowSkeleton count={6} />
                  ) : boardList.length === 0 ? (
                    <div
                      className="py-10 text-center text-[12px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {boardErr ? `${boardErr}` : t('traders.emptyBoard')}
                    </div>
                  ) : (
                    pageBoard.map((tr) => {
                      const pinned = selectedMap.get(tr.id);
                      return (
                        <button
                          key={tr.id}
                          type="button"
                          aria-pressed={Boolean(pinned)}
                          disabled={!pinned && selected.length >= MAX_SELECTED_TRADERS}
                          onClick={() => onToggleTrader(tr)}
                          className="kairos-list-item flex w-full items-center justify-between gap-3 border-b px-5 py-2.5 text-left transition-colors last:border-b-0 hover:bg-[var(--bg-hover)] disabled:opacity-45"
                          style={{
                            backgroundColor: pinned ? 'var(--bg-active)' : 'transparent',
                            borderColor: 'var(--border-hairline)',
                          }}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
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
                              className="truncate text-[12.5px] font-medium"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {tr.nickname}
                            </span>
                            <span
                              className="shrink-0 text-[11px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {sourceLabel(
                                tr.source,
                                t('traders.sourceImported'),
                                t('traders.sourceSnapshot'),
                              )}
                            </span>
                          </div>

                          <div className="flex shrink-0 items-center gap-4 font-mono text-[11.5px] tabular-nums">
                            <span
                              className="font-medium"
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
                              className="w-[68px] text-right"
                              style={{
                                color: tr.pnl_30d >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                              }}
                            >
                              {fmtCompactUsd(tr.pnl_30d, true)}
                            </span>
                            <span
                              className="hidden w-[44px] text-right sm:inline"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {tr.win_rate > 0 ? `${tr.win_rate.toFixed(0)}%` : '--'}
                            </span>
                            <span
                              className="hidden w-[58px] text-right sm:inline"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {fmtCompactUsd(tr.aum)}
                            </span>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
                <PaginationBar
                  page={safePage}
                  pageSize={pageSize}
                  totalItems={boardList.length}
                  onChangePage={setBoardPage}
                />
              </>
            );
          })()}

          {/* Subtle manual add strip */}
          <div
            className="flex items-center gap-2 border-t px-5 py-2.5"
            style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
          >
            <select
              aria-label="Source"
              value={customSource}
              onChange={(e) => setCustomSource(e.target.value as TraderSource)}
              className="rounded-[6px] border px-2 py-1.5 text-[11.5px]"
              style={{
                backgroundColor: 'var(--bg-surface)',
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
              className="min-w-0 flex-1 rounded-[6px] border px-2.5 py-1.5 font-mono text-[11.5px] outline-none focus:border-[var(--accent-brand)]"
              style={{
                backgroundColor: 'var(--bg-surface)',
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
              className="flex shrink-0 items-center gap-1 rounded-[6px] border px-2.5 py-1.5 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-elevated)] disabled:opacity-40"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-primary)',
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t('traders.customAdd')}</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-0 text-[12px]">
          <div
            className="flex items-center justify-between gap-2 border-b px-5 py-2.5"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div className="flex items-center gap-1 text-[11.5px]">
              <button
                type="button"
                onClick={() => setOnlyCurrentSymbol(false)}
                className="rounded-[5px] px-2.5 py-1 font-medium transition-colors"
                style={{
                  backgroundColor: !onlyCurrentSymbol ? 'var(--bg-active)' : 'transparent',
                  color: !onlyCurrentSymbol ? 'var(--text-primary)' : 'var(--text-muted)',
                }}
              >
                {t('traders.filterAllSymbols')}
              </button>
              <button
                type="button"
                onClick={() => setOnlyCurrentSymbol(true)}
                className="rounded-[5px] px-2.5 py-1 font-mono font-medium transition-colors"
                style={{
                  backgroundColor: onlyCurrentSymbol ? 'var(--bg-active)' : 'transparent',
                  color: onlyCurrentSymbol ? 'var(--text-primary)' : 'var(--text-muted)',
                }}
              >
                {t('traders.filterSymbol')} ({stripQuote(activeSymbol)})
              </button>
            </div>

            {hiddenSelectedNames.length > 0 ? (
              <span className="text-[11px]" style={{ color: 'var(--state-warn)' }}>
                {hiddenSelectedNames.join(', ')}: {t('traders.hiddenRecords')}
              </span>
            ) : null}
          </div>

          {selected.length === 0 ? (
            <div className="py-8 text-center" style={{ color: 'var(--text-muted)' }}>
              {t('traders.emptySelected', { count: MAX_SELECTED_TRADERS })}
            </div>
          ) : (
            (() => {
              const combinedItems: Array<
                | { kind: 'pos'; key: string; pos: (typeof mergedPositions)[number] }
                | { kind: 'del'; key: string; del: (typeof mergedDeliveries)[number] }
              > = [
                ...mergedPositions.map((p, idx) => ({
                  kind: 'pos' as const,
                  key: `${p.trader_id}-${p.symbol}-${idx}`,
                  pos: p,
                })),
                ...mergedDeliveries.map((d) => ({
                  kind: 'del' as const,
                  key: d.id,
                  del: d,
                })),
              ];
              const pageSize = 7;
              const totalPages = Math.max(1, Math.ceil(combinedItems.length / pageSize));
              const safePage = Math.min(Math.max(1, deliveryPage), totalPages);
              const pageItems = combinedItems.slice((safePage - 1) * pageSize, safePage * pageSize);
              const visiblePositions = pageItems
                .filter(
                  (x): x is { kind: 'pos'; key: string; pos: (typeof mergedPositions)[number] } =>
                    x.kind === 'pos',
                )
                .map((x) => x.pos);
              const visibleDeliveries = pageItems
                .filter(
                  (x): x is { kind: 'del'; key: string; del: (typeof mergedDeliveries)[number] } =>
                    x.kind === 'del',
                )
                .map((x) => x.del);
              return (
                <>
                  <div
                    className="min-h-0 flex-1 overflow-hidden border-t"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    {visiblePositions.map((p, idx) => (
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
                          <span
                            className="truncate font-sans font-medium"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {p.trader_name}
                          </span>
                          <span
                            className="rounded px-1 py-0.5 text-[9px] font-semibold"
                            style={{
                              backgroundColor:
                                p.side === 'long'
                                  ? 'var(--candle-bull-soft)'
                                  : 'var(--candle-bear-soft)',
                              color:
                                p.side === 'long' ? 'var(--candle-bull)' : 'var(--candle-bear)',
                            }}
                          >
                            LIVE {p.side === 'long' ? 'L' : 'S'}{' '}
                            {p.leverage > 0 ? `${Math.round(p.leverage)}x` : ''}
                          </span>
                          <span style={{ color: 'var(--text-secondary)' }}>
                            {stripQuote(p.symbol)}
                          </span>
                          <span style={{ color: 'var(--text-muted)' }}>
                            @ {fmtPrice(p.entry_price)}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <span
                            style={{
                              color: p.unrealized_pnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                            }}
                          >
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
                      loadingRecords ? (
                        <TraderRowSkeleton count={5} />
                      ) : (
                        <div
                          className="py-10 text-center text-[12px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {t('traders.noDeliveries')}
                        </div>
                      )
                    ) : (
                      visibleDeliveries.map((d) => (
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
                              <span
                                className="font-sans font-medium"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                {d.trader_name}
                              </span>
                              <span
                                className="rounded px-1 py-0.5 text-[9px] font-semibold"
                                style={{
                                  backgroundColor:
                                    d.side === 'long'
                                      ? 'var(--candle-bull-soft)'
                                      : 'var(--candle-bear-soft)',
                                  color:
                                    d.side === 'long' ? 'var(--candle-bull)' : 'var(--candle-bear)',
                                }}
                              >
                                {d.side === 'long' ? 'L' : 'S'}
                                {d.leverage > 0 ? ` ${Math.round(d.leverage)}x` : ''}
                              </span>
                              <span style={{ color: 'var(--text-primary)' }}>
                                {stripQuote(d.symbol)}
                              </span>
                              <span style={{ color: 'var(--text-muted)' }}>
                                {fmtStampShort(d.open_time)}
                              </span>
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
                  <PaginationBar
                    page={safePage}
                    pageSize={pageSize}
                    totalItems={combinedItems.length}
                    onChangePage={setDeliveryPage}
                  />
                </>
              );
            })()
          )}
        </div>
      )}
    </ModalShell>
  );
};
