import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Check,
  Download,
  Loader2,
  Plus,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type {
  TradeJournalEntry,
  TradeJournalSubjectKind,
  UpsertTradeJournalRequest,
} from '../types/kairos';

export interface ReviewJournalSubject {
  kind: TradeJournalSubjectKind;
  id: string;
  symbol: string;
  label?: string;
}

export interface ReviewJournalDrawerProps {
  open: boolean;
  onClose: () => void;
  subject: ReviewJournalSubject | null;
  entry: TradeJournalEntry | null;
  saving?: boolean;
  onSave: (req: UpsertTradeJournalRequest) => Promise<void>;
  onDelete: (kind: TradeJournalSubjectKind, id: string) => Promise<void>;
  onExport: (format: 'json' | 'csv') => Promise<void>;
}

const CHECKLIST_KEYS = [
  'followed_plan',
  'stop_respected',
  'proper_sizing',
  'valid_setup',
  'patient_entry',
] as const;

const PRESET_SETUP_TAGS = [
  'Breakout',
  'Pullback',
  'VWAP Reclaim',
  'Range Sweep',
  'Trend Continuation',
  'Squeeze',
];

const PRESET_MISTAKE_TAGS = [
  'FOMO',
  'Early Exit',
  'Moved Stop',
  'Oversized',
  'Chased Candle',
  'Revenge Trade',
];

function cleanSymbol(sym: string): string {
  return sym.replace(/:USDT$/i, '');
}

