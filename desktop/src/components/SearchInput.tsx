import React, { useId } from 'react';
import { Search } from 'lucide-react';

export interface SearchInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'id' | 'className' | 'style'> {
  label: string;
  id?: string;
  ref?: React.Ref<HTMLInputElement>;
  containerClassName?: string;
  containerStyle?: React.CSSProperties;
  iconClassName?: string;
  iconStyle?: React.CSSProperties;
  inputClassName?: string;
  inputStyle?: React.CSSProperties;
  trailing?: React.ReactNode;
}

export function SearchInput({
  label,
  id,
  ref,
  containerClassName = 'flex items-center gap-1.5',
  containerStyle,
  iconClassName = 'h-3.5 w-3.5 shrink-0',
  iconStyle = { color: 'var(--text-muted)' },
  inputClassName = 'w-full bg-transparent text-[12px] outline-none',
  inputStyle = { color: 'var(--text-primary)' },
  trailing,
  type = 'text',
  ...inputProps
}: SearchInputProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;

  return (
    <div className={containerClassName} style={containerStyle}>
      <label htmlFor={inputId} className="sr-only">
        {label}
      </label>
      <Search aria-hidden="true" className={iconClassName} style={iconStyle} />
      <input
        ref={ref}
        id={inputId}
        type={type}
        className={inputClassName}
        style={inputStyle}
        {...inputProps}
      />
      {trailing}
    </div>
  );
}
