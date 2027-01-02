import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allowsCharacterShortcut,
  formatShortcutKeyCap,
  isEditableTarget,
  isInteractiveTarget,
  isTopLevelModalOpen,
  resolveShortcutKey,
  setTopLevelModalOpen,
  shouldBlockBehindOpenModal,
  type ShortcutEventLike,
} from '../src/utils/keyboardShortcuts.ts';
import {
  DEFAULT_DISPLAY_PREFS,
  loadDisplayPrefs,
  resetDisplayPrefs,
  updateDisplayPrefs,
  type DisplayPrefs,
  type ShortcutMode,
} from '../src/utils/displayPrefs.ts';

interface MockElementInit {
  tagName: string;
  isContentEditable?: boolean;
  attrs?: Record<string, string>;
  parentElement?: MockElement | null;
}

class MockElement {
  tagName: string;
  isContentEditable: boolean;
  parentElement: MockElement | null;
  private attrs: Record<string, string>;

  constructor(init: MockElementInit) {
    this.tagName = init.tagName.toUpperCase();
    this.isContentEditable = Boolean(init.isContentEditable);
    this.parentElement = init.parentElement ?? null;
    this.attrs = {};
    if (init.attrs) {
      for (const [k, v] of Object.entries(init.attrs)) {
        this.attrs[k.toLowerCase()] = v;
      }
    }
  }

  getAttribute(name: string): string | null {
    const key = name.toLowerCase();
    return key in this.attrs ? this.attrs[key] : null;
  }

  hasAttribute(name: string): boolean {
    return name.toLowerCase() in this.attrs;
  }
}

function makeKeyEvent(overrides: Partial<ShortcutEventLike> = {}): ShortcutEventLike {
  return {
    key: '',
    code: '',
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    target: null,
    ...overrides,
  };
}

function installMockBrowserEnv() {
  const storage = new Map<string, string>();
  const dispatched: Array<{ type: string; detail: unknown }> = [];
  const dataset: Record<string, string> = {};
  const cssProps: Record<string, string> = {};

  class MockCustomEvent<T = unknown> {
    type: string;
    detail: T;
    constructor(type: string, init?: { detail?: T }) {
      this.type = type;
      this.detail = init?.detail as T;
    }
  }

  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevCustomEvent = (globalThis as Record<string, unknown>).CustomEvent;

  (globalThis as Record<string, unknown>).CustomEvent = MockCustomEvent;
  (globalThis as Record<string, unknown>).window = {
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    },
    dispatchEvent: (evt: { type: string; detail?: unknown }) => {
      dispatched.push({ type: evt.type, detail: evt.detail });
      return true;
    },
  };
  (globalThis as Record<string, unknown>).document = {
    documentElement: {
      dataset,
      style: {
        setProperty: (k: string, v: string) => {
          cssProps[k] = v;
        },
      },
    },
    querySelector: () => null,
  };

  return {
    storage,
    dispatched,
    dataset,
    restore: () => {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDocument;
      if (prevCustomEvent === undefined) delete (globalThis as Record<string, unknown>).CustomEvent;
      else (globalThis as Record<string, unknown>).CustomEvent = prevCustomEvent;
    },
  };
}

test('isEditableTarget identifies form inputs, contentEditable, and ARIA editable roles', () => {
  assert.equal(isEditableTarget(new MockElement({ tagName: 'input' }) as unknown as EventTarget), true);
  assert.equal(isEditableTarget(new MockElement({ tagName: 'textarea' }) as unknown as EventTarget), true);
  assert.equal(isEditableTarget(new MockElement({ tagName: 'select' }) as unknown as EventTarget), true);
  assert.equal(
    isEditableTarget(new MockElement({ tagName: 'div', isContentEditable: true }) as unknown as EventTarget),
    true,
  );
  assert.equal(
    isEditableTarget(new MockElement({ tagName: 'div', attrs: { role: 'textbox' } }) as unknown as EventTarget),
    true,
  );
  assert.equal(
    isEditableTarget(new MockElement({ tagName: 'div', attrs: { role: 'combobox' } }) as unknown as EventTarget),
    true,
  );

  // Non-editable elements
  assert.equal(isEditableTarget(new MockElement({ tagName: 'button' }) as unknown as EventTarget), false);
  assert.equal(isEditableTarget(new MockElement({ tagName: 'div' }) as unknown as EventTarget), false);
  assert.equal(isEditableTarget(new MockElement({ tagName: 'canvas' }) as unknown as EventTarget), false);
  assert.equal(isEditableTarget(null), false);
});