export const ReviewJournalDrawer: React.FC<ReviewJournalDrawerProps> = ({
  open,
  onClose,
  subject,
  entry,
  saving = false,
  onSave,
  onDelete,
  onExport,
}) => {
  const { t } = useI18n();
  const [notes, setNotes] = useState('');
  const [checklist, setChecklist] = useState<Record<string, boolean>>({});
  const [setupTags, setSetupTags] = useState<string[]>([]);
  const [mistakeTags, setMistakeTags] = useState<string[]>([]);
  const [setupInput, setSetupInput] = useState('');
  const [mistakeInput, setMistakeInput] = useState('');
  const [dirty, setDirty] = useState(false);
  const [exporting, setExporting] = useState<'json' | 'csv' | null>(null);
  const subjectKeyRef = useRef<string>('');

  const subjectKey = subject ? `${subject.kind}:${subject.id}` : '';

  useEffect(() => {
    subjectKeyRef.current = subjectKey;
    setNotes(entry?.notes ?? '');
    setChecklist(entry?.checklist ? { ...entry.checklist } : {});
    setSetupTags(entry?.setup_tags ? [...entry.setup_tags] : []);
    setMistakeTags(entry?.mistake_tags ? [...entry.mistake_tags] : []);
    setSetupInput('');
    setMistakeInput('');
    setDirty(false);
  }, [subjectKey, entry]);

  const toggleChecklist = useCallback((key: string) => {
    setChecklist((prev) => ({ ...prev, [key]: !prev[key] }));
    setDirty(true);
  }, []);

  const toggleTag = useCallback(
    (listSetter: React.Dispatch<React.SetStateAction<string[]>>, tag: string) => {
      const clean = tag.trim();
      if (!clean) return;
      listSetter((prev) => {
        const exists = prev.some((x) => x.toLowerCase() === clean.toLowerCase());
        return exists
          ? prev.filter((x) => x.toLowerCase() !== clean.toLowerCase())
          : [...prev, clean];
      });
      setDirty(true);
    },
    [],
  );

  const addCustomTag = useCallback(
    (
      raw: string,
      listSetter: React.Dispatch<React.SetStateAction<string[]>>,
      inputSetter: React.Dispatch<React.SetStateAction<string>>,
    ) => {
      const clean = raw.trim();
      if (!clean) return;
      listSetter((prev) =>
        prev.some((x) => x.toLowerCase() === clean.toLowerCase()) ? prev : [...prev, clean],
      );
      inputSetter('');
      setDirty(true);
    },
    [],
  );

  const handleSave = useCallback(async () => {
    if (!subject) return;
    await onSave({
      subject_kind: subject.kind,
      subject_id: subject.id,
      symbol: subject.symbol,
      notes,
      checklist,
      setup_tags: setupTags,
      mistake_tags: mistakeTags,
    });
    if (subjectKeyRef.current === `${subject.kind}:${subject.id}`) {
      setDirty(false);
    }
  }, [subject, onSave, notes, checklist, setupTags, mistakeTags]);

  const handleDelete = useCallback(async () => {
    if (!subject || !entry) return;
    await onDelete(subject.kind, subject.id);
    setNotes('');
    setChecklist({});
    setSetupTags([]);
    setMistakeTags([]);
    setDirty(false);
  }, [subject, entry, onDelete]);

  const handleExport = useCallback(
    async (format: 'json' | 'csv') => {
      setExporting(format);
      try {
        await onExport(format);
      } finally {
        setExporting(null);
      }
    },
    [onExport],
  );

  if (!open) return null;

  const customSetupTags = setupTags.filter(
    (tag) => !PRESET_SETUP_TAGS.some((p) => p.toLowerCase() === tag.toLowerCase()),
  );
  const customMistakeTags = mistakeTags.filter(
    (tag) => !PRESET_MISTAKE_TAGS.some((p) => p.toLowerCase() === tag.toLowerCase()),
  );

  return (
    <aside
      aria-label={t('review.journal.title')}
      className="flex h-full w-[320px] shrink-0 flex-col border-l"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      {/* Header */}
      <div
        className="flex h-9 shrink-0 items-center justify-between gap-2 border-b px-3"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <BookOpen className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent-brand-text)' }} />
          <span
            className="truncate text-[11.5px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('review.journal.title')}
          </span>
          {subject ? (
            <span
              className="truncate rounded px-1.5 py-0.5 font-mono text-[9.5px] uppercase tabular-nums"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                color: 'var(--text-secondary)',
              }}
            >
              {cleanSymbol(subject.symbol)} · {subject.kind}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          title={t('review.journal.close')}
          aria-label={t('review.journal.close')}
          className="kairos-btn rounded p-1"
          style={{ color: 'var(--text-muted)' }}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Body */}
      {!subject ? (
        <div
          className="flex flex-1 items-center justify-center p-4 text-center text-[11.5px]"
          style={{ color: 'var(--text-muted)' }}
        >
          {t('review.journal.emptySubject')}
        </div>
      ) : (
        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-3">
          {/* Notes */}
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label
                htmlFor="kairos-journal-notes"
                className="text-[10.5px] font-semibold uppercase tracking-wide"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('review.journal.notesLabel')}
              </label>
              <span
                className="font-mono text-[9.5px] tabular-nums"
                style={{
                  color: dirty ? 'var(--state-warn)' : 'var(--text-muted)',
                }}
              >
                {saving
                  ? t('review.journal.saving')
                  : dirty
                    ? t('review.journal.unsaved')
                    : entry
                      ? t('review.journal.saved')
                      : ''}
              </span>
            </div>
            <textarea
              id="kairos-journal-notes"
              rows={5}
              value={notes}
              onChange={(e) => {
                setNotes(e.target.value);
                setDirty(true);
              }}
              placeholder={t('review.journal.notesPlaceholder')}
              className="w-full resize-y rounded-[6px] border px-2.5 py-2 text-[11.5px] leading-relaxed outline-none focus:border-[var(--accent-brand)]"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-primary)',
              }}
            />
          </div>

          {/* Checklist */}
          <div className="space-y-1.5">
            <div
              className="text-[10.5px] font-semibold uppercase tracking-wide"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('review.journal.checklistLabel')}
            </div>
            <div className="space-y-1">
              {CHECKLIST_KEYS.map((key) => {
                const checked = Boolean(checklist[key]);
                return (
                  <button
                    key={key}
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    onClick={() => toggleChecklist(key)}
                    className="kairos-btn flex w-full items-center gap-2 rounded-[5px] border px-2 py-1.5 text-left text-[11px] transition-colors"
                    style={{
                      backgroundColor: checked ? 'var(--candle-bull-soft)' : 'var(--bg-canvas)',
                      borderColor: checked
                        ? 'color-mix(in srgb, var(--candle-bull) 36%, transparent)'
                        : 'var(--border-hairline)',
                      color: checked ? 'var(--text-primary)' : 'var(--text-secondary)',
                    }}
                  >
                    <span
                      className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border"
                      style={{
                        backgroundColor: checked ? 'var(--candle-bull)' : 'transparent',
                        borderColor: checked ? 'var(--candle-bull)' : 'var(--border-strong)',
                        color: 'var(--bg-canvas)',
                      }}
                    >
                      {checked ? <Check className="h-2.5 w-2.5" /> : null}
                    </span>
                    <span className="truncate">{t(`review.journal.chk.${key}`)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Setup Tags */}
          <div className="space-y-1.5">
            <div
              className="text-[10.5px] font-semibold uppercase tracking-wide"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('review.journal.setupTagsLabel')}
            </div>
            <div className="flex flex-wrap gap-1">
              {[...PRESET_SETUP_TAGS, ...customSetupTags].map((tag) => {
                const active = setupTags.some((x) => x.toLowerCase() === tag.toLowerCase());
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleTag(setSetupTags, tag)}
                    className="rounded-[4px] border px-1.5 py-0.5 text-[10px] font-medium transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--accent-brand-soft)' : 'var(--bg-canvas)',
                      borderColor: active ? 'var(--accent-brand)' : 'var(--border-hairline)',
                      color: active ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                    }}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
            <div className="flex items-center gap-1">
              <input
                type="text"
                value={setupInput}
                onChange={(e) => setSetupInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addCustomTag(setupInput, setSetupTags, setSetupInput);
                  }
                }}
                placeholder={t('review.journal.addTagPlaceholder')}
                className="min-w-0 flex-1 rounded-[5px] border px-2 py-1 text-[10.5px] outline-none"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              />
              <button
                type="button"
                onClick={() => addCustomTag(setupInput, setSetupTags, setSetupInput)}
                aria-label={t('review.journal.setupTagsLabel')}
                className="kairos-btn rounded-[5px] border p-1"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-secondary)',
                }}
              >
                <Plus className="h-3 w-3" />
              </button>
            </div>
          </div>

          {/* Mistake Tags */}
          <div className="space-y-1.5">
            <div
              className="text-[10.5px] font-semibold uppercase tracking-wide"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('review.journal.mistakeTagsLabel')}
            </div>
            <div className="flex flex-wrap gap-1">
              {[...PRESET_MISTAKE_TAGS, ...customMistakeTags].map((tag) => {
                const active = mistakeTags.some((x) => x.toLowerCase() === tag.toLowerCase());
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleTag(setMistakeTags, tag)}
                    className="rounded-[4px] border px-1.5 py-0.5 text-[10px] font-medium transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--candle-bear-soft)' : 'var(--bg-canvas)',
                      borderColor: active
                        ? 'color-mix(in srgb, var(--candle-bear) 45%, transparent)'
                        : 'var(--border-hairline)',
                      color: active ? 'var(--pnl-neg)' : 'var(--text-secondary)',
                    }}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
            <div className="flex items-center gap-1">
              <input
                type="text"
                value={mistakeInput}
                onChange={(e) => setMistakeInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addCustomTag(mistakeInput, setMistakeTags, setMistakeInput);
                  }
                }}
                placeholder={t('review.journal.addTagPlaceholder')}
                className="min-w-0 flex-1 rounded-[5px] border px-2 py-1 text-[10.5px] outline-none"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              />
              <button
                type="button"
                onClick={() => addCustomTag(mistakeInput, setMistakeTags, setMistakeInput)}
                aria-label={t('review.journal.mistakeTagsLabel')}
                className="kairos-btn rounded-[5px] border p-1"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-secondary)',
                }}
              >
                <Plus className="h-3 w-3" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Footer Actions */}
      <div
        className="shrink-0 space-y-2 border-t px-3 py-2.5"
        style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-canvas)' }}
      >
        {subject ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="kairos-press flex flex-1 items-center justify-center gap-1.5 rounded-[5px] px-2.5 py-1.5 text-[11px] font-semibold disabled:opacity-50"
              style={{
                backgroundColor: 'var(--accent-brand)',
                color: 'var(--bg-canvas)',
              }}
            >
              {saving ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Save className="h-3 w-3" />
              )}
              <span>{saving ? t('review.journal.saving') : t('review.journal.save')}</span>
            </button>
            {entry ? (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleDelete()}
                title={t('review.journal.clear')}
                aria-label={t('review.journal.clear')}
                className="kairos-btn rounded-[5px] border px-2 py-1.5 text-[11px]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--pnl-neg)',
                }}
              >
                <Trash2 className="h-3 w-3" />
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={exporting !== null}
            onClick={() => void handleExport('json')}
            className="kairos-btn flex flex-1 items-center justify-center gap-1 rounded-[5px] border px-2 py-1 text-[10.5px] font-medium"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            {exporting === 'json' ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Download className="h-3 w-3" />
            )}
            <span>{t('review.journal.exportJson')}</span>
          </button>
          <button
            type="button"
            disabled={exporting !== null}
            onClick={() => void handleExport('csv')}
            className="kairos-btn flex flex-1 items-center justify-center gap-1 rounded-[5px] border px-2 py-1 text-[10.5px] font-medium"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            {exporting === 'csv' ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Download className="h-3 w-3" />
            )}
            <span>{t('review.journal.exportCsv')}</span>
          </button>
        </div>
      </div>
    </aside>
  );
};
