import React, { useId } from 'react';

export interface LabeledFieldProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'id' | 'className' | 'style'> {
  label: string;
  id?: string;
  ref?: React.Ref<HTMLInputElement>;
  layout?: 'stack' | 'row';
  hint?: React.ReactNode;
  endAdornment?: React.ReactNode;
  action?: React.ReactNode;
  containerClassName?: string;
  containerStyle?: React.CSSProperties;
  labelClassName?: string;
  labelStyle?: React.CSSProperties;
  hintClassName?: string;
  hintStyle?: React.CSSProperties;
  inputClassName?: string;
  inputStyle?: React.CSSProperties;
}

export function LabeledField({
  label,
  id,
  ref,
  layout = 'stack',
  hint,
  endAdornment,
  action,
  containerClassName,
  containerStyle,
  labelClassName,
  labelStyle,
  hintClassName,
  hintStyle,
  inputClassName,
  inputStyle,
  type = 'text',
  ...inputProps
}: LabeledFieldProps) {
  const generatedId = useId();
  const fieldId = id ?? generatedId;

  const inputEl = (
    <input
      ref={ref}
      id={fieldId}
      type={type}
      className={inputClassName}
      style={inputStyle}
      {...inputProps}
    />
  );

  const adornedInput = endAdornment ? (
    <div className="relative">
      {inputEl}
      {endAdornment}
    </div>
  ) : (
    inputEl
  );

  const controlEl = action ? (
    <div className="flex items-center gap-1.5">
      {adornedInput}
      {action}
    </div>
  ) : (
    adornedInput
  );

  if (layout === 'row') {
    return (
      <div
        className={containerClassName ?? 'flex flex-wrap items-center justify-between gap-4'}
        style={containerStyle}
      >
        <label
          htmlFor={fieldId}
          className={labelClassName ?? 'text-[13px] font-medium'}
          style={labelStyle ?? { color: 'var(--text-primary)' }}
        >
          {label}
        </label>
        {controlEl}
      </div>
    );
  }

  return (
    <div className={containerClassName ?? 'space-y-1'} style={containerStyle}>
      <div>
        <label
          htmlFor={fieldId}
          className={labelClassName ?? 'block text-[11.5px] font-medium'}
          style={labelStyle ?? { color: 'var(--text-secondary)' }}
        >
          {label}
        </label>
        {hint ? (
          <p
            className={hintClassName ?? 'mt-1 text-[12px] leading-relaxed'}
            style={hintStyle ?? { color: 'var(--text-muted)' }}
          >
            {hint}
          </p>
        ) : null}
      </div>
      {controlEl}
    </div>
  );
}
