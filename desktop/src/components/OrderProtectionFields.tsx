import { Crosshair } from 'lucide-react';
import { useI18n } from '../i18n';
import { fmtPctPoints, fmtUsd } from '../utils/format';

export interface OrderProtectionDistance {
  slDistPct: number | null;
  slEntryDistPct: number | null;
  slIsWide: boolean;
  slEstPnlUsd: number | null;
  tpDistPct: number | null;
  tpRMultiple: number | null;
}

export interface OrderProtectionFieldsProps {
  slInput: string;
  tpInput: string;
  onSlChange: (value: string) => void;
  onTpChange: (value: string) => void;
  isSlPickActive: boolean;
  isTpPickActive: boolean;
  onTogglePickMode: (target: 'sl' | 'tp') => void;
  distance: OrderProtectionDistance;
  slBeyondLiqWarn: boolean;
  slAriaLabel?: string;
  tpAriaLabel?: string;
}

export function OrderProtectionFields({
  slInput,
  tpInput,
  onSlChange,
  onTpChange,
  isSlPickActive,
  isTpPickActive,
  onTogglePickMode,
  distance,
  slBeyondLiqWarn,
  slAriaLabel,
  tpAriaLabel,
}: OrderProtectionFieldsProps) {
  const { t } = useI18n();

  return (
    <>
      <div
        className="grid grid-cols-2 gap-2 border-t pt-3"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <div className="space-y-1">
          <div className="flex items-center justify-between text-[10px]">
            <span style={{ color: 'var(--pnl-neg)' }}>{t('train.stopLoss')}</span>
            <button
              type="button"
              aria-pressed={isSlPickActive}
              onClick={() => onTogglePickMode('sl')}
              className="flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px]"
              style={{
                backgroundColor: isSlPickActive ? 'var(--candle-bear-soft)' : 'transparent',
                color: isSlPickActive ? 'var(--pnl-neg)' : 'var(--text-muted)',
              }}
            >
              <Crosshair className="h-2.5 w-2.5" />
              <span>{t('train.pickOnChart')}</span>
            </button>
          </div>
          <input
            type="text"
            aria-label={slAriaLabel}
            value={slInput}
            onChange={(e) => onSlChange(e.target.value)}
            placeholder={isSlPickActive ? t('train.pickingPrice') : '--'}
            className="w-full rounded-[4px] border px-2 py-1 font-mono text-[11px] tabular-nums"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: isSlPickActive ? 'var(--candle-bear)' : 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          />
          {distance.slDistPct != null ? (
            <div
              className="flex flex-wrap items-center gap-x-1 font-mono text-[10px] tabular-nums"
              style={{ color: distance.slIsWide ? 'var(--state-warn)' : 'var(--text-muted)' }}
              title={
                distance.slEntryDistPct != null
                  ? t('train.distFromEntry', { pct: fmtPctPoints(distance.slEntryDistPct) })
                  : undefined
              }
            >
              <span>{t('train.distFromMark', { pct: fmtPctPoints(distance.slDistPct) })}</span>
              {distance.slEstPnlUsd != null ? (
                <span>· {t('train.slEstLoss', { pnl: fmtUsd(distance.slEstPnlUsd, true) })}</span>
              ) : null}
              {distance.slIsWide ? (
                <span className="font-sans font-medium">{t('train.slWideHint')}</span>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="space-y-1">
          <div className="flex items-center justify-between text-[10px]">
            <span style={{ color: 'var(--pnl-pos)' }}>{t('train.takeProfit')}</span>
            <button
              type="button"
              aria-pressed={isTpPickActive}
              onClick={() => onTogglePickMode('tp')}
              className="flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px]"
              style={{
                backgroundColor: isTpPickActive ? 'var(--candle-bull-soft)' : 'transparent',
                color: isTpPickActive ? 'var(--pnl-pos)' : 'var(--text-muted)',
              }}
            >
              <Crosshair className="h-2.5 w-2.5" />
              <span>{t('train.pickOnChart')}</span>
            </button>
          </div>
          <input
            type="text"
            aria-label={tpAriaLabel}
            value={tpInput}
            onChange={(e) => onTpChange(e.target.value)}
            placeholder={isTpPickActive ? t('train.pickingPrice') : '--'}
            className="w-full rounded-[4px] border px-2 py-1 font-mono text-[11px] tabular-nums"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: isTpPickActive ? 'var(--candle-bull)' : 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          />
          {distance.tpDistPct != null ? (
            <div
              className="flex flex-wrap items-center gap-x-1 font-mono text-[10px] tabular-nums"
              style={{ color: 'var(--text-muted)' }}
            >
              <span>{t('train.distFromMark', { pct: fmtPctPoints(distance.tpDistPct) })}</span>
              {distance.tpRMultiple != null ? (
                <span style={{ color: 'var(--pnl-pos)' }}>
                  · {t('train.tpRMultiple', { r: distance.tpRMultiple.toFixed(2) })}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {slBeyondLiqWarn ? (
        <div
          className="rounded-[4px] border px-2 py-1 text-[10px]"
          style={{
            backgroundColor: 'var(--state-warn-soft)',
            borderColor: 'var(--state-warn)',
            color: 'var(--state-warn)',
          }}
        >
          {t('train.slBeyondLiq')}
        </div>
      ) : null}
    </>
  );
}
