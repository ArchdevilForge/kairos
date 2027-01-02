import React, { useEffect, useState } from 'react';
import { Bell, Pause, Play, Plus, Trash2, X } from 'lucide-react';
import { useI18n } from '../i18n';
import type {
  CreatePriceAlertRequest,
  PriceAlertCondition,
  PriceAlertItem,
  PriceAlertMode,
} from '../types/kairos';
import { fmtPrice } from '../utils/format';

export interface PriceAlertsDrawerProps {
  open: boolean;
  onClose: () => void;
  activeSymbol: string;
  latestPrice?: number | null;
  alerts: readonly PriceAlertItem[];
  onCreate: (req: CreatePriceAlertRequest) => Promise<void>;
  onToggleActive: (id: number, active: boolean) => Promise<void>;
  onDelete: (id: number) => Promise<void>;
}

export const PriceAlertsDrawer: React.FC<PriceAlertsDrawerProps> = ({
  open,
  onClose,
  activeSymbol,
  latestPrice,
  alerts,
  onCreate,
  onToggleActive,
  onDelete,
}) => {
  const { locale } = useI18n();
  const zh = locale === 'zh';

  const [condition, setCondition] = useState<PriceAlertCondition>('cross_above');
  const [targetPriceStr, setTargetPriceStr] = useState('');
  const [mode, setMode] = useState<PriceAlertMode>('one_shot');
  const [cooldownSecStr, setCooldownSecStr] = useState('300');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [filterActiveSymbol, setFilterActiveSymbol] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (latestPrice != null && Number.isFinite(latestPrice) && latestPrice > 0) {
      setTargetPriceStr(String(latestPrice));
    }
    setErrorMsg(null);
  }, [open, activeSymbol, latestPrice]);

  if (!open) return null;

  const cleanSym = activeSymbol.replace(/:USDT$/, '');
  const visibleAlerts = filterActiveSymbol
    ? alerts.filter((a) => a.symbol.toUpperCase() === activeSymbol.toUpperCase())
    : alerts;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const price = Number(targetPriceStr);
    if (!Number.isFinite(price) || price <= 0) {
      setErrorMsg(zh ? '请输入有效的目标价格' : 'Enter a valid target price > 0');
      return;
    }
    const cd = Math.max(10, Math.round(Number(cooldownSecStr) || 300));
    setSubmitting(true);
    try {
      await onCreate({
        symbol: activeSymbol,
        condition,
        target_price: price,
        mode,
        cooldown_sec: cd,
        note: note.trim(),
      });
      setNote('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : zh ? '创建失败' : 'Failed to create alert');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <aside
      aria-label={zh ? '价格预警' : 'Price Alerts'}
      className="kairos-floating kairos-animate-popover fixed top-[88px] right-3 bottom-4 z-40 flex w-[340px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-[10px] border shadow-xl"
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
          <Bell className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent-brand)' }} />
          <span className="truncate text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {zh ? '价格预警' : 'Price Alerts'}
          </span>
          <span
            className="rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
            style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
          >
            {alerts.filter((a) => a.active).length}/{alerts.length}
          </span>
        </div>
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

      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex shrink-0 flex-col gap-2 border-b p-3"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-mono font-semibold" style={{ color: 'var(--text-primary)' }}>
            {cleanSym}
          </span>
          {latestPrice != null && latestPrice > 0 ? (
            <span className="font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>
              {zh ? '最新价' : 'Last'} {fmtPrice(latestPrice)}
            </span>
          ) : null}
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => setCondition('cross_above')}
            className="rounded-[6px] border px-2 py-1 text-[11px] font-medium transition-colors"
            style={{
              backgroundColor:
                condition === 'cross_above' ? 'var(--bg-active)' : 'var(--bg-canvas)',
              borderColor:
                condition === 'cross_above' ? 'var(--candle-bull)' : 'var(--border-hairline)',
              color:
                condition === 'cross_above' ? 'var(--candle-bull)' : 'var(--text-secondary)',
            }}
          >
            {zh ? '上穿 (≥)' : 'Cross Above'}
          </button>
          <button
            type="button"
            onClick={() => setCondition('cross_below')}
            className="rounded-[6px] border px-2 py-1 text-[11px] font-medium transition-colors"
            style={{
              backgroundColor:
                condition === 'cross_below' ? 'var(--bg-active)' : 'var(--bg-canvas)',
              borderColor:
                condition === 'cross_below' ? 'var(--candle-bear)' : 'var(--border-hairline)',
              color:
                condition === 'cross_below' ? 'var(--candle-bear)' : 'var(--text-secondary)',
            }}
          >
            {zh ? '下穿 (≤)' : 'Cross Below'}
          </button>
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          <input
            type="number"
            step="any"
            value={targetPriceStr}
            onChange={(e) => setTargetPriceStr(e.target.value)}
            placeholder={zh ? '目标价格' : 'Target price'}
            className="rounded-[6px] border px-2 py-1 font-mono text-[11.5px] tabular-nums outline-none"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          />
          <select
            value={mode}
            onChange={(e) => setMode(e.target.value as PriceAlertMode)}
            className="rounded-[6px] border px-2 py-1 text-[11px] outline-none"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          >
            <option value="one_shot">{zh ? '单次触发' : 'One-shot'}</option>
            <option value="cooldown">{zh ? '冷却重复' : 'Cooldown'}</option>
          </select>
        </div>

        {mode === 'cooldown' ? (
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span style={{ color: 'var(--text-muted)' }}>
              {zh ? '冷却时间 (秒)' : 'Cooldown (sec)'}
            </span>
            <input
              type="number"
              min={10}
              step={10}
              value={cooldownSecStr}
              onChange={(e) => setCooldownSecStr(e.target.value)}
              className="w-24 rounded-[6px] border px-2 py-0.5 text-right font-mono text-[11px] tabular-nums outline-none"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-primary)',
              }}
            />
          </div>
        ) : null}

        <div className="flex items-center gap-1.5">
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={zh ? '备注（可选）' : 'Note (optional)'}
            className="min-w-0 flex-1 rounded-[6px] border px-2 py-1 text-[11px] outline-none"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          />
          <button
            type="submit"
            disabled={submitting}
            className="flex shrink-0 items-center gap-1 rounded-[6px] px-2.5 py-1 text-[11px] font-medium transition-opacity hover:opacity-90 disabled:opacity-50"
            style={{
              backgroundColor: 'var(--accent-brand)',
              color: 'var(--bg-canvas)',
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{zh ? '添加' : 'Add'}</span>
          </button>
        </div>

        {errorMsg ? (
          <div className="text-[11px]" style={{ color: 'var(--candle-bear)' }}>
            {errorMsg}
          </div>
        ) : null}
      </form>

      <div
        className="flex shrink-0 items-center justify-between border-b px-3 py-1.5 text-[10.5px]"
        style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-muted)' }}
      >
        <span>{zh ? `共 ${visibleAlerts.length} 条预警` : `${visibleAlerts.length} alerts`}</span>
        <button
          type="button"
          onClick={() => setFilterActiveSymbol((v) => !v)}
          className="rounded px-1.5 py-0.5 transition-colors hover:bg-[var(--bg-hover)]"
          style={{
            color: filterActiveSymbol ? 'var(--accent-brand)' : 'var(--text-secondary)',
          }}
        >
          {filterActiveSymbol
            ? zh
              ? `仅看 ${cleanSym}`
              : `${cleanSym} only`
            : zh
              ? '全部标的'
              : 'All symbols'}
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {visibleAlerts.length === 0 ? (
          <div
            className="flex h-32 flex-col items-center justify-center gap-1 text-center text-[11.5px]"
            style={{ color: 'var(--text-muted)' }}
          >
            <Bell className="h-5 w-5 opacity-40" />
            <span>{zh ? '暂无价格预警' : 'No price alerts yet'}</span>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {visibleAlerts.map((a) => {
              const isAbove = a.condition === 'cross_above';
              return (
                <div
                  key={a.id}
                  className="rounded-[7px] border p-2"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    borderColor: 'var(--border-hairline)',
                    opacity: a.active ? 1 : 0.6,
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        className="font-mono text-[11.5px] font-semibold"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {a.symbol.replace(/:USDT$/, '')}
                      </span>
                      <span
                        className="rounded px-1 py-0.5 font-mono text-[10px] tabular-nums"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          color: isAbove ? 'var(--candle-bull)' : 'var(--candle-bear)',
                        }}
                      >
                        {isAbove ? '≥' : '≤'} {fmtPrice(a.target_price)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() => void onToggleActive(a.id, !a.active)}
                        title={a.active ? (zh ? '暂停' : 'Pause') : zh ? '启用' : 'Resume'}
                        className="rounded p-1 transition-colors hover:bg-[var(--bg-hover)]"
                        style={{
                          color: a.active ? 'var(--accent-brand)' : 'var(--text-muted)',
                        }}
                      >
                        {a.active ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                      </button>
                      <button
                        type="button"
                        onClick={() => void onDelete(a.id)}
                        title={zh ? '删除' : 'Delete'}
                        className="rounded p-1 transition-colors hover:bg-[var(--bg-hover)]"
                        style={{ color: 'var(--candle-bear)' }}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                  <div
                    className="mt-1 flex items-center justify-between text-[10px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <span>
                      {a.mode === 'cooldown'
                        ? zh
                          ? `冷却 ${a.cooldown_sec}s`
                          : `Cooldown ${a.cooldown_sec}s`
                        : zh
                          ? '单次'
                          : 'One-shot'}
                      {' · '}
                      {a.active ? (zh ? '监控中' : 'Active') : zh ? '已暂停' : 'Paused'}
                      {a.trigger_count > 0
                        ? zh
                          ? ` · 已触发 ${a.trigger_count} 次`
                          : ` · Fired ${a.trigger_count}x`
                        : ''}
                    </span>
                  </div>
                  {a.note ? (
                    <div
                      className="mt-1 truncate text-[10.5px]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {a.note}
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
