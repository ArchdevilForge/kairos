import { useEffect, useLayoutEffect, useRef } from 'react';

interface OverlayScopeEntry {
  id: symbol;
  getOnEscape: () => (() => void) | undefined;
}

const overlayStack: OverlayScopeEntry[] = [];
let globalListenerAttached = false;

function handleGlobalKeyDown(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || e.defaultPrevented || overlayStack.length === 0) {
    return;
  }
  const top = overlayStack[overlayStack.length - 1];
  if (!top) return;
  const onEscape = top.getOnEscape();
  if (!onEscape) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  onEscape();
}

function syncGlobalListener(): void {
  if (typeof window === 'undefined') return;
  if (overlayStack.length > 0 && !globalListenerAttached) {
    window.addEventListener('keydown', handleGlobalKeyDown);
    globalListenerAttached = true;
  } else if (overlayStack.length === 0 && globalListenerAttached) {
    window.removeEventListener('keydown', handleGlobalKeyDown);
    globalListenerAttached = false;
  }
}

export function isOverlayActive(): boolean {
  return overlayStack.length > 0;
}

export function pushOverlayScope(onEscape?: () => void): () => void {
  const entry: OverlayScopeEntry = {
    id: Symbol('overlay-scope'),
    getOnEscape: () => onEscape,
  };
  overlayStack.push(entry);
  syncGlobalListener();
  return () => {
    const idx = overlayStack.findIndex((item) => item.id === entry.id);
    if (idx !== -1) {
      overlayStack.splice(idx, 1);
      syncGlobalListener();
    }
  };
}

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function useOverlayScope(active: boolean, onEscape?: () => void): void {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  useIsomorphicLayoutEffect(() => {
    if (!active) return;
    const entry: OverlayScopeEntry = {
      id: Symbol('overlay-scope'),
      getOnEscape: () => onEscapeRef.current,
    };
    overlayStack.push(entry);
    syncGlobalListener();
    return () => {
      const idx = overlayStack.findIndex((item) => item.id === entry.id);
      if (idx !== -1) {
        overlayStack.splice(idx, 1);
        syncGlobalListener();
      }
    };
  }, [active]);
}