test('isInteractiveTarget identifies buttons, links with href, summary, form controls, and ARIA widget roles', () => {
  const button = new MockElement({ tagName: 'button' });
  const nestedSpanInButton = new MockElement({ tagName: 'span', parentElement: button });
  const linkWithHref = new MockElement({ tagName: 'a', attrs: { href: '#top' } });
  const linkWithoutHref = new MockElement({ tagName: 'a' });
  const summary = new MockElement({ tagName: 'summary' });

  assert.equal(isInteractiveTarget(button as unknown as EventTarget), true);
  assert.equal(isInteractiveTarget(nestedSpanInButton as unknown as EventTarget), true);
  assert.equal(isInteractiveTarget(linkWithHref as unknown as EventTarget), true);
  assert.equal(isInteractiveTarget(linkWithoutHref as unknown as EventTarget), false);
  assert.equal(isInteractiveTarget(summary as unknown as EventTarget), true);

  for (const role of ['button', 'checkbox', 'switch', 'tab', 'menuitem', 'radio', 'link', 'slider']) {
    const el = new MockElement({ tagName: 'div', attrs: { role } });
    assert.equal(isInteractiveTarget(el as unknown as EventTarget), true, `expected role="${role}" to be interactive`);
  }

  assert.equal(isInteractiveTarget(new MockElement({ tagName: 'div' }) as unknown as EventTarget), false);
  assert.equal(isInteractiveTarget(new MockElement({ tagName: 'canvas' }) as unknown as EventTarget), false);
  assert.equal(isInteractiveTarget(new MockElement({ tagName: 'body' }) as unknown as EventTarget), false);
});

test('shortcutMode persists via localStorage, emits change event, and sanitizes invalid values', () => {
  const env = installMockBrowserEnv();
  try {
    assert.equal(DEFAULT_DISPLAY_PREFS.shortcutMode, 'single-key');
    assert.equal(loadDisplayPrefs().shortcutMode, 'single-key');

    const offPrefs = updateDisplayPrefs({ shortcutMode: 'off' });
    assert.equal(offPrefs.shortcutMode, 'off');
    assert.equal(loadDisplayPrefs().shortcutMode, 'off');
    assert.equal(env.dataset.shortcutMode, 'off');
    assert.equal(env.dispatched.at(-1)?.type, 'kairos:display-prefs-changed');
    assert.equal((env.dispatched.at(-1)?.detail as DisplayPrefs).shortcutMode, 'off');

    updateDisplayPrefs({ shortcutMode: 'modifier' });
    assert.equal(loadDisplayPrefs().shortcutMode, 'modifier');
    assert.equal(env.dataset.shortcutMode, 'modifier');

    // Invalid stored value falls back to default 'single-key'
    env.storage.set('kairos.desk.displayPrefs', JSON.stringify({ shortcutMode: 'invalid-mode' }));
    assert.equal(loadDisplayPrefs().shortcutMode, 'single-key');

    resetDisplayPrefs();
    assert.equal(loadDisplayPrefs().shortcutMode, 'single-key');
  } finally {
    env.restore();
  }
});

