import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FileSpreadsheet,
  Loader2,
  Upload,
} from 'lucide-react';
import { ModalShell } from './ModalShell';
import { SegmentedControl, type SegmentedOption } from './SegmentedControl';
import { useI18n } from '../i18n';
import type { DeskClient } from '../services/deskClient';
import type {
  ImportPersonalTradesResponse,
  ImportTraderResponse,
} from '../types/kairos';
import { fmtDateTimeSec, fmtPrice, fmtUsd } from '../utils/format';
import {
  parseTraderImportFile,
  type ParsedTraderImport,
} from '../utils/traderImport';

export type TraderImportDestination = 'personal' | 'trader';

export interface TraderImportModalProps {
  open: boolean;
  onClose: () => void;
  client: DeskClient;
  defaultDestination?: TraderImportDestination;
  onImported: (result: ImportTraderResponse) => void;
  onPersonalImported?: (result: ImportPersonalTradesResponse) => void;
}

function fmtShortDate(epochSec: number): string {
  const full = fmtDateTimeSec(epochSec);
  return full.length >= 10 ? full.slice(0, 10) : full;
}

function computePreviewStats(parsed: ParsedTraderImport) {
  const { deliveries } = parsed;
  if (deliveries.length === 0) {
    return null;
  }

  let minTs = Infinity;
  let maxTs = -Infinity;
  let pnlCount = 0;
  let wins = 0;
  const symbolCounts = new Map<string, number>();

  for (const d of deliveries) {
    if (d.open_time > 0 && d.open_time < minTs) minTs = d.open_time;
    const end = d.close_time > 0 ? d.close_time : d.open_time;
    if (end > maxTs) maxTs = end;
    symbolCounts.set(d.symbol, (symbolCounts.get(d.symbol) ?? 0) + 1);
    if (d.realized_pnl != null && Number.isFinite(d.realized_pnl)) {
      pnlCount += 1;
      if (d.realized_pnl > 0) wins += 1;
    } else if (d.roi_pct != null && Number.isFinite(d.roi_pct)) {
      pnlCount += 1;
      if (d.roi_pct > 0) wins += 1;
    }
  }

  const topSymbols = [...symbolCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([sym, count]) => ({ sym, count }));

  return {
    dateRange:
      Number.isFinite(minTs) && Number.isFinite(maxTs)
        ? minTs === maxTs
          ? fmtShortDate(minTs)
          : `${fmtShortDate(minTs)} – ${fmtShortDate(maxTs)}`
        : '—',
    winRatePct: pnlCount > 0 ? (wins / pnlCount) * 100 : null,
    topSymbols,
    samples: deliveries.slice(0, 3),
  };
}

