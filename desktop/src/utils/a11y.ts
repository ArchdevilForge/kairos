import {
  useCallback,
  useEffect,
  useId,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type Ref,
  type RefObject,
} from 'react';

const TABBABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(',');

/** Merges multiple React refs (callback or RefObject) into a single callback ref. */
export function mergeRefs<T>(...refs: Array<Ref<T> | undefined>): (node: T | null) => void {
  return (node: T | null) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === 'function') {
        ref(node);
      } else {
        (ref as { current: T | null }).current = node;
      }
    }
  };
}

/** Returns visible, enabled, non-inert tabbable elements inside a container. */
export function getTabbableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR));
  return candidates.filter((el) => {
    if (el.tabIndex < 0) {
      return false;
    }
    if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') {
      return false;
    }
    if (el.closest('[hidden], [inert], [aria-hidden="true"]')) {
      return false;
    }
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    if (el.getClientRects().length === 0) {
      return false;
    }
    return true;
  });
}

// Tracks open modal dialog containers so stacked dialogs only handle Tab/Escape for the topmost dialog.
const activeDialogStack: HTMLElement[] = [];

export interface UseDialogFocusOptions {
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  restoreFocus?: boolean;
}

/**
 * Shared WAI-ARIA APG Dialog (Modal) focus management hook:
 * - Moves initial focus into the dialog (initialFocusRef -> fallbackFocusRef -> first tabbable -> container)
 * - Traps Tab and Shift+Tab strictly inside the topmost dialog container
 * - Closes on Escape (respecting e.defaultPrevented from nested menus/pickers)
 * - Uses a stable ref for onClose so parent re-renders never steal or reset focus
 * - Restores focus to the previously focused element on close after inert is cleared
 */
