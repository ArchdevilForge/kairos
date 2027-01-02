import { useEffect, useRef } from 'react';
import {
  getShortcutsByScope,
  isEditableElement,
  isTopLevelModalOpen,
  matchesShortcutDefinition,
  type ShortcutId,
  type ShortcutScope,
} from './shortcutRegistry';

export type ScopedShortcutHandler = (e: KeyboardEvent) => boolean | void;

export type ScopedShortcutHandlers = Partial<Record<ShortcutId, ScopedShortcutHandler>>;

export interface UseScopedShortcutsOptions {
  /** Disable all handlers in this hook when false (default: true). */
  enabled?: boolean;
  /** Attach listener in capture phase (default: false). */
  capture?: boolean;
  /** Optional custom predicate run before matching any handler. */
  when?: (e: KeyboardEvent) => boolean;
}

/**
 * Bind runtime keydown handlers by declarative shortcut id from SHORTCUT_REGISTRY.
 * Enforces uniform editable-element, modifier, and top-level modal guards.
 *
 * Returning `false` from a handler indicates that a runtime precondition was not
 * met, so `e.preventDefault()` will not be called.
 */
export function useScopedShortcuts(
  scope: ShortcutScope,
  handlers: ScopedShortcutHandlers,
  options?: UseScopedShortcutsOptions,
): void {
  const enabled = options?.enabled ?? true;
  const capture = options?.capture ?? false;
  const handlersRef = useRef<ScopedShortcutHandlers>(handlers);
  const whenRef = useRef<UseScopedShortcutsOptions['when']>(options?.when);

  handlersRef.current = handlers;
  whenRef.current = options?.when;

  useEffect(() => {
    if (!enabled) return;
    const scopeDefs = getShortcutsByScope(scope);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (whenRef.current && !whenRef.current(e)) return;

      const editable = isEditableElement(e.target);
      const modalOpen = isTopLevelModalOpen();
      const currentHandlers = handlersRef.current;

      for (const def of scopeDefs) {
        const handler = currentHandlers[def.id];
        if (!handler) continue;
        if (modalOpen && def.blockInModal) continue;
        if (editable && !def.allowInEditable) continue;
        if (!matchesShortcutDefinition(e, def)) continue;

        const handled = handler(e);
        if (handled !== false) {
          e.preventDefault();
        }
        return;
      }
    };

    window.addEventListener('keydown', onKeyDown, { capture });
    return () => window.removeEventListener('keydown', onKeyDown, { capture });
  }, [scope, enabled, capture]);
}
