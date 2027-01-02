import React, { useRef, useState } from 'react';
import { Bookmark, Plus, Trash2 } from 'lucide-react';
import { ConfirmActionButton } from './ConfirmActionButton';
import { FormFieldMessage, useFormFieldA11y } from './FormFieldError';
import { ModalShell } from './ModalShell';
import { useI18n } from '../i18n';
import type { TrainEventTone, TrainKeyEvent } from '../utils/trainEvents';

export interface KeyEventsPopoverProps {
  open: boolean;
  onClose: () => void;
  events: readonly TrainKeyEvent[];
  activeSymbol: string;
  showOnChart: boolean;
  onToggleShowOnChart: (next: boolean) => void;
  defaultTimeSec?: number;
  onAddEvent: (ev: TrainKeyEvent) => void;
  onDeleteEvent: (id: string) => void;
  onJumpEvent: (ev: TrainKeyEvent) => void;
  align?: 'left' | 'right';
}

function stripQuote(sym: string): string {
  return sym.replace(/:USDT$/i, '');
}

function toDateTimeLocalValue(epochSec: number): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return '';
  const d = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromDateTimeLocalValue(val: string): number | null {
  if (!val.trim()) return null;
  const ms = new Date(val).getTime();
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
}

function fmtClock(epochSec: number): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return '--';
  const d = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const KeyEventsPopover: React.FC<KeyEventsPopoverProps> = ({
  open,
  onClose,
  events,
  activeSymbol,
  showOnChart,
  onToggleShowOnChart,
  defaultTimeSec,
  onAddEvent,
  onDeleteEvent,
  onJumpEvent,
}) => {
  const { t } = useI18n();
  const [newTime, setNewTime] = useState<string>(() =>
    toDateTimeLocalValue(
      defaultTimeSec && defaultTimeSec > 0 ? defaultTimeSec : Math.floor(Date.now() / 1000),
    ),
  );
  const [newTitle, setNewTitle] = useState('');
  const [titleError, setTitleError] = useState(false);
  const [newNote, setNewNote] = useState('');
  const [newScope, setNewScope] = useState<'all' | 'symbol'>('all');
  const [newTone, setNewTone] = useState<TrainEventTone>('info');
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  const titleA11y = useFormFieldA11y({
    invalid: titleError,
    describedBy: [],
  });
  const titleDescribedBy = titleError
    ? titleA11y.errorId
    : !newTitle.trim()
      ? titleA11y.hintId
      : undefined;

  if (!open) return null;

  const submitEvent = () => {
    const trimmed = newTitle.trim();
    const ts =
      fromDateTimeLocalValue(newTime) ??
      (defaultTimeSec && defaultTimeSec > 0 ? defaultTimeSec : Math.floor(Date.now() / 1000));
    if (!trimmed) {
      setTitleError(true);
      titleInputRef.current?.focus();
      return;
    }
    if (ts <= 0) return;
    setTitleError(false);
    onAddEvent({
      id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time: ts,
      title: trimmed,
      note: newNote.trim(),
      symbol: newScope === 'symbol' ? activeSymbol : undefined,
      tone: newTone,
      builtin: false,
    });
    setNewTitle('');
    setNewNote('');
  };

  return (
    <ModalShell
      onClose={onClose}
      title={t('train.eventsTitle')}
      icon={<Bookmark className="h-3.5 w-3.5" />}
      size="md"
      bodyClassName=""
      headerActions={
        <label
          className="flex cursor-pointer items-center gap-1.5 rounded-[6px] border px-2 py-1 text-[11px]"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border-hairline)',
            color: 'var(--text-secondary)',
          }}
        >
          <input
            type="checkbox"
            checked={showOnChart}
            onChange={(e) => onToggleShowOnChart(e.target.checked)}
          />
          <span>{t('train.eventsShowOnChart')}</span>
        </label>
      }
    >

      {/* Add Custom Key Event Form */}
      <div
        className="space-y-1.5 border-b p-2.5 text-[10px]"
        style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
      >
        <div className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
          {t('train.eventsAddSection')}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            type="datetime-local"
            aria-label={t('train.timeLabel')}
            value={newTime}
            onChange={(e) => setNewTime(e.target.value)}
            className="rounded border px-1.5 py-1 font-mono text-[10px] tabular-nums"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          />
          <select
            aria-label="Scope"
            value={newScope}
            onChange={(e) => setNewScope(e.target.value === 'symbol' ? 'symbol' : 'all')}
            className="rounded border px-1.5 py-1 text-[10px]"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            <option value="all">{t('train.eventsScopeAll')}</option>
            <option value="symbol">
              {t('train.eventsScopeSymbol')} ({stripQuote(activeSymbol)})
            </option>
          </select>
          <select
            aria-label="Tone"
            value={newTone}
            onChange={(e) => setNewTone(e.target.value as TrainEventTone)}
            className="rounded border px-1.5 py-1 text-[10px]"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            <option value="info">{t('train.eventsToneInfo')}</option>
            <option value="warn">{t('train.eventsToneWarn')}</option>
            <option value="bear">{t('train.eventsToneBear')}</option>
            <option value="bull">{t('train.eventsToneBull')}</option>
          </select>
        </div>
        <div className="flex items-center gap-1.5">
          <input
            ref={titleInputRef}
            type="text"
            value={newTitle}
            onChange={(e) => {
              setNewTitle(e.target.value);
              if (titleError && e.target.value.trim()) {
                setTitleError(false);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                submitEvent();
              }
            }}
            aria-required="true"
            aria-invalid={titleError || undefined}
            aria-describedby={titleDescribedBy}
            placeholder={t('train.eventsTitlePlaceholder')}
            className="min-w-0 flex-1 rounded border px-2 py-1 text-[11px]"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: titleError ? 'var(--candle-bear)' : 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          />
          <button
            type="button"
            onClick={submitEvent}
            className="kairos-press flex shrink-0 items-center gap-1 rounded px-2.5 py-1 text-[10px] font-semibold"
            style={{
              backgroundColor: 'var(--accent-brand)',
              color: 'var(--bg-canvas)',
            }}
          >
            <Plus className="h-3 w-3" />
            <span>{t('train.eventsAddBtn')}</span>
          </button>
        </div>
        {titleError ? (
          <FormFieldMessage id={titleA11y.errorId} tone="error" live="alert" className="text-[10px]">
            {t('train.eventsTitleRequiredErr')}
          </FormFieldMessage>
        ) : !newTitle.trim() ? (
          <FormFieldMessage id={titleA11y.hintId} tone="info" live="off" className="text-[10px]">
            {t('train.eventsTitleRequiredHint')}
          </FormFieldMessage>
        ) : null}
        <input
          type="text"
          value={newNote}
          onChange={(e) => setNewNote(e.target.value)}
          placeholder={t('train.eventsNotePlaceholder')}
          className="w-full rounded border px-2 py-1 text-[10px]"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-hairline)',
            color: 'var(--text-secondary)',
          }}
        />
      </div>

      {/* Event List */}
      <div className="max-h-[300px] divide-y overflow-y-auto" style={{ borderColor: 'var(--border-hairline)' }}>
        {events.map((ev) => {
          const toneColor =
            ev.tone === 'bear'
              ? 'var(--candle-bear)'
              : ev.tone === 'bull'
                ? 'var(--candle-bull)'
                : ev.tone === 'warn'
                  ? 'var(--state-warn)'
                  : 'var(--accent-info)';
          return (
            <div
              key={ev.id}
              className="kairos-list-item kairos-row flex items-start justify-between gap-2 px-3 py-2 text-[10px]"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className="inline-block h-1.5 w-1.5 rounded-full"
                    style={{ backgroundColor: toneColor }}
                  />
                  <span className="font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>
                    {fmtClock(ev.time)}
                  </span>
                  <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {ev.title}
                  </span>
                  {ev.symbol ? (
                    <span
                      className="rounded px-1 py-0.5 font-mono text-[9px]"
                      style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}
                    >
                      {stripQuote(ev.symbol)}
                    </span>
                  ) : null}
                  <span
                    className="rounded px-1 py-0.5 text-[9px]"
                    style={{
                      backgroundColor: ev.builtin ? 'var(--bg-canvas)' : 'var(--accent-brand-soft)',
                      color: ev.builtin ? 'var(--text-muted)' : 'var(--accent-brand)',
                    }}
                  >
                    {ev.builtin ? t('train.eventsBuiltinBadge') : t('train.eventsCustomBadge')}
                  </span>
                </div>
                {ev.note ? (
                  <div className="leading-snug" style={{ color: 'var(--text-secondary)' }}>
                    {ev.note}
                  </div>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => onJumpEvent(ev)}
                  className="kairos-press rounded border px-2 py-0.5 text-[10px] font-medium"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--accent-info)',
                  }}
                >
                  {t('train.eventsJump')}
                </button>
                {!ev.builtin ? (
                  <ConfirmActionButton
                    onConfirm={() => onDeleteEvent(ev.id)}
                    label={<Trash2 className="h-3 w-3" />}
                    confirmLabel={t('train.eventsDeleteConfirm')}
                    ariaLabel={t('train.eventsDeleteAria', { title: ev.title })}
                    confirmAriaLabel={t('train.eventsDeleteConfirmAria', { title: ev.title })}
                    armedAnnouncement={t('train.eventsDeleteConfirmAria', { title: ev.title })}
                    className="kairos-btn rounded border border-transparent p-1 text-[10px] font-medium"
                    armedClassName="px-1.5 py-0.5"
                    style={{ color: 'var(--text-muted)' }}
                  />
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </ModalShell>
  );
};