export function useDialogFocus({
  open,
  containerRef,
  initialFocusRef,
  fallbackFocusRef,
  onClose,
  restoreFocus = true,
}: UseDialogFocusOptions): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;

    const prevFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const container = containerRef.current;
    if (container) {
      activeDialogStack.push(container);
    }

    const focusInitial = () => {
      const root = containerRef.current;
      if (!root) return;
      const explicit = initialFocusRef?.current;
      if (explicit && explicit.isConnected && !explicit.hasAttribute('disabled')) {
        explicit.focus({ preventScroll: true });
        return;
      }
      const fallback = fallbackFocusRef?.current;
      if (fallback && fallback.isConnected && !fallback.hasAttribute('disabled')) {
        fallback.focus({ preventScroll: true });
        return;
      }
      const tabbables = getTabbableElements(root);
      if (tabbables.length > 0) {
        tabbables[0].focus({ preventScroll: true });
        return;
      }
      root.focus({ preventScroll: true });
    };

    // Focus immediately if mounted, and also guard with rAF if element was not yet laid out
    focusInitial();
    const rafId = window.requestAnimationFrame(() => {
      const root = containerRef.current;
      if (root && (!document.activeElement || !root.contains(document.activeElement))) {
        focusInitial();
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      const root = containerRef.current;
      if (!root) return;

      // Only the topmost open dialog handles Escape and Tab trapping
      const topDialog = activeDialogStack[activeDialogStack.length - 1];
      if (topDialog && topDialog !== root) return;

      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        onCloseRef.current();
        return;
      }

      if (e.key === 'Tab') {
        const tabbables = getTabbableElements(root);
        if (tabbables.length === 0) {
          e.preventDefault();
          root.focus({ preventScroll: true });
          return;
        }
        const first = tabbables[0];
        const last = tabbables[tabbables.length - 1];
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;

        if (e.shiftKey) {
          if (!active || !root.contains(active) || active === first) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (!active || !root.contains(active) || active === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('keydown', onKeyDown);
      if (container) {
        const idx = activeDialogStack.lastIndexOf(container);
        if (idx >= 0) activeDialogStack.splice(idx, 1);
      }
      if (restoreFocus && prevFocus && prevFocus.isConnected) {
        window.requestAnimationFrame(() => {
          if (prevFocus.isConnected) {
            prevFocus.focus({ preventScroll: true });
          }
        });
      }
    };
  }, [open, containerRef, initialFocusRef, fallbackFocusRef, restoreFocus]);
}

function getEnabledMenuItems(menu: HTMLElement): HTMLElement[] {
  return Array.from(
    menu.querySelectorAll<HTMLElement>(
      '[role="menuitem"]:not([disabled]):not([aria-disabled="true"])',
    ),
  );
}

export interface UseMenuKeyboardOptions {
  open: boolean;
  menuRef: RefObject<HTMLElement | null>;
  triggerRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  initialFocusSelector?: string;
  restoreFocus?: boolean;
}

export interface UseMenuKeyboardResult {
  /** Call right before closing due to an outside pointer click to avoid stealing focus. */
  skipNextFocusRestore: () => void;
}

/**
 * Shared WAI-ARIA APG Menu Button keyboard hook:
 * - Moves focus to the active or first enabled role="menuitem" on open
 * - Supports ArrowDown, ArrowUp (wrapping), Home, End, and Escape
 * - Restores focus to the invoking trigger element on close (except outside click)
 */
export function useMenuKeyboard({
  open,
  menuRef,
  triggerRef,
  onClose,
  initialFocusSelector,
  restoreFocus = true,
}: UseMenuKeyboardOptions): UseMenuKeyboardResult {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const skipRestoreRef = useRef(false);

  const skipNextFocusRestore = useCallback(() => {
    skipRestoreRef.current = true;
  }, []);

  useEffect(() => {
    if (!open) return;
    skipRestoreRef.current = false;

    const prevFocus =
      triggerRef?.current ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null);

    const rafId = window.requestAnimationFrame(() => {
      const menu = menuRef.current;
      if (!menu) return;
      const items = getEnabledMenuItems(menu);
      if (items.length === 0) return;

      let target: HTMLElement | null = null;
      if (initialFocusSelector) {
        const preferred = menu.querySelector<HTMLElement>(initialFocusSelector);
        if (preferred && items.includes(preferred)) {
          target = preferred;
        }
      }
      (target ?? items[0]).focus({ preventScroll: true });
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }

      const menu = menuRef.current;
      if (!menu) return;

      if (e.key === 'Tab') {
        skipRestoreRef.current = true;
        onCloseRef.current();
        return;
      }

      if (
        e.key !== 'ArrowDown' &&
        e.key !== 'ArrowUp' &&
        e.key !== 'Home' &&
        e.key !== 'End'
      ) {
        return;
      }

      const items = getEnabledMenuItems(menu);
      if (items.length === 0) return;

      e.preventDefault();
      e.stopPropagation();

      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const currentIdx = active ? items.indexOf(active) : -1;

      let nextIdx = 0;
      if (e.key === 'ArrowDown') {
        nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
      } else if (e.key === 'ArrowUp') {
        nextIdx = currentIdx < 0 ? items.length - 1 : (currentIdx - 1 + items.length) % items.length;
      } else if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
        nextIdx = items.length - 1;
      }

      items[nextIdx]?.focus({ preventScroll: true });
    };

    window.addEventListener('keydown', onKeyDown, true);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('keydown', onKeyDown, true);
      if (restoreFocus && !skipRestoreRef.current) {
        const target = triggerRef?.current ?? prevFocus;
        if (target && target.isConnected) {
          window.requestAnimationFrame(() => {
            if (target.isConnected) {
              target.focus({ preventScroll: true });
            }
          });
        }
      }
    };
  }, [open, menuRef, triggerRef, initialFocusSelector, restoreFocus]);

  return { skipNextFocusRestore };
}

export interface UseComboboxOptions {
  open: boolean;
  itemCount: number;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onSelect: (index: number) => void;
  onClose: () => void;
  loop?: boolean;
  triggerRef?: RefObject<HTMLElement | null>;
  restoreFocusOnClose?: boolean;
}

export interface UseComboboxResult {
  listboxId: string;
  activeDescendantId: string | undefined;
  getOptionId: (index: number) => string;
  /** Call right before closing due to an outside pointer click to avoid stealing focus. */
  skipNextFocusRestore: () => void;
  inputProps: {
    role: 'combobox';
    'aria-expanded': boolean;
    'aria-controls': string;
    'aria-autocomplete': 'list';
    'aria-activedescendant': string | undefined;
    onKeyDown: (e: ReactKeyboardEvent<HTMLInputElement>) => void;
  };
  listboxProps: {
    id: string;
    role: 'listbox';
  };
  getOptionProps: (
    index: number,
    selected?: boolean,
  ) => {
    id: string;
    role: 'option';
    'aria-selected': boolean;
    tabIndex: -1;
  };
}

