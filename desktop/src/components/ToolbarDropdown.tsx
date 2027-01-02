import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { useMenuKeyboard } from '../utils/a11y';

export interface ToolbarDropdownItem {
  id: string;
  label: ReactNode;
  icon?: ReactNode;
  active?: boolean;
  meta?: ReactNode;
  title?: string;
  onSelect: () => void;
}

export interface ToolbarDropdownProps {
  label: ReactNode;
  icon?: ReactNode;
  title?: string;
  activeDot?: boolean;
  items: readonly ToolbarDropdownItem[];
  align?: 'left' | 'right';
}

export function ToolbarDropdown({
  label,
  icon,
  title,
  activeDot = false,
  items,
  align = 'left',
}: ToolbarDropdownProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();

  const closeMenu = useCallback(() => setOpen(false), []);

  const { skipNextFocusRestore } = useMenuKeyboard({
    open: open && Boolean(pos),
    menuRef,
    triggerRef: btnRef,
    onClose: closeMenu,
    initialFocusSelector: '[role="menuitem"][data-active="true"]',
  });

  const updatePos = useCallback(() => {
    const el = btnRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = 188;
    const margin = 8;
    const rawLeft = align === 'right' ? rect.right - width : rect.left;
    setPos({
      top: Math.min(window.innerHeight - 240, rect.bottom + 5),
      left: Math.max(margin, Math.min(window.innerWidth - width - margin, rawLeft)),
    });
  }, [align]);

  useEffect(() => {
    if (!open) return;
    updatePos();
    const onOutside = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        (menuRef.current && target && menuRef.current.contains(target)) ||
        (btnRef.current && target && btnRef.current.contains(target))
      ) {
        return;
      }
      skipNextFocusRestore();
      setOpen(false);
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('resize', updatePos);
    return () => {
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('resize', updatePos);
    };
  }, [open, updatePos, skipNextFocusRestore]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        title={title}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className="flex items-center gap-1 rounded-[5px] px-2 py-1 text-[11.5px] font-medium whitespace-nowrap transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        style={{
          backgroundColor: open ? 'var(--bg-active)' : 'transparent',
          color: open || activeDot ? 'var(--text-primary)' : 'var(--text-secondary)',
        }}
      >
        {icon}
        <span>{label}</span>
        {activeDot ? (
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: 'var(--accent-brand)' }}
          />
        ) : null}
        <ChevronDown className="h-3 w-3 opacity-70" />
      </button>

      {open && pos
        ? createPortal(
            <div
              ref={menuRef}
              id={menuId}
              role="menu"
              aria-label={typeof label === 'string' ? label : title}
              className="kairos-floating kairos-animate-popover fixed z-[80] w-[188px] overflow-hidden rounded-[9px] py-1 text-[12px]"
              style={{ top: pos.top, left: pos.left }}
            >
              {items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  data-active={item.active ? 'true' : undefined}
                  title={item.title}
                  onClick={() => {
                    item.onSelect();
                    setOpen(false);
                  }}
                  className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    color: item.active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    fontWeight: item.active ? 500 : 400,
                  }}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {item.icon ? (
                      <span
                        className="shrink-0"
                        style={{ color: item.active ? 'var(--accent-brand)' : 'var(--text-muted)' }}
                      >
                        {item.icon}
                      </span>
                    ) : null}
                    <span className="truncate">{item.label}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {item.meta ? (
                      <span className="font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                        {item.meta}
                      </span>
                    ) : null}
                    {item.active ? (
                      <Check className="h-3.5 w-3.5" style={{ color: 'var(--accent-brand)' }} />
                    ) : null}
                  </span>
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
