import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useI18n } from '../i18n';

export interface PaginationBarProps {
  page: number;
  pageSize: number;
  totalItems: number;
  onChangePage: (nextPage: number) => void;
  className?: string;
}

export function PaginationBar({
  page,
  pageSize,
  totalItems,
  onChangePage,
  className = '',
}: PaginationBarProps) {
  const { locale, t } = useI18n();
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  if (totalPages <= 1) return null;

  const safePage = Math.min(Math.max(1, page), totalPages);
  const startIdx = (safePage - 1) * pageSize + 1;
  const endIdx = Math.min(totalItems, safePage * pageSize);

  return (
    <nav
      aria-label={t('pagination.navAria')}
      className={`flex shrink-0 items-center justify-between gap-2 border-t px-4 py-2 text-[11px] ${className}`}
      style={{ borderColor: 'var(--border-hairline)' }}
    >
      <span className="font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
        {locale === 'zh'
          ? `${startIdx}-${endIdx} / 共 ${totalItems} 条`
          : `${startIdx}-${endIdx} of ${totalItems}`}
      </span>
      <div className="flex items-center gap-1">
        <button
          type="button"
          disabled={safePage <= 1}
          onClick={() => onChangePage(safePage - 1)}
          aria-label={locale === 'zh' ? '上一页' : 'Previous page'}
          className="flex h-6 items-center gap-0.5 rounded-[5px] px-2 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-35"
          style={{ color: 'var(--text-secondary)' }}
        >
          <ChevronLeft className="h-3.5 w-3.5" />
          <span>{locale === 'zh' ? '上一页' : 'Prev'}</span>
        </button>
        <span
          className="min-w-[44px] text-center font-mono text-[10.5px] tabular-nums"
          style={{ color: 'var(--text-primary)' }}
        >
          {safePage} / {totalPages}
        </span>
        <button
          type="button"
          disabled={safePage >= totalPages}
          onClick={() => onChangePage(safePage + 1)}
          aria-label={locale === 'zh' ? '下一页' : 'Next page'}
          className="flex h-6 items-center gap-0.5 rounded-[5px] px-2 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-35"
          style={{ color: 'var(--text-secondary)' }}
        >
          <span>{locale === 'zh' ? '下一页' : 'Next'}</span>
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </nav>
  );
}
