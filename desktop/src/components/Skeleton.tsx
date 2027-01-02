import { useI18n } from '../i18n';

export function SkeletonBlock({ className = '' }: { className?: string }) {
  return <div aria-hidden="true" className={`kairos-shimmer rounded-[6px] ${className}`} />;
}

const LOADER_RING_CLASSES = {
  sm: 'h-4 w-4 border-[1.5px]',
  md: 'h-6 w-6 border-[1.75px]',
} as const;

export function CandlestickLoader({
  label,
  sublabel,
  size = 'md',
}: {
  label?: string;
  sublabel?: string;
  size?: 'sm' | 'md';
}) {
  return (
    <div
      className={
        size === 'sm'
          ? 'flex items-center gap-2 select-none'
          : 'flex flex-col items-center gap-3 select-none'
      }
    >
      <span
        aria-hidden="true"
        className={`kairos-spinner-ring inline-block shrink-0 ${LOADER_RING_CLASSES[size]}`}
      />
      {label || sublabel ? (
        <div
          className={
            size === 'sm'
              ? 'flex flex-col'
              : 'flex flex-col items-center gap-1 text-center'
          }
        >
          {label ? (
            <span
              className={
                size === 'sm'
                  ? 'text-[11.5px] font-medium tracking-[-0.01em]'
                  : 'text-[12.5px] font-medium tracking-[-0.01em]'
              }
              style={{ color: 'var(--text-secondary)' }}
            >
              {label}
            </span>
          ) : null}
          {sublabel ? (
            <span
              className="max-w-[280px] truncate font-mono text-[11px] tabular-nums"
              style={{ color: 'var(--text-muted)' }}
            >
              {sublabel}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function WorkspaceFallback({ label }: { label: string }) {
  return (
    <div
      className="flex h-full w-full items-center justify-center"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-secondary)' }}
      role="status"
      aria-live="polite"
    >
      <CandlestickLoader label={label} />
    </div>
  );
}

export function AppShellSkeleton({ label }: { label: string }) {
  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-secondary)' }}
      role="status"
      aria-live="polite"
    >
      {/* Top bar skeleton */}
      <div
        className="flex h-[40px] shrink-0 items-center justify-between border-b px-3"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        <div className="flex items-center gap-2.5">
          <SkeletonBlock className="h-4 w-14" />
          <SkeletonBlock className="h-6 w-36" />
          <SkeletonBlock className="h-6 w-28" />
        </div>
        <SkeletonBlock className="hidden h-5 w-40 md:block" />
        <div className="flex items-center gap-1.5">
          <SkeletonBlock className="h-6 w-12" />
          <SkeletonBlock className="h-6 w-6" />
          <SkeletonBlock className="h-6 w-6" />
        </div>
      </div>

      {/* Chart toolbar skeleton */}
      <div
        className="flex h-[36px] shrink-0 items-center justify-between border-b px-3"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        <div className="flex items-center gap-2">
          <SkeletonBlock className="h-5 w-44" />
          <SkeletonBlock className="hidden h-4 w-60 sm:block" />
        </div>
        <div className="flex items-center gap-1.5">
          <SkeletonBlock className="h-5 w-12" />
          <SkeletonBlock className="h-5 w-20" />
        </div>
      </div>

      {/* Main canvas subtle loading state */}
      <div className="relative flex min-h-0 flex-1 items-center justify-center p-6">
        <CandlestickLoader label={label} />
      </div>
    </div>
  );
}

export function StatsSkeleton({ label }: { label?: string } = {}) {
  const { t } = useI18n();
  const loadingLabel = label ?? t('stats.loading');
  return (
    <div
      className="h-full w-full overflow-y-auto"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
      aria-busy="true"
    >
      <span className="sr-only" role="status" aria-live="polite">
        {loadingLabel}
      </span>
      <div className="mx-auto max-w-5xl space-y-5 p-3 sm:p-6">
        <div className="flex items-center justify-between">
          <div className="space-y-1.5">
            <SkeletonBlock className="h-6 w-48" />
            <SkeletonBlock className="h-3.5 w-72" />
          </div>
          <SkeletonBlock className="h-8 w-20" />
        </div>

        <div className="grid grid-cols-1 gap-2.5 min-[420px]:grid-cols-2 sm:gap-3 lg:grid-cols-4">
          {[0, 1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="kairos-card rounded-[8px] p-3.5"
            >
              <SkeletonBlock className="h-3 w-20" />
              <SkeletonBlock className="mt-2.5 h-6 w-28" />
              <SkeletonBlock className="mt-2 h-3 w-36" />
            </div>
          ))}
        </div>

        <div className="kairos-card rounded-[8px] p-4">
          <div className="mb-3 flex items-center justify-between">
            <SkeletonBlock className="h-5 w-32" />
            <SkeletonBlock className="h-6 w-36" />
          </div>
          <SkeletonBlock className="h-[240px] w-full" />
        </div>

        <div className="kairos-card rounded-[8px] p-4 space-y-2.5">
          <SkeletonBlock className="h-5 w-36" />
          {[0, 1, 2, 3, 4].map((idx) => (
            <SkeletonBlock key={idx} className="h-4 w-full" />
          ))}
        </div>
      </div>
    </div>
  );
}

export function OptionsPairSkeleton({ label }: { label?: string } = {}) {
  const { t } = useI18n();
  const loadingLabel = label ?? t('chart.loading');
  return (
    <div className="grid grid-cols-2" aria-busy="true">
      <span className="sr-only" role="status" aria-live="polite">
        {loadingLabel}
      </span>
      {[0, 1].map((idx) => (
        <div
          key={idx}
          className={idx === 0 ? 'space-y-2 border-r pr-4' : 'space-y-2 pl-4'}
          style={idx === 0 ? { borderColor: 'var(--border-hairline)' } : undefined}
        >
          <div className="flex items-center justify-between">
            <SkeletonBlock className="h-3.5 w-20" />
            <SkeletonBlock className="h-3 w-12" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <SkeletonBlock className="h-3 w-full" />
            <SkeletonBlock className="h-3 w-full" />
          </div>
          <SkeletonBlock className="h-3 w-3/4" />
          <SkeletonBlock className="h-3 w-2/3" />
        </div>
      ))}
    </div>
  );
}

export function ListRowSkeleton({
  count = 5,
  label,
}: {
  count?: number;
  label?: string;
}) {
  const { t } = useI18n();
  const loadingLabel = label ?? t('chart.loading');
  return (
    <div aria-busy="true">
      <span className="sr-only" role="status" aria-live="polite">
        {loadingLabel}
      </span>
      {Array.from({ length: count }).map((_, idx) => (
        <div
          key={idx}
          className="space-y-2 border-b px-4 py-3 last:border-b-0"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <SkeletonBlock className="h-3.5 w-3.5 rounded-[4px]" />
              <SkeletonBlock className="h-3.5 w-16" />
              <SkeletonBlock className="h-3 w-24" />
            </div>
            <div className="flex items-center gap-3">
              <SkeletonBlock className="h-3 w-8" />
              <SkeletonBlock className="h-3 w-12" />
            </div>
          </div>
          <SkeletonBlock className="ml-6 h-2.5 w-2/3" />
        </div>
      ))}
    </div>
  );
}

export function TraderRowSkeleton({
  count = 6,
  label,
}: {
  count?: number;
  label?: string;
}) {
  const { t } = useI18n();
  const loadingLabel = label ?? t('chart.loading');
  return (
    <div aria-busy="true">
      <span className="sr-only" role="status" aria-live="polite">
        {loadingLabel}
      </span>
      {Array.from({ length: count }).map((_, idx) => (
        <div
          key={idx}
          className="flex items-center justify-between gap-3 border-b px-5 py-2.5 last:border-b-0"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex items-center gap-2.5">
            <SkeletonBlock className="h-4 w-4 rounded-[4px]" />
            <SkeletonBlock className="h-3 w-10" />
            <SkeletonBlock className="h-3.5 w-28" />
          </div>
          <div className="flex items-center gap-4">
            <SkeletonBlock className="h-3 w-14" />
            <SkeletonBlock className="h-3 w-14" />
            <SkeletonBlock className="hidden h-3 w-10 sm:block" />
            <SkeletonBlock className="hidden h-3 w-12 sm:block" />
          </div>
        </div>
      ))}
    </div>
  );
}
