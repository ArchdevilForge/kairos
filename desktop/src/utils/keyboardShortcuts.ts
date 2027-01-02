import type { ShortcutMode } from './displayPrefs';

export interface ShortcutEventLike {
  key: string;
  code?: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  target?: EventTarget | null;
}

interface ElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  parentElement?: ElementLike | null;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
  closest?: (selector: string) => ElementLike | null;
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const EDITABLE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
const INTERACTIVE_ROLES = new Set([
  'button',
  'checkbox',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'radio',
  'link',
  'option',
  'slider',
  'spinbutton',
  'combobox',
  'textbox',
  'searchbox',
  'treeitem',
]);

const INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'summary',
  'input',
  'textarea',
  'select',
  '[contenteditable=""]',
  '[contenteditable="true"]',
  ...Array.from(INTERACTIVE_ROLES, (role) => `[role="${role}"]`),
].join(', ');

const MODAL_INTERACTIVE_ALLOWED_KEYS = new Set([
  'Enter',
  ' ',
  'Tab',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
]);

let topLevelModalOpen = false;

export function setTopLevelModalOpen(open: boolean): void {
  topLevelModalOpen = open;
}

export function isTopLevelModalOpen(): boolean {
  if (topLevelModalOpen) return true;
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    return document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
  }
  return false;
}

function asElementLike(target: EventTarget | null | undefined): ElementLike | null {
  if (!target || typeof target !== 'object') return null;
  const candidate = target as ElementLike;
  if (typeof candidate.tagName === 'string') return candidate;
  if (candidate.parentElement && typeof candidate.parentElement.tagName === 'string') {
    return candidate.parentElement;
  }
  return null;
}

function hasContentEditableAttr(el: ElementLike): boolean {
  if (el.isContentEditable) return true;
  const attr = el.getAttribute?.('contenteditable');
  return attr === '' || attr === 'true';
}

/**
 * Returns true when the event target is a text-entry or form-editing element
 * where keyboard shortcuts must never intercept user input.
 */
export function isEditableTarget(target: EventTarget | null | undefined): boolean {
  let el = asElementLike(target);
  while (el) {
    const tag = (el.tagName ?? '').toUpperCase();
    if (EDITABLE_TAGS.has(tag) || hasContentEditableAttr(el)) {
      return true;
    }
    const role = el.getAttribute?.('role')?.trim().toLowerCase();
    if (role && EDITABLE_ROLES.has(role)) {
      return true;
    }
    el = el.parentElement ?? null;
  }
  return false;
}

/**
 * Returns true when the event target is an editable field or any interactive
 * native/ARIA control (button, link, summary, checkbox, switch, tab, menuitem,
 * radio, etc.) that owns Space activation under WCAG 2.2 SC 2.1.1.
 */
export function isInteractiveTarget(target: EventTarget | null | undefined): boolean {
  if (isEditableTarget(target)) return true;
  const el = asElementLike(target);
  if (!el) return false;

  if (typeof el.closest === 'function') {
    try {
      if (el.closest(INTERACTIVE_SELECTOR)) return true;
    } catch {
      // Fall through to ancestor walk if a mock element throws on closest().
    }
  }

  let cur: ElementLike | null = el;
  while (cur) {
    const tag = (cur.tagName ?? '').toUpperCase();
    if (tag === 'BUTTON' || tag === 'SUMMARY' || EDITABLE_TAGS.has(tag)) {
      return true;
    }
    if (tag === 'A' && (cur.hasAttribute?.('href') || cur.getAttribute?.('href') != null)) {
      return true;
    }
    if (hasContentEditableAttr(cur)) {
      return true;
    }
    const role = cur.getAttribute?.('role')?.trim().toLowerCase();
    if (role && INTERACTIVE_ROLES.has(role)) {
      return true;
    }
    cur = cur.parentElement ?? null;
  }

  return false;
}

/**
 * Checks whether a single-character shortcut event is allowed under the active
 * ShortcutMode:
 * - 'off': never allowed
 * - 'single-key': allowed when Alt, Ctrl, and Meta are not pressed
 * - 'modifier': allowed when Alt is pressed without Ctrl or Meta
 */
export function allowsCharacterShortcut(
  e: ShortcutEventLike,
  mode: ShortcutMode,
): boolean {
  if (mode === 'off') return false;
  if (e.metaKey || e.ctrlKey) return false;
  if (mode === 'modifier') return e.altKey;
  return !e.altKey;
}

/**
 * Resolves the logical shortcut key, falling back to `e.code` when `Alt` is
 * held so macOS Option-composed characters still map to the intended key.
 */
export function resolveShortcutKey(e: ShortcutEventLike): string {
  if (e.code === 'Space' || e.key === ' ' || (e.altKey && e.key === '\u00a0')) {
    return ' ';
  }
  if (e.key === '?' || (e.altKey && e.shiftKey && e.code === 'Slash')) {
    return '?';
  }
  if (e.key === '[' || (e.altKey && !e.shiftKey && e.code === 'BracketLeft')) {
    return '[';
  }
  if (e.key.length === 1 && /^[a-z]$/i.test(e.key)) {
    return e.key.toLowerCase();
  }
  if (e.altKey && e.code && /^Key([A-Z])$/.test(e.code)) {
    return e.code.slice(3).toLowerCase();
  }
  if (e.key.length === 1 && e.key >= '0' && e.key <= '9') {
    return e.key;
  }
  if (e.altKey && !e.shiftKey && e.code && /^Digit([0-9])$/.test(e.code)) {
    return e.code.slice(5);
  }
  return e.key.toLowerCase();
}

/**
 * General modal-open suppression check for App.tsx capture-phase keydown
 * handling. Blocks background workspace hotkeys (both unmodified and
 * Alt-modified) while preserving modal text inputs and native interactive
 * control activation/navigation keys.
 */
export function shouldBlockBehindOpenModal(e: ShortcutEventLike): boolean {
  if (e.metaKey || e.ctrlKey) return false;
  if (e.key === 'Escape' || e.key === 'Tab') return false;

  const target = e.target ?? null;
  if (isEditableTarget(target)) {
    return false;
  }

  if (!e.altKey && MODAL_INTERACTIVE_ALLOWED_KEYS.has(e.key) && isInteractiveTarget(target)) {
    return false;
  }

  return true;
}

/**
 * Formats a shortcut keycap label for display in ShortcutsModal based on the
 * active ShortcutMode.
 */
export function formatShortcutKeyCap(
  token: string,
  mode: ShortcutMode,
  isSingleChar: boolean,
): string {
  if (!isSingleChar || mode !== 'modifier') return token;
  if (token === '...') return token;
  return `Alt+${token}`;
}
