import React, { useState } from 'react';
import {
  ArrowUpRight,
  Eye,
  EyeOff,
  Layers,
  Lock,
  Minus,
  Palette,
  Redo2,
  Ruler,
  SlidersHorizontal,
  Square,
  Trash2,
  TrendingDown,
  TrendingUp,
  Undo2,
  Unlock,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type {
  ChartDrawingItem,
  ChartDrawingStyle,
  DrawingKind,
  DrawingLineStyle,
} from '../types/kairos';
import { fmtPrice } from '../utils/format';

export interface DrawingObjectTreeDrawerProps {
  open: boolean;
  onClose: () => void;
  symbol: string;
  drawings: readonly ChartDrawingItem[];
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onUpdateMeta: (
    id: number,
    patch: {
      label?: string;
      style?: ChartDrawingStyle;
      hidden?: boolean;
      locked?: boolean;
    },
  ) => void;
  onDelete: (id: number) => void;
  onEraseAll: () => void;
}

const COLOR_SWATCHES: ReadonlyArray<{ id: string; label: string; cssVar: string }> = [
  { id: 'info', label: 'Info', cssVar: 'var(--accent-info)' },
  { id: 'brand', label: 'Brand', cssVar: 'var(--accent-brand)' },
  { id: 'bull', label: 'Bull', cssVar: 'var(--candle-bull)' },
  { id: 'bear', label: 'Bear', cssVar: 'var(--candle-bear)' },
  { id: 'warn', label: 'Warn', cssVar: 'var(--state-warn)' },
  { id: 'primary', label: 'Text', cssVar: 'var(--text-primary)' },
];

const LINE_WIDTHS = [1, 1.5, 2, 3] as const;
const LINE_STYLES: ReadonlyArray<{ id: DrawingLineStyle; labelZh: string; labelEn: string }> = [
  { id: 'solid', labelZh: '实线', labelEn: 'Solid' },
  { id: 'dashed', labelZh: '虚线', labelEn: 'Dashed' },
  { id: 'dotted', labelZh: '点线', labelEn: 'Dotted' },
];

function kindIcon(kind: DrawingKind): React.ReactNode {
  switch (kind) {
    case 'hline':
      return <Minus className="h-3.5 w-3.5" />;
    case 'ruler':
      return <Ruler className="h-3.5 w-3.5" />;
    case 'trend':
      return <TrendingUp className="h-3.5 w-3.5" />;
    case 'ray':
      return <ArrowUpRight className="h-3.5 w-3.5" />;
    case 'region':
      return <Square className="h-3.5 w-3.5" />;
    case 'fib':
      return <SlidersHorizontal className="h-3.5 w-3.5" />;
    case 'long_rr':
      return <TrendingUp className="h-3.5 w-3.5" style={{ color: 'var(--candle-bull)' }} />;
    case 'short_rr':
      return <TrendingDown className="h-3.5 w-3.5" style={{ color: 'var(--candle-bear)' }} />;
  }
}

function kindDefaultLabel(kind: DrawingKind, zh: boolean): string {
  switch (kind) {
    case 'hline':
      return zh ? '水平线' : 'H-Line';
    case 'ruler':
      return zh ? '测距尺' : 'Ruler';
    case 'trend':
      return zh ? '趋势线' : 'Trend';
    case 'ray':
      return zh ? '射线' : 'Ray';
    case 'region':
      return zh ? '区间框' : 'Region';
    case 'fib':
      return zh ? '斐波那契' : 'Fib';
    case 'long_rr':
      return zh ? '做多 R:R' : 'Long R:R';
    case 'short_rr':
      return zh ? '做空 R:R' : 'Short R:R';
  }
}

function drawingSummary(d: ChartDrawingItem): string {
  if (d.points.length === 0) return '';
  if ((d.kind === 'long_rr' || d.kind === 'short_rr') && d.points.length >= 3) {
    const entry = d.points[0].price;
    const sl = d.points[1].price;
    const tp = d.points[2].price;
    const risk = Math.abs(entry - sl);
    const rr = risk > 1e-12 ? Math.abs(tp - entry) / risk : 0;
    return `${fmtPrice(entry)} · ${rr.toFixed(2)}R`;
  }
  return fmtPrice(d.points[0].price);
}

export const DrawingObjectTreeDrawer: React.FC<DrawingObjectTreeDrawerProps> = ({
  open,
  onClose,
  symbol,
  drawings,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onUpdateMeta,
  onDelete,
  onEraseAll,
}) => {
  const { locale } = useI18n();
  const zh = locale === 'zh';
  const [expandedStyleId, setExpandedStyleId] = useState<number | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [draftLabel, setDraftLabel] = useState('');

  if (!open) return null;

  const commitLabel = (d: ChartDrawingItem) => {
    const next = draftLabel.trim();
    setEditingId(null);
    if (next !== (d.label ?? '')) {
      onUpdateMeta(d.id, { label: next });
    }
  };

  return (
    <aside
      aria-label={zh ? '画线对象树' : 'Object Tree'}
      className="kairos-floating kairos-animate-popover fixed top-[88px] right-3 bottom-4 z-40 flex w-[320px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-[10px] border shadow-xl"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div
        className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <Layers className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent-brand)' }} />
          <span className="truncate text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {zh ? '对象树' : 'Object Tree'}
          </span>
          <span
            className="rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
            style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
          >
            {symbol.replace(/:USDT$/, '')} · {drawings.length}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={!canUndo}
            onClick={onUndo}
            title={zh ? '撤销 (Ctrl+Z)' : 'Undo (Ctrl+Z)'}
            className="rounded p-1 transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-35"
            style={{ color: 'var(--text-secondary)' }}
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={!canRedo}
            onClick={onRedo}
            title={zh ? '重做 (Ctrl+Y)' : 'Redo (Ctrl+Y)'}
            className="rounded p-1 transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-35"
            style={{ color: 'var(--text-secondary)' }}
          >
            <Redo2 className="h-3.5 w-3.5" />
          </button>
          {drawings.length > 0 ? (
            <button
              type="button"
              onClick={onEraseAll}
              title={zh ? '清空当前标的画线' : 'Clear all drawings for symbol'}
              className="rounded p-1 transition-colors hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--candle-bear)' }}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            aria-label={zh ? '关闭' : 'Close'}
            className="rounded p-1 transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {drawings.length === 0 ? (
          <div
            className="flex h-36 flex-col items-center justify-center gap-1.5 text-center text-[11.5px]"
            style={{ color: 'var(--text-muted)' }}
          >
            <Layers className="h-5 w-5 opacity-40" />
            <span>{zh ? '当前标的暂无画线' : 'No drawings on this symbol'}</span>
            <span className="text-[10.5px] opacity-75">
              {zh ? '使用图表工具栏画线，支持 Ctrl+Z / Ctrl+Y 撤销重做' : 'Use chart drawing tools · Ctrl+Z / Ctrl+Y to undo/redo'}
            </span>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {drawings.map((d) => {
              const isStyleOpen = expandedStyleId === d.id;
              const isEditing = editingId === d.id;
              const activeColor = d.style?.color ?? 'info';
              const activeWidth = d.style?.line_width ?? 1.5;
              const activeLineStyle = d.style?.line_style ?? 'solid';

              return (
                <div
                  key={d.id}
                  className="rounded-[7px] border p-2 transition-colors"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    borderColor: isStyleOpen ? 'var(--accent-brand)' : 'var(--border-hairline)',
                    opacity: d.hidden ? 0.55 : 1,
                  }}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className="shrink-0" style={{ color: 'var(--text-secondary)' }}>
                        {kindIcon(d.kind)}
                      </span>
                      {isEditing ? (
                        <input
                          type="text"
                          value={draftLabel}
                          autoFocus
                          onChange={(e) => setDraftLabel(e.target.value)}
                          onBlur={() => commitLabel(d)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') commitLabel(d);
                            if (e.key === 'Escape') setEditingId(null);
                          }}
                          className="min-w-0 flex-1 rounded border px-1.5 py-0.5 text-[11.5px] outline-none"
                          style={{
                            backgroundColor: 'var(--bg-canvas)',
                            borderColor: 'var(--accent-brand)',
                            color: 'var(--text-primary)',
                          }}
                        />
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingId(d.id);
                            setDraftLabel(d.label ?? '');
                          }}
                          title={zh ? '点击重命名' : 'Click to rename'}
                          className="min-w-0 flex-1 truncate text-left text-[11.5px] font-medium hover:underline"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {d.label || kindDefaultLabel(d.kind, zh)}
                        </button>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() => setExpandedStyleId(isStyleOpen ? null : d.id)}
                        title={zh ? '样式设置' : 'Style'}
                        className="rounded p-1 transition-colors hover:bg-[var(--bg-hover)]"
                        style={{
                          color: isStyleOpen ? 'var(--accent-brand)' : 'var(--text-muted)',
                        }}
                      >
                        <Palette className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onUpdateMeta(d.id, { hidden: !d.hidden })}
                        title={d.hidden ? (zh ? '显示' : 'Show') : zh ? '隐藏' : 'Hide'}
                        className="rounded p-1 transition-colors hover:bg-[var(--bg-hover)]"
                        style={{
                          color: d.hidden ? 'var(--state-warn)' : 'var(--text-secondary)',
                        }}
                      >
                        {d.hidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                      </button>
                      <button
                        type="button"
                        onClick={() => onUpdateMeta(d.id, { locked: !d.locked })}
                        title={d.locked ? (zh ? '解锁' : 'Unlock') : zh ? '锁定' : 'Lock'}
                        className="rounded p-1 transition-colors hover:bg-[var(--bg-hover)]"
                        style={{
                          color: d.locked ? 'var(--accent-brand)' : 'var(--text-secondary)',
                        }}
                      >
                        {d.locked ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(d.locked)}
                        onClick={() => onDelete(d.id)}
                        title={
                          d.locked
                            ? zh
                              ? '已锁定，无法删除'
                              : 'Locked — unlock to delete'
                            : zh
                              ? '删除'
                              : 'Delete'
                        }
                        className="rounded p-1 transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-30"
                        style={{ color: 'var(--candle-bear)' }}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  <div
                    className="mt-1 flex items-center justify-between font-mono text-[10px] tabular-nums"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <span>{kindDefaultLabel(d.kind, zh)}</span>
                    <span>{drawingSummary(d)}</span>
                  </div>

                  {isStyleOpen ? (
                    <div
                      className="mt-2 flex flex-col gap-2 border-t pt-2"
                      style={{ borderColor: 'var(--border-hairline)' }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          {zh ? '颜色' : 'Color'}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {COLOR_SWATCHES.map((sw) => {
                            const selected = activeColor === sw.id;
                            return (
                              <button
                                key={sw.id}
                                type="button"
                                aria-label={sw.label}
                                onClick={() =>
                                  onUpdateMeta(d.id, {
                                    style: { ...d.style, color: sw.id },
                                  })
                                }
                                className="h-4 w-4 rounded-full transition-transform hover:scale-110"
                                style={{
                                  backgroundColor: sw.cssVar,
                                  boxShadow: selected
                                    ? '0 0 0 2px var(--bg-elevated), 0 0 0 3.5px var(--text-primary)'
                                    : 'none',
                                }}
                              />
                            );
                          })}
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          {zh ? '线宽' : 'Width'}
                        </span>
                        <div className="flex items-center gap-1">
                          {LINE_WIDTHS.map((w) => {
                            const selected = Math.abs(activeWidth - w) < 0.1;
                            return (
                              <button
                                key={w}
                                type="button"
                                onClick={() =>
                                  onUpdateMeta(d.id, {
                                    style: { ...d.style, line_width: w },
                                  })
                                }
                                className="rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
                                style={{
                                  backgroundColor: selected ? 'var(--bg-active)' : 'var(--bg-canvas)',
                                  color: selected ? 'var(--text-primary)' : 'var(--text-secondary)',
                                  boxShadow: selected ? 'inset 0 0 0 1px var(--accent-brand)' : 'none',
                                }}
                              >
                                {w}px
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          {zh ? '线型' : 'Line'}
                        </span>
                        <div className="flex items-center gap-1">
                          {LINE_STYLES.map((ls) => {
                            const selected = activeLineStyle === ls.id;
                            return (
                              <button
                                key={ls.id}
                                type="button"
                                onClick={() =>
                                  onUpdateMeta(d.id, {
                                    style: { ...d.style, line_style: ls.id },
                                  })
                                }
                                className="rounded px-1.5 py-0.5 text-[10px]"
                                style={{
                                  backgroundColor: selected ? 'var(--bg-active)' : 'var(--bg-canvas)',
                                  color: selected ? 'var(--text-primary)' : 'var(--text-secondary)',
                                  boxShadow: selected ? 'inset 0 0 0 1px var(--accent-brand)' : 'none',
                                }}
                              >
                                {zh ? ls.labelZh : ls.labelEn}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
};