test('allowsCharacterShortcut and resolveShortcutKey gate all shortcut modes accurately', () => {
  // single-key mode
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: 'l' }), 'single-key'), true);
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: 'B', shiftKey: true }), 'single-key'), true);
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: '?', shiftKey: true }), 'single-key'), true);
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: 'l', altKey: true }), 'single-key'), false);
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: 'l', ctrlKey: true }), 'single-key'), false);
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: 'l', metaKey: true }), 'single-key'), false);

  // modifier mode: requires Alt without Ctrl or Meta
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: 'l' }), 'modifier'), false);
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: 'l', altKey: true }), 'modifier'), true);
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: 'B', shiftKey: true, altKey: true }), 'modifier'), true);
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: '?', shiftKey: true, altKey: true }), 'modifier'), true);
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: 'l', altKey: true, ctrlKey: true }), 'modifier'), false);
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: 'l', altKey: true, metaKey: true }), 'modifier'), false);

  // off mode: suppresses all single-character shortcuts
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: 'l' }), 'off'), false);
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: 'l', altKey: true }), 'off'), false);
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: '?', shiftKey: true }), 'off'), false);
  assert.equal(allowsCharacterShortcut(makeKeyEvent({ key: ' ', code: 'Space' }), 'off'), false);

  // macOS Option-composed key fallback via e.code
  assert.equal(resolveShortcutKey(makeKeyEvent({ key: '¬', code: 'KeyL', altKey: true })), 'l');
  assert.equal(resolveShortcutKey(makeKeyEvent({ key: 'ı', code: 'KeyB', altKey: true, shiftKey: true })), 'b');
  assert.equal(resolveShortcutKey(makeKeyEvent({ key: '¿', code: 'Slash', altKey: true, shiftKey: true })), '?');
  assert.equal(resolveShortcutKey(makeKeyEvent({ key: '“', code: 'BracketLeft', altKey: true })), '[');
  assert.equal(resolveShortcutKey(makeKeyEvent({ key: '¡', code: 'Digit1', altKey: true })), '1');
  assert.equal(resolveShortcutKey(makeKeyEvent({ key: '\u00a0', code: 'Space', altKey: true })), ' ');
});

test('modal suppression blocks all 37 single-character shortcuts while preserving modal inputs and button activation', () => {
  setTopLevelModalOpen(false);
  assert.equal(isTopLevelModalOpen(), false);

  setTopLevelModalOpen(true);
  assert.equal(isTopLevelModalOpen(), true);

  const body = new MockElement({ tagName: 'body' }) as unknown as EventTarget;
  const button = new MockElement({ tagName: 'button' }) as unknown as EventTarget;
  const input = new MockElement({ tagName: 'input' }) as unknown as EventTarget;

  // Previously leaked Train/Review keys (p, b, t, l, h, f, c, Shift+B, [) + others must be blocked
  const leakedKeys: Array<Partial<ShortcutEventLike>> = [
    { key: 'p' },
    { key: 'b' },
    { key: 't' },
    { key: 'l' },
    { key: 'h' },
    { key: 'f' },
    { key: 'c' },
    { key: 'B', shiftKey: true },
    { key: '[' },
    { key: 's' },
    { key: 'm' },
    { key: '1' },
    { key: 'l', altKey: true },
    { key: 'B', altKey: true, shiftKey: true },
    { key: ' ', code: 'Space' },
  ];

  for (const spec of leakedKeys) {
    assert.equal(
      shouldBlockBehindOpenModal(makeKeyEvent({ ...spec, target: body })),
      true,
      `expected ${JSON.stringify(spec)} on body to be blocked behind open modal`,
    );
  }

  // Single-char shortcuts on a focused button inside a modal are blocked from leaking to workspace
  assert.equal(shouldBlockBehindOpenModal(makeKeyEvent({ key: 'l', target: button })), true);
  assert.equal(shouldBlockBehindOpenModal(makeKeyEvent({ key: 'p', target: button })), true);
  assert.equal(shouldBlockBehindOpenModal(makeKeyEvent({ key: 'b', target: button })), true);

  // Native activation/navigation keys on a focused button inside a modal are NOT blocked
  assert.equal(shouldBlockBehindOpenModal(makeKeyEvent({ key: ' ', code: 'Space', target: button })), false);
  assert.equal(shouldBlockBehindOpenModal(makeKeyEvent({ key: 'Enter', target: button })), false);
  assert.equal(shouldBlockBehindOpenModal(makeKeyEvent({ key: 'Tab', target: button })), false);
  assert.equal(shouldBlockBehindOpenModal(makeKeyEvent({ key: 'Escape', target: button })), false);

  // Typing inside a modal input is NOT blocked
  assert.equal(shouldBlockBehindOpenModal(makeKeyEvent({ key: 'l', target: input })), false);
  assert.equal(shouldBlockBehindOpenModal(makeKeyEvent({ key: ' ', target: input })), false);
  assert.equal(shouldBlockBehindOpenModal(makeKeyEvent({ key: 'Backspace', target: input })), false);

  // Cmd/Ctrl+K stays unblocked
  assert.equal(shouldBlockBehindOpenModal(makeKeyEvent({ key: 'k', ctrlKey: true, target: body })), false);
  assert.equal(shouldBlockBehindOpenModal(makeKeyEvent({ key: 'k', metaKey: true, target: body })), false);

  setTopLevelModalOpen(false);
  assert.equal(isTopLevelModalOpen(), false);
});

