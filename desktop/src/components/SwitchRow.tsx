import React, { useId } from 'react';

export interface SwitchRowProps {
  label: React.ReactNode;
  checked: boolean;
  onToggle: () => void;
  leadingIcon?: React.ReactNode;
  borderBottom?: boolean;
  disabled?: boolean;
  className?: string;
}

export function SwitchRow({
  label,
  checked,
  onToggle,
  leadingIcon,
  borderBottom = true,
  disabled = false,
  className = '',
}: SwitchRowProps) {
  const labelId = useId();

  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-4 py-4 ${
        borderBottom ? 'border-b' : ''
      } ${className}`.trim()}
      style={borderBottom ? { borderColor: 'var(--border-hairline)' } : undefined}
    >
      {leadingIcon ? (
        <div className="flex items-center gap-2">
          <span aria-hidden="true" className="inline-flex items-center">
            {leadingIcon}
          </span>
          <span
            id={labelId}
            className="text-[13px] font-medium"
            style={{ color: 'var(--text-primary)' }}
          >
            {label}
          </span>
        </div>
      ) : (
        <span
          id={labelId}
          className="text-[13px] font-medium"
          style={{ color: 'var(--text-primary)' }}
        >
          {label}
        </span>
      )}
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        disabled={disabled}
        onClick={onToggle}
        className="relative inline-flex h-[20px] w-[36px] shrink-0 items-center rounded-full border transition-colors duration-200 disabled:opacity-50"
        style={{
          backgroundColor: checked ? 'var(--accent-brand)' : 'var(--bg-elevated)',
          borderColor: checked ? 'var(--accent-brand)' : 'var(--border-strong)',
        }}
      >
        <span
          aria-hidden="true"
          className="inline-block h-[16px] w-[16px] rounded-full transition-transform duration-200"
          style={{
            backgroundColor: checked ? 'var(--bg-canvas)' : 'var(--text-primary)',
            transform: checked ? 'translateX(17px)' : 'translateX(1px)',
          }}
        />
      </button>
    </div>
  );
}