/**
 * Shared WAI-ARIA APG Combobox hook:
 * - Exposes role="combobox", aria-expanded, aria-controls, aria-autocomplete, aria-activedescendant
 * - Exposes role="listbox" and role="option" / aria-selected helpers
 * - Handles ArrowDown, ArrowUp, Home, End, Enter, and Escape
 * - Scrolls active option into view and restores focus to triggerRef on close
 */
export function useCombobox({
  open,
  itemCount,
  activeIndex,
  onActiveIndexChange,
  onSelect,
  onClose,
  loop = true,
  triggerRef,
  restoreFocusOnClose = true,
}: UseComboboxOptions): UseComboboxResult {
  const listboxId = useId();
  const skipRestoreRef = useRef(false);
  const wasOpenRef = useRef(false);

  const getOptionId = useCallback(
    (index: number) => `${listboxId}-opt-${index}`,
    [listboxId],
  );

  const activeDescendantId =
    open && itemCount > 0 && activeIndex >= 0 && activeIndex < itemCount
      ? getOptionId(activeIndex)
      : undefined;

  const skipNextFocusRestore = useCallback(() => {
    skipRestoreRef.current = true;
  }, []);

  // Keep active option scrolled into view
  useEffect(() => {
    if (!open || !activeDescendantId) return;
    const el = document.getElementById(activeDescendantId);
    el?.scrollIntoView({ block: 'nearest' });
  }, [open, activeDescendantId]);

  // Restore focus to trigger when transitioning from open -> closed
  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      skipRestoreRef.current = false;
      return;
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      if (restoreFocusOnClose && !skipRestoreRef.current) {
        const trigger = triggerRef?.current;
        if (trigger && trigger.isConnected) {
          window.requestAnimationFrame(() => {
            if (trigger.isConnected) {
              trigger.focus({ preventScroll: true });
            }
          });
        }
      }
      skipRestoreRef.current = false;
    }
  }, [open, restoreFocusOnClose, triggerRef]);

  const handleInputKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (itemCount <= 0) return;
        const next =
          activeIndex < 0
            ? 0
            : loop
              ? (activeIndex + 1) % itemCount
              : Math.min(itemCount - 1, activeIndex + 1);
        onActiveIndexChange(next);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (itemCount <= 0) return;
        const next =
          activeIndex < 0
            ? itemCount - 1
            : loop
              ? (activeIndex - 1 + itemCount) % itemCount
              : Math.max(0, activeIndex - 1);
        onActiveIndexChange(next);
      } else if (e.key === 'Home') {
        if (itemCount <= 0) return;
        e.preventDefault();
        onActiveIndexChange(0);
      } else if (e.key === 'End') {
        if (itemCount <= 0) return;
        e.preventDefault();
        onActiveIndexChange(itemCount - 1);
      } else if (e.key === 'Enter') {
        if (itemCount > 0 && activeIndex >= 0 && activeIndex < itemCount) {
          e.preventDefault();
          onSelect(activeIndex);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    },
    [activeIndex, itemCount, loop, onActiveIndexChange, onClose, onSelect],
  );

  const getOptionProps = useCallback(
    (index: number, selected?: boolean) => ({
      id: getOptionId(index),
      role: 'option' as const,
      'aria-selected': selected ?? index === activeIndex,
      tabIndex: -1 as const,
    }),
    [activeIndex, getOptionId],
  );

  return {
    listboxId,
    activeDescendantId,
    getOptionId,
    skipNextFocusRestore,
    inputProps: {
      role: 'combobox',
      'aria-expanded': open,
      'aria-controls': listboxId,
      'aria-autocomplete': 'list',
      'aria-activedescendant': activeDescendantId,
      onKeyDown: handleInputKeyDown,
    },
    listboxProps: {
      id: listboxId,
      role: 'listbox',
    },
    getOptionProps,
  };
}