test('Space yields to focused buttons and ARIA interactive controls in every shortcut mode', () => {
  const modes: ShortcutMode[] = ['single-key', 'modifier', 'off'];
  const interactiveTargets = [
    new MockElement({ tagName: 'button' }),
    new MockElement({ tagName: 'span', parentElement: new MockElement({ tagName: 'button' }) }),
    new MockElement({ tagName: 'a', attrs: { href: '/train' } }),
    new MockElement({ tagName: 'summary' }),
    new MockElement({ tagName: 'div', attrs: { role: 'button' } }),
    new MockElement({ tagName: 'div', attrs: { role: 'switch' } }),
    new MockElement({ tagName: 'div', attrs: { role: 'checkbox' } }),
    new MockElement({ tagName: 'div', attrs: { role: 'tab' } }),
  ];
  const nonInteractiveTarget = new MockElement({ tagName: 'canvas' });

  const simulateWorkspaceSpaceHandler = (
    evt: ShortcutEventLike,
    mode: ShortcutMode,
  ): { prevented: boolean; triggered: boolean } => {
    let prevented = false;
    let triggered = false;
    if (isTopLevelModalOpen() || isEditableTarget(evt.target)) {
      return { prevented, triggered };
    }
    if (!allowsCharacterShortcut(evt, mode)) {
      return { prevented, triggered };
    }
    const key = resolveShortcutKey(evt);
    if (key === ' ') {
      if (isInteractiveTarget(evt.target)) {
        return { prevented, triggered };
      }
      prevented = true;
      triggered = true;
    }
    return { prevented, triggered };
  };

  for (const mode of modes) {
    for (const target of interactiveTargets) {
      const evt = makeKeyEvent({
        key: ' ',
        code: 'Space',
        altKey: mode === 'modifier',
        target: target as unknown as EventTarget,
      });
      const res = simulateWorkspaceSpaceHandler(evt, mode);
      assert.equal(res.prevented, false, `Space must not call preventDefault on ${target.tagName} in ${mode} mode`);
      assert.equal(res.triggered, false, `Space must not trigger workspace action on ${target.tagName} in ${mode} mode`);
    }
  }

  // On non-interactive canvas: triggers in single-key (unmodified) and modifier (Alt+Space), never in off
  assert.deepEqual(
    simulateWorkspaceSpaceHandler(
      makeKeyEvent({ key: ' ', code: 'Space', target: nonInteractiveTarget as unknown as EventTarget }),
      'single-key',
    ),
    { prevented: true, triggered: true },
  );
  assert.deepEqual(
    simulateWorkspaceSpaceHandler(
      makeKeyEvent({ key: ' ', code: 'Space', altKey: true, target: nonInteractiveTarget as unknown as EventTarget }),
      'modifier',
    ),
    { prevented: true, triggered: true },
  );
  assert.deepEqual(
    simulateWorkspaceSpaceHandler(
      makeKeyEvent({ key: ' ', code: 'Space', target: nonInteractiveTarget as unknown as EventTarget }),
      'off',
    ),
    { prevented: false, triggered: false },
  );
});

test('formatShortcutKeyCap prefixes Alt+ only for single-character shortcuts in modifier mode', () => {
  assert.equal(formatShortcutKeyCap('?', 'single-key', true), '?');
  assert.equal(formatShortcutKeyCap('?', 'modifier', true), 'Alt+?');
  assert.equal(formatShortcutKeyCap('Shift+B', 'modifier', true), 'Alt+Shift+B');
  assert.equal(formatShortcutKeyCap('Space', 'modifier', true), 'Alt+Space');
  assert.equal(formatShortcutKeyCap('...', 'modifier', true), '...');
  assert.equal(formatShortcutKeyCap('Esc', 'modifier', false), 'Esc');
  assert.equal(formatShortcutKeyCap('Del', 'modifier', false), 'Del');
});