export const TraderImportModal: React.FC<TraderImportModalProps> = ({
  open,
  onClose,
  client,
  defaultDestination = 'personal',
  onImported,
  onPersonalImported,
}) => {
  const { t } = useI18n();
  const [destination, setDestination] = useState<TraderImportDestination>(defaultDestination);
  const [dragging, setDragging] = useState(false);
  const [filename, setFilename] = useState('');
  const [parsed, setParsed] = useState<ParsedTraderImport | null>(null);
  const [nickname, setNickname] = useState('');
  const [warningsOpen, setWarningsOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const nicknameInputRef = useRef<HTMLInputElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const timer = window.setTimeout(() => closeBtnRef.current?.focus(), 10);
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onEsc, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('keydown', onEsc, true);
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) {
        requestAnimationFrame(() => prev.focus());
      }
    };
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    setDestination(defaultDestination);
    setDragging(false);
    setFilename('');
    setParsed(null);
    setNickname('');
    setWarningsOpen(false);
    setSubmitting(false);
    setErrorMsg(null);
  }, [open, defaultDestination]);

  const destinationOptions = useMemo<ReadonlyArray<SegmentedOption<TraderImportDestination>>>(
    () => [
      {
        value: 'personal',
        label: t('review.import.destPersonal'),
        activeColor: 'var(--accent-brand)',
      },
      {
        value: 'trader',
        label: t('review.import.destTrader'),
        activeColor: 'var(--accent-brand)',
      },
    ],
    [t],
  );

  const previewStats = useMemo(
    () => (parsed ? computePreviewStats(parsed) : null),
    [parsed],
  );

  const ingestFile = useCallback(async (file: File) => {
    setErrorMsg(null);
    setWarningsOpen(false);
    try {
      const text = await file.text();
      const result = parseTraderImportFile(text, file.name);
      setFilename(file.name);
      setParsed(result);
      setNickname((prev) => prev.trim() || result.suggestedName);
      if (result.deliveries.length === 0) {
        setWarningsOpen(result.warnings.length > 0);
      } else {
        window.setTimeout(() => nicknameInputRef.current?.focus(), 20);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) void ingestFile(file);
    },
    [ingestFile],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setDragging(false);
      const file = e.dataTransfer.files?.[0];
      if (file) void ingestFile(file);
    },
    [ingestFile],
  );

  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!parsed || parsed.deliveries.length === 0) {
        setErrorMsg(t('review.import.noValidRows'));
        return;
      }
      const cleanName = nickname.trim();
      if (destination === 'trader' && !cleanName) {
        setErrorMsg(t('review.import.needNickname'));
        nicknameInputRef.current?.focus();
        return;
      }
      setSubmitting(true);
      setErrorMsg(null);
      try {
        if (destination === 'personal') {
          const res = await client.importPersonalTrades({
            source_label: cleanName || filename || 'csv_import',
            deliveries: parsed.deliveries,
          });
          onPersonalImported?.(res);
        } else {
          const res = await client.importTraderDeliveries({
            nickname: cleanName,
            deliveries: parsed.deliveries,
          });
          onImported(res);
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
    },
    [client, destination, filename, nickname, onImported, onPersonalImported, parsed, t],
  );

  if (!open) return null;

  const canSubmit =
    Boolean(
      parsed &&
        parsed.deliveries.length > 0 &&
        (destination === 'personal' || nickname.trim().length > 0),
    ) && !submitting;

  return (
    <ModalShell
      onClose={onClose}
      title={t('review.import.title')}
      subtitle={t('review.import.subtitle')}
      icon={<Upload className="h-3.5 w-3.5" />}
      closeAriaLabel={t('review.import.cancel')}
      closeBtnRef={closeBtnRef}
      size="md"
      maxHeightClass="max-h-[88dvh]"
      bodyClassName="space-y-3.5 p-4"
      asFormSubmit={handleSubmit}
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="kairos-btn rounded-[6px] border px-3 py-1.5 text-[12px] font-medium"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            {t('review.import.cancel')}
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="kairos-press flex items-center gap-1.5 rounded-[6px] px-3.5 py-1.5 text-[12px] font-semibold disabled:opacity-45"
            style={{
              backgroundColor: 'var(--accent-brand)',
              color: 'var(--bg-canvas)',
            }}
          >
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            <span>
              {submitting ? t('review.import.submitting') : t('review.import.submit')}
            </span>
          </button>
        </>
      }
    >
          {/* Destination toggle: My personal account vs Public trader profile */}
          <div className="space-y-1.5">
            <span
              className="block text-[11px] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('review.import.destLabel')}
            </span>
            <SegmentedControl<TraderImportDestination>
              options={destinationOptions}
              value={destination}
              onChange={setDestination}
              size="xs"
              fullWidth
            />
            {destination === 'personal' ? (
              <p className="text-[10.5px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                {t('review.import.personalHint')}
              </p>
            ) : null}
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,.json,.tsv,text/csv,application/json,text/tab-separated-values"
            className="hidden"
            onChange={handleFileChange}
          />

          {/* Drop zone / Selected file bar */}
          {!parsed ? (
            <div
              role="button"
              tabIndex={0}
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setDragging(false);
              }}
              onDrop={handleDrop}
              className="flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-[8px] border border-dashed px-4 py-8 text-center transition-colors"
              style={{
                backgroundColor: dragging ? 'var(--accent-brand-soft)' : 'var(--bg-canvas)',
                borderColor: dragging ? 'var(--accent-brand)' : 'var(--border-strong)',
              }}
            >
              <Upload
                className="h-5 w-5"
                style={{ color: dragging ? 'var(--accent-brand-text)' : 'var(--text-secondary)' }}
              />
              <span
                className="text-[12px] font-medium"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('review.import.dropHint')}
              </span>
              <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {t('review.import.dropSub')}
              </span>
            </div>
          ) : (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setDragging(false);
              }}
              onDrop={handleDrop}
              className="flex items-center justify-between gap-2 rounded-[8px] border px-3 py-2"
              style={{
                backgroundColor: dragging ? 'var(--accent-brand-soft)' : 'var(--bg-canvas)',
                borderColor: dragging ? 'var(--accent-brand)' : 'var(--border-hairline)',
              }}
            >
              <div className="flex min-w-0 items-center gap-2">
                <FileSpreadsheet
                  className="h-4 w-4 shrink-0"
                  style={{ color: 'var(--accent-brand-text)' }}
                />
                <span
                  className="truncate font-mono text-[11px] font-medium"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {filename}
                </span>
              </div>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="kairos-btn shrink-0 rounded-[5px] border px-2 py-1 text-[10px] font-medium"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-secondary)',
                }}
              >
                {t('review.import.replaceFile')}
              </button>
            </div>
          )}

          {/* One-line format hint */}
          <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            {t('review.import.formatHint')}
          </p>

          {/* Nickname / Source label input */}
          <label className="block space-y-1">
            <span
              className="block text-[11px] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              {destination === 'personal'
                ? t('review.import.sourceLabel')
                : t('review.import.nicknameLabel')}
            </span>
            <input
              ref={nicknameInputRef}
              type="text"
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder={
                destination === 'personal'
                  ? t('review.import.sourcePlaceholder')
                  : t('review.import.nicknamePlaceholder')
              }
              className="w-full rounded-[6px] border px-2.5 py-1.5 text-[12px] outline-none"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-primary)',
              }}
            />
          </label>

          {/* Instant parsed preview card */}
          {parsed ? (
            <div
              className="overflow-hidden rounded-[8px] border"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
              }}
            >
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-[11px]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                }}
              >
                <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                  {t('review.import.previewTitle')}
                </span>
                <div className="flex items-center gap-2 font-mono text-[10px] tabular-nums">
                  <span
                    className="rounded px-1.5 py-0.5 font-medium"
                    style={{
                      backgroundColor:
                        parsed.deliveries.length > 0
                          ? 'var(--candle-bull-soft)'
                          : 'var(--candle-bear-soft)',
                      color:
                        parsed.deliveries.length > 0
                          ? 'var(--pnl-pos)'
                          : 'var(--pnl-neg)',
                    }}
                  >
                    {t('review.import.validCount', { count: parsed.deliveries.length })}
                  </span>
                  {parsed.skipped > 0 ? (
                    <span
                      className="rounded px-1.5 py-0.5 font-medium"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        color: 'var(--state-warn)',
                      }}
                    >
                      {t('review.import.skippedCount', { count: parsed.skipped })}
                    </span>
                  ) : null}
                </div>
              </div>

              {previewStats ? (
                <div className="space-y-2.5 p-3">
                  {/* Summary metrics */}
                  <div className="grid grid-cols-3 gap-2 text-[11px]">
                    <div>
                      <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        {t('review.import.dateRange')}
                      </div>
                      <div
                        className="mt-0.5 font-mono text-[11px] tabular-nums"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {previewStats.dateRange}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        {t('review.import.winRate')}
                      </div>
                      <div
                        className="mt-0.5 font-mono text-[11px] tabular-nums"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {previewStats.winRatePct != null
                          ? `${previewStats.winRatePct.toFixed(1)}%`
                          : '—'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        {t('review.import.topSymbols')}
                      </div>
                      <div
                        className="mt-0.5 truncate font-mono text-[10px] tabular-nums"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {previewStats.topSymbols
                          .map((item) => `${item.sym}(${item.count})`)
                          .join(' · ')}
                      </div>
                    </div>
                  </div>

                  {/* Sample first 3 rows */}
                  <div
                    className="overflow-hidden rounded-[6px] border"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border-hairline)',
                    }}
                  >
                    <div
                      className="grid grid-cols-[minmax(0,1.2fr)_56px_minmax(0,1.5fr)_84px] gap-2 border-b px-2.5 py-1 text-[10px]"
                      style={{
                        borderColor: 'var(--border-hairline)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      <span>{t('review.import.colSymbol')}</span>
                      <span>{t('review.import.colSide')}</span>
                      <span>{t('review.import.colEntryExit')}</span>
                      <span className="text-right">{t('review.import.colPnl')}</span>
                    </div>
                    <div
                      className="divide-y font-mono text-[10px] tabular-nums"
                      style={{ borderColor: 'var(--border-hairline)' }}
                    >
                      {previewStats.samples.map((row, idx) => {
                        const isShort = row.side === 'short';
                        const hasPnl = row.realized_pnl != null;
                        const hasRoi = row.roi_pct != null;
                        const win = hasPnl
                          ? row.realized_pnl! >= 0
                          : hasRoi
                            ? row.roi_pct! >= 0
                            : true;
                        return (
                          <div
                            key={`${row.symbol}-${row.open_time}-${idx}`}
                            className="grid grid-cols-[minmax(0,1.2fr)_56px_minmax(0,1.5fr)_84px] items-center gap-2 px-2.5 py-1.5"
                            style={{ borderColor: 'var(--border-hairline)' }}
                          >
                            <span
                              className="truncate font-semibold"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {row.symbol}
                            </span>
                            <span
                              className="w-fit rounded px-1 py-0.5 text-[9px] font-medium"
                              style={{
                                backgroundColor: isShort
                                  ? 'var(--candle-bear-soft)'
                                  : 'var(--candle-bull-soft)',
                                color: isShort ? 'var(--pnl-neg)' : 'var(--pnl-pos)',
                              }}
                            >
                              {isShort ? t('review.dir.short') : t('review.dir.long')}
                            </span>
                            <span
                              className="truncate"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {fmtPrice(row.entry_price)} → {fmtPrice(row.exit_price)}
                            </span>
                            <span
                              className="text-right font-medium"
                              style={{
                                color:
                                  hasPnl || hasRoi
                                    ? win
                                      ? 'var(--pnl-pos)'
                                      : 'var(--pnl-neg)'
                                    : 'var(--text-muted)',
                              }}
                            >
                              {hasPnl
                                ? fmtUsd(row.realized_pnl!, true)
                                : hasRoi
                                  ? `${row.roi_pct! >= 0 ? '+' : ''}${row.roi_pct!.toFixed(1)}%`
                                  : '—'}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              ) : (
                <div
                  className="px-3 py-4 text-center text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {t('review.import.noValidRows')}
                </div>
              )}

              {/* Collapsible warnings */}
              {parsed.warnings.length > 0 ? (
                <div
                  className="border-t"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <button
                    type="button"
                    onClick={() => setWarningsOpen((v) => !v)}
                    className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[10px]"
                    style={{ color: 'var(--state-warn)' }}
                  >
                    {warningsOpen ? (
                      <ChevronDown className="h-3 w-3 shrink-0" />
                    ) : (
                      <ChevronRight className="h-3 w-3 shrink-0" />
                    )}
                    <AlertTriangle className="h-3 w-3 shrink-0" />
                    <span>
                      {t('review.import.warningsToggle', { count: parsed.warnings.length })}
                    </span>
                  </button>
                  {warningsOpen ? (
                    <ul
                      className="max-h-[120px] space-y-0.5 overflow-y-auto px-3 pb-2.5 font-mono text-[10px]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {parsed.warnings.map((w, idx) => (
                        <li key={idx} className="truncate" title={w}>
                          {w}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {errorMsg ? (
            <div
              className="rounded-[6px] border px-3 py-2 text-[11px]"
              role="alert"
              style={{
                backgroundColor: 'var(--candle-bear-soft)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--pnl-neg)',
              }}
            >
              {errorMsg}
            </div>
          ) : null}
    </ModalShell>
  );
};
