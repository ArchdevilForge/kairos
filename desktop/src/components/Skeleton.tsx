export function SkeletonBlock({ className = '' }: { className?: string }) {
  return <div aria-hidden="true" className={`kairos-shimmer rounded-[6px] ${className}`} />;
}

const LOADER_BARS = [
  { hMd: 'h-4', hSm: 'h-3', delay: '0ms', color: 'var(--text-secondary)' },
  { hMd: 'h-7', hSm: 'h-5', delay: '110ms', color: 'var(--candle-bull)' },
  { hMd: 'h-5', hSm: 'h-3.5', delay: '220ms', color: 'var(--text-secondary)' },
  { hMd: 'h-9', hSm: 'h-6', delay: '330ms', color: 'var(--accent-brand)' },
  { hMd: 'h-6', hSm: 'h-4', delay: '440ms', color: 'var(--candle-bull)' },
] as const;

export function CandlestickLoader({
  label,
  sublabel,
  size = 'md',
}: {
  label?: string;
  sublabel?: string;
  size?: 'sm' | 'md';
}) {
  const barWidth = size === 'sm' ? 'w-1' : 'w-1.5';
  const gap = size === 'sm' ? 'gap-1' : 'gap-1.5';
  return (
    <div className="flex flex-col items-center gap-2.5 select-none">
      <div className={`flex items-end ${gap}`} aria-hidden="true">
        {LOADER_BARS.map((bar, idx) => (
          <span
            key={idx}
            className={`kairos-candle-bar inline-block ${size === 'sm' ? bar.hSm : bar.hMd} ${barWidth} rounded-full`}
            style={{
              backgroundColor: bar.color,
              animationDelay: bar.delay,
            }}
          />
        ))}
      </div>
      {label ? (
        <span
          className={size === 'sm' ? 'text-[11px] font-medium tracking-wide' : 'text-[12px] font-medium tracking-wide'}
          style={{ color: 'var(--text-primary)' }}
        >
          {label}
        </span>
      ) : null}
      {sublabel ? (
        <span
          className="max-w-[280px] truncate font-mono text-[11px] tabular-nums"
          style={{ color: 'var(--text-secondary)' }}
        >
          {sublabel}
        </span>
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

export function StatsSkeleton() {
  return (
    <div
      className="h-full w-full overflow-y-auto"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
      aria-busy="true"
    >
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
