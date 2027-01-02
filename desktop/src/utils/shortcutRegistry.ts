import type { TranslationKey } from '../i18n/zh';

export type ShortcutScope = 'global' | 'watch' | 'chart' | 'review' | 'train';

export type ShortcutKeyToken =
  | 'CMD_OR_CTRL'
  | 'CTRL_OR_CMD'
  | 'ARROW_LEFT'
  | 'ARROW_RIGHT'
  | 'SHIFT_ARROW_RIGHT'
  | 'RANGE_DASH'
  | '/'
  | (string & {});

export interface ShortcutCombo {
  /** Match e.key (case-insensitive for single ASCII letters). */
  key?: string;
  /** Match e.code (e.g. 'Space'). */
  code?: string;
  /** Match any single character in an inclusive ASCII range (e.g. ['1', '5']). */
  keyRange?: readonly [string, string];
  /** Require Cmd (macOS) or Ctrl (Win/Linux). */
  mod?: boolean;
  /** Require Alt / Option. */
  alt?: boolean;
  /** Require Shift. */
  shift?: boolean;
  /** Ignore Shift state when matching (e.g. '?' or '+'/'_' across keyboard layouts). */
  allowShift?: boolean;
  /** Non-keydown pointer/modifier interaction documented in help only. */
  pointerOnly?: boolean;
}

export interface ShortcutDefinition {
  readonly id: ShortcutId;
  readonly scope: ShortcutScope;
  /** One or more key combos that trigger this shortcut at runtime. */
  readonly combos: readonly ShortcutCombo[];
  /** i18n key for the help row label. */
  readonly labelKey: TranslationKey;
  /** Identifier grouping related bindings into a single visual row in ShortcutsModal. */
  readonly helpRowId: string;
  /** Keycap tokens rendered for the help row (defined on the primary entry of each helpRowId). */
  readonly helpKeyCaps?: readonly ShortcutKeyToken[];
  /** Additional searchable terms (key names/aliases) for the ShortcutsModal filter input. */
  readonly searchTokens?: readonly string[];
  /** Short badge displayed in CommandPalette or tooltips (e.g. 'S', '?'). */
  readonly badge?: string;
  /** Block this shortcut when any top-level modal (CommandPalette, Settings, Shortcuts) is open. */
  readonly blockInModal: boolean;
  /** Allow firing even when focus is inside an input/textarea/select/contenteditable element. */
  readonly allowInEditable?: boolean;
}

export type ShortcutId =
  // Global (6)
  | 'global.palette'
  | 'global.help'
  | 'global.escape'
  | 'global.zoomIn'
  | 'global.zoomOut'
  | 'global.zoomReset'
  // Watch (8: 5 workspace + 3 symbol tabs)
  | 'watch.timeframe'
  | 'watch.split'
  | 'watch.multiTf'
  | 'watch.queueNext'
  | 'watch.queuePrev'
  | 'watch.tabSwitch'
  | 'watch.tabClose'
  | 'watch.tabReopen'
  // Chart (3)
  | 'chart.quickRuler'
  | 'chart.magnetInvert'
  | 'chart.deleteDrawing'
  // Review (14)
  | 'review.playPause'
  | 'review.stepBack'
  | 'review.stepForward'
  | 'review.prevAnomaly'
  | 'review.nextAnomaly'
  | 'review.actBefore'
  | 'review.actDuring'
  | 'review.actReveal'
  | 'review.jumpEntry'
  | 'review.jumpExit'
  | 'review.resetRange'
  | 'review.toggleRail'
  | 'review.nextRecord'
  | 'review.prevRecord'
  // Train (17: 15 bindings + ArrowLeft rewind + Shift+ArrowRight)
  | 'train.playPause'
  | 'train.stepBack'
  | 'train.stepN'
  | 'train.stepOne'
  | 'train.size1'
  | 'train.size2'
  | 'train.size3'
  | 'train.openLong'
  | 'train.openShort'
  | 'train.closeAll'
  | 'train.trimHalf'
  | 'train.toggleTpClick'
  | 'train.breakevenSl'
  | 'train.fastForward'
  | 'train.toggleDock'
  | 'train.toggleBlotter'
  | 'train.randomSession';

export const SHORTCUT_SCOPES: readonly ShortcutScope[] = [
  'global',
  'watch',
  'chart',
  'review',
  'train',
] as const;

export const SHORTCUT_SCOPE_META: Readonly<
  Record<
    ShortcutScope,
    {
      readonly groupTitleKey: TranslationKey;
      readonly filterLabelKey: TranslationKey;
    }
  >
> = {
  global: {
    groupTitleKey: 'shortcuts.group.global',
    filterLabelKey: 'shortcuts.filter.global',
  },
  watch: {
    groupTitleKey: 'shortcuts.group.watch',
    filterLabelKey: 'shortcuts.filter.watch',
  },
  chart: {
    groupTitleKey: 'shortcuts.group.chart',
    filterLabelKey: 'shortcuts.filter.chart',
  },
  review: {
    groupTitleKey: 'shortcuts.group.review',
    filterLabelKey: 'shortcuts.filter.review',
  },
  train: {
    groupTitleKey: 'shortcuts.group.train',
    filterLabelKey: 'shortcuts.filter.train',
  },
};

export const SHORTCUT_REGISTRY: readonly ShortcutDefinition[] = [
  // ── Global ────────────────────────────────────────────────────────────────
  {
    id: 'global.palette',
    scope: 'global',
    combos: [{ key: 'k', mod: true }],
    labelKey: 'shortcuts.item.palette',
    helpRowId: 'global.palette',
    helpKeyCaps: ['CMD_OR_CTRL', 'K'],
    searchTokens: ['cmd+k', 'ctrl+k', 'command', 'palette', 'search'],
    badge: '⌘/Ctrl+K',
    blockInModal: false,
    allowInEditable: true,
  },
  {
    id: 'global.help',
    scope: 'global',
    combos: [{ key: '?', allowShift: true }],
    labelKey: 'shortcuts.item.help',
    helpRowId: 'global.help',
    helpKeyCaps: ['?'],
    searchTokens: ['?', 'help', 'shortcuts'],
    badge: '?',
    blockInModal: false,
  },
  {
    id: 'global.escape',
    scope: 'global',
    combos: [{ key: 'Escape' }],
    labelKey: 'shortcuts.item.escape',
    helpRowId: 'global.escape',
    helpKeyCaps: ['Esc'],
    searchTokens: ['esc', 'escape', 'close', 'cancel'],
    badge: 'ESC',
    blockInModal: false,
    allowInEditable: true,
  },
  {
    id: 'global.zoomIn',
    scope: 'global',
    combos: [
      { key: '=', mod: true, allowShift: true },
      { key: '+', mod: true, allowShift: true },
    ],
    labelKey: 'shortcuts.item.zoom',
    helpRowId: 'global.zoom',
    helpKeyCaps: ['CMD_OR_CTRL', '+', '-'],
    searchTokens: ['cmd+=', 'ctrl+=', 'cmd++', 'ctrl++', 'zoom', 'scale'],
    blockInModal: false,
    allowInEditable: true,
  },
  {
    id: 'global.zoomOut',
    scope: 'global',
    combos: [
      { key: '-', mod: true, allowShift: true },
      { key: '_', mod: true, allowShift: true },
    ],
    labelKey: 'shortcuts.item.zoom',
    helpRowId: 'global.zoom',
    searchTokens: ['cmd+-', 'ctrl+-', 'zoom', 'scale'],
    blockInModal: false,
    allowInEditable: true,
  },
  {
    id: 'global.zoomReset',
    scope: 'global',
    combos: [{ key: '0', mod: true }],
    labelKey: 'shortcuts.item.zoomReset',
    helpRowId: 'global.zoomReset',
    helpKeyCaps: ['CMD_OR_CTRL', '0'],
    searchTokens: ['cmd+0', 'ctrl+0', 'reset', 'zoom'],
    blockInModal: false,
    allowInEditable: true,
  },

  // ── Watch Workspace ───────────────────────────────────────────────────────
  {
    id: 'watch.timeframe',
    scope: 'watch',
    combos: [{ keyRange: ['1', '5'] }],
    labelKey: 'shortcuts.item.timeframes',
    helpRowId: 'watch.timeframe',
    helpKeyCaps: ['1', 'RANGE_DASH', '5'],
    searchTokens: ['1', '2', '3', '4', '5', '1m', '5m', '15m', '1h', '4h', 'timeframe'],
    blockInModal: true,
  },
  {
    id: 'watch.split',
    scope: 'watch',
    combos: [{ key: 's' }],
    labelKey: 'shortcuts.item.split',
    helpRowId: 'watch.split',
    helpKeyCaps: ['S'],
    searchTokens: ['s', 'split', 'dual'],
    badge: 'S',
    blockInModal: true,
  },
  {
    id: 'watch.multiTf',
    scope: 'watch',
    combos: [{ key: 'm' }],
    labelKey: 'shortcuts.item.multiTf',
    helpRowId: 'watch.multiTf',
    helpKeyCaps: ['M'],
    searchTokens: ['m', 'multi', '4-pane', 'grid'],
    badge: 'M',
    blockInModal: true,
  },
  {
    id: 'watch.queueNext',
    scope: 'watch',
    combos: [{ key: 'j' }],
    labelKey: 'shortcuts.item.queueNav',
    helpRowId: 'watch.queueNav',
    helpKeyCaps: ['J', 'K'],
    searchTokens: ['j', 'k', 'queue', 'anomaly'],
    blockInModal: true,
  },
  {
    id: 'watch.queuePrev',
    scope: 'watch',
    combos: [{ key: 'k' }],
    labelKey: 'shortcuts.item.queueNav',
    helpRowId: 'watch.queueNav',
    searchTokens: ['j', 'k', 'queue', 'anomaly'],
    blockInModal: true,
  },
  {
    id: 'watch.tabSwitch',
    scope: 'watch',
    combos: [{ keyRange: ['1', '9'], alt: true }],
    labelKey: 'shortcuts.item.tabSwitch',
    helpRowId: 'watch.tabSwitch',
    helpKeyCaps: ['Alt', '1-9'],
    searchTokens: ['alt+1', 'alt+9', 'tab', 'symbol'],
    blockInModal: true,
  },
  {
    id: 'watch.tabClose',
    scope: 'watch',
    combos: [{ key: 'w', alt: true }],
    labelKey: 'shortcuts.item.tabCloseReopen',
    helpRowId: 'watch.tabCloseReopen',
    helpKeyCaps: ['Alt', 'W', '/', 'Ctrl+Shift+T'],
    searchTokens: ['alt+w', 'close', 'tab'],
    blockInModal: true,
  },
  {
    id: 'watch.tabReopen',
    scope: 'watch',
    combos: [{ key: 't', mod: true, shift: true }],
    labelKey: 'shortcuts.item.tabCloseReopen',
    helpRowId: 'watch.tabCloseReopen',
    searchTokens: ['ctrl+shift+t', 'cmd+shift+t', 'reopen', 'tab'],
    blockInModal: true,
  },

  // ── Chart & Drawings ──────────────────────────────────────────────────────
  {
    id: 'chart.quickRuler',
    scope: 'chart',
    combos: [{ key: 'Drag', shift: true, pointerOnly: true }],
    labelKey: 'shortcuts.item.quickRuler',
    helpRowId: 'chart.quickRuler',
    helpKeyCaps: ['Shift', 'Drag'],
    searchTokens: ['shift+drag', 'ruler', 'measure'],
    blockInModal: false,
  },
  {
    id: 'chart.magnetInvert',
    scope: 'chart',
    combos: [{ key: 'Control', pointerOnly: true }],
    labelKey: 'shortcuts.item.magnetInvert',
    helpRowId: 'chart.magnetInvert',
    helpKeyCaps: ['CTRL_OR_CMD'],
    searchTokens: ['ctrl', 'cmd', 'magnet', 'ohlc', 'snap'],
    blockInModal: false,
  },
  {
    id: 'chart.deleteDrawing',
    scope: 'chart',
    combos: [{ key: 'Delete' }, { key: 'Backspace' }],
    labelKey: 'shortcuts.item.deleteDrawing',
    helpRowId: 'chart.deleteDrawing',
    helpKeyCaps: ['Del'],
    searchTokens: ['del', 'delete', 'backspace', 'drawing'],
    blockInModal: true,
  },

  // ── Review Replay ─────────────────────────────────────────────────────────
  {
    id: 'review.playPause',
    scope: 'review',
    combos: [{ code: 'Space', key: ' ' }],
    labelKey: 'shortcuts.item.playPause',
    helpRowId: 'review.playPause',
    helpKeyCaps: ['Space'],
    searchTokens: ['space', 'play', 'pause', 'replay'],
    blockInModal: true,
  },
  {
    id: 'review.stepBack',
    scope: 'review',
    combos: [{ key: 'ArrowLeft' }],
    labelKey: 'shortcuts.item.stepCursor',
    helpRowId: 'review.stepCursor',
    helpKeyCaps: ['ARROW_LEFT', 'ARROW_RIGHT'],
    searchTokens: ['left', 'arrowleft', 'step', 'back'],
    blockInModal: true,
  },
  {
    id: 'review.stepForward',
    scope: 'review',
    combos: [{ key: 'ArrowRight' }],
    labelKey: 'shortcuts.item.stepCursor',
    helpRowId: 'review.stepCursor',
    searchTokens: ['right', 'arrowright', 'step', 'forward'],
    blockInModal: true,
  },
  {
    id: 'review.prevAnomaly',
    scope: 'review',
    combos: [{ key: 'a' }],
    labelKey: 'shortcuts.item.jumpAnomaly',
    helpRowId: 'review.jumpAnomaly',
    helpKeyCaps: ['A', 'N'],
    searchTokens: ['a', 'n', 'anomaly', 'jump'],
    blockInModal: true,
  },
  {
    id: 'review.nextAnomaly',
    scope: 'review',
    combos: [{ key: 'n' }],
    labelKey: 'shortcuts.item.jumpAnomaly',
    helpRowId: 'review.jumpAnomaly',
    searchTokens: ['a', 'n', 'anomaly', 'jump'],
    blockInModal: true,
  },
  {
    id: 'review.actBefore',
    scope: 'review',
    combos: [{ key: '1' }],
    labelKey: 'shortcuts.item.reviewActs',
    helpRowId: 'review.acts',
    helpKeyCaps: ['1', '2', '3'],
    searchTokens: ['1', '2', '3', 'act', 'storyboard'],
    blockInModal: true,
  },
  {
    id: 'review.actDuring',
    scope: 'review',
    combos: [{ key: '2' }],
    labelKey: 'shortcuts.item.reviewActs',
    helpRowId: 'review.acts',
    searchTokens: ['1', '2', '3', 'act', 'storyboard'],
    blockInModal: true,
  },
  {
    id: 'review.actReveal',
    scope: 'review',
    combos: [{ key: '3' }],
    labelKey: 'shortcuts.item.reviewActs',
    helpRowId: 'review.acts',
    searchTokens: ['1', '2', '3', 'act', 'storyboard'],
    blockInModal: true,
  },
  {
    id: 'review.jumpEntry',
    scope: 'review',
    combos: [{ key: 'e' }],
    labelKey: 'shortcuts.item.reviewJump',
    helpRowId: 'review.jump',
    helpKeyCaps: ['E', 'X', 'R'],
    searchTokens: ['e', 'x', 'r', 'entry', 'exit', 'reset'],
    blockInModal: true,
  },
  {
    id: 'review.jumpExit',
    scope: 'review',
    combos: [{ key: 'x' }],
    labelKey: 'shortcuts.item.reviewJump',
    helpRowId: 'review.jump',
    searchTokens: ['e', 'x', 'r', 'entry', 'exit', 'reset'],
    blockInModal: true,
  },
  {
    id: 'review.resetRange',
    scope: 'review',
    combos: [{ key: 'r' }],
    labelKey: 'shortcuts.item.reviewJump',
    helpRowId: 'review.jump',
    searchTokens: ['e', 'x', 'r', 'entry', 'exit', 'reset'],
    blockInModal: true,
  },
  {
    id: 'review.toggleRail',
    scope: 'review',
    combos: [{ key: '[' }],
    labelKey: 'shortcuts.item.reviewRail',
    helpRowId: 'review.rail',
    helpKeyCaps: ['['],
    searchTokens: ['[', 'rail', 'tape', 'sidebar'],
    blockInModal: true,
  },
  {
    id: 'review.nextRecord',
    scope: 'review',
    combos: [{ key: 'j' }, { key: 'ArrowDown' }],
    labelKey: 'shortcuts.item.reviewRecords',
    helpRowId: 'review.records',
    helpKeyCaps: ['J', 'K'],
    searchTokens: ['j', 'k', 'arrowdown', 'arrowup', 'next', 'previous', 'record'],
    blockInModal: true,
  },
  {
    id: 'review.prevRecord',
    scope: 'review',
    combos: [{ key: 'k' }, { key: 'ArrowUp' }],
    labelKey: 'shortcuts.item.reviewRecords',
    helpRowId: 'review.records',
    searchTokens: ['j', 'k', 'arrowdown', 'arrowup', 'next', 'previous', 'record'],
    blockInModal: true,
  },

  // ── Training Desk ─────────────────────────────────────────────────────────
  {
    id: 'train.playPause',
    scope: 'train',
    combos: [{ code: 'Space', key: ' ' }, { key: 'p' }],
    labelKey: 'shortcuts.item.trainPlayPause',
    helpRowId: 'train.playPause',
    helpKeyCaps: ['Space', '/', 'P'],
    searchTokens: ['space', 'p', 'play', 'pause', 'replay'],
    blockInModal: true,
  },
  {
    id: 'train.stepBack',
    scope: 'train',
    combos: [{ key: 'ArrowLeft' }],
    labelKey: 'shortcuts.item.trainStep',
    helpRowId: 'train.step',
    helpKeyCaps: ['ARROW_LEFT', 'ARROW_RIGHT', '/', 'SHIFT_ARROW_RIGHT'],
    searchTokens: ['arrowleft', 'step', 'back', 'rewind', 'bar'],
    blockInModal: true,
  },
  {
    id: 'train.stepN',
    scope: 'train',
    combos: [{ key: 'ArrowRight' }],
    labelKey: 'shortcuts.item.trainStep',
    helpRowId: 'train.step',
    searchTokens: ['arrowright', 'shift+arrowright', 'step', 'bar'],
    blockInModal: true,
  },
  {
    id: 'train.stepOne',
    scope: 'train',
    combos: [{ key: 'ArrowRight', shift: true }],
    labelKey: 'shortcuts.item.trainStep',
    helpRowId: 'train.step',
    searchTokens: ['shift+arrowright', 'step', '+1', 'bar'],
    blockInModal: true,
  },
  {
    id: 'train.size1',
    scope: 'train',
    combos: [{ key: '1' }],
    labelKey: 'shortcuts.item.trainSizing',
    helpRowId: 'train.sizing',
    helpKeyCaps: ['1', '2', '3'],
    searchTokens: ['1', '2', '3', 'units', 'size', 'tranche'],
    blockInModal: true,
  },
  {
    id: 'train.size2',
    scope: 'train',
    combos: [{ key: '2' }],
    labelKey: 'shortcuts.item.trainSizing',
    helpRowId: 'train.sizing',
    searchTokens: ['1', '2', '3', 'units', 'size', 'tranche'],
    blockInModal: true,
  },
  {
    id: 'train.size3',
    scope: 'train',
    combos: [{ key: '3' }],
    labelKey: 'shortcuts.item.trainSizing',
    helpRowId: 'train.sizing',
    searchTokens: ['1', '2', '3', 'units', 'size', 'tranche'],
    blockInModal: true,
  },
  {
    id: 'train.openLong',
    scope: 'train',
    combos: [{ key: 'l' }],
    labelKey: 'shortcuts.item.trainOpen',
    helpRowId: 'train.open',
    helpKeyCaps: ['L', 'S'],
    searchTokens: ['l', 's', 'long', 'short', 'open'],
    blockInModal: true,
  },
  {
    id: 'train.openShort',
    scope: 'train',
    combos: [{ key: 's' }],
    labelKey: 'shortcuts.item.trainOpen',
    helpRowId: 'train.open',
    searchTokens: ['l', 's', 'long', 'short', 'open'],
    blockInModal: true,
  },
  {
    id: 'train.closeAll',
    scope: 'train',
    combos: [{ key: 'c' }],
    labelKey: 'shortcuts.item.trainClose',
    helpRowId: 'train.close',
    helpKeyCaps: ['C', 'H'],
    searchTokens: ['c', 'h', 'close', 'trim', '50%'],
    blockInModal: true,
  },
  {
    id: 'train.trimHalf',
    scope: 'train',
    combos: [{ key: 'h' }],
    labelKey: 'shortcuts.item.trainClose',
    helpRowId: 'train.close',
    searchTokens: ['c', 'h', 'close', 'trim', '50%'],
    blockInModal: true,
  },
  {
    id: 'train.toggleTpClick',
    scope: 'train',
    combos: [{ key: 't' }],
    labelKey: 'shortcuts.item.trainSlTp',
    helpRowId: 'train.slTp',
    helpKeyCaps: ['T', 'E'],
    searchTokens: ['t', 'e', 'tp', 'sl', 'breakeven'],
    blockInModal: true,
  },
  {
    id: 'train.breakevenSl',
    scope: 'train',
    combos: [{ key: 'e' }],
    labelKey: 'shortcuts.item.trainSlTp',
    helpRowId: 'train.slTp',
    searchTokens: ['t', 'e', 'tp', 'sl', 'breakeven'],
    blockInModal: true,
  },
  {
    id: 'train.fastForward',
    scope: 'train',
    combos: [{ key: 'f' }],
    labelKey: 'shortcuts.item.trainFastForward',
    helpRowId: 'train.fastForward',
    helpKeyCaps: ['F'],
    searchTokens: ['f', 'fast-forward', 'sl', 'tp'],
    blockInModal: true,
  },
  {
    id: 'train.toggleDock',
    scope: 'train',
    combos: [{ key: 'b' }],
    labelKey: 'shortcuts.item.trainDock',
    helpRowId: 'train.dock',
    helpKeyCaps: ['B', 'Shift+B'],
    searchTokens: ['b', 'shift+b', 'dock', 'blotter'],
    blockInModal: true,
  },
  {
    id: 'train.toggleBlotter',
    scope: 'train',
    combos: [{ key: 'b', shift: true }],
    labelKey: 'shortcuts.item.trainDock',
    helpRowId: 'train.dock',
    searchTokens: ['b', 'shift+b', 'dock', 'blotter'],
    blockInModal: true,
  },
  {
    id: 'train.randomSession',
    scope: 'train',
    combos: [{ key: 'r' }],
    labelKey: 'shortcuts.item.trainRandom',
    helpRowId: 'train.random',
    helpKeyCaps: ['R'],
    searchTokens: ['r', 'random', 'drill', 'session'],
    blockInModal: true,
  },
] as const;

const BY_ID = new Map<ShortcutId, ShortcutDefinition>(
  SHORTCUT_REGISTRY.map((entry) => [entry.id, entry]),
);

const MODAL_BLOCKED_SHORTCUTS: readonly ShortcutDefinition[] = SHORTCUT_REGISTRY.filter(
  (entry) => entry.blockInModal,
);

let topLevelModalOpen = false;

export function setTopLevelModalOpen(open: boolean): void {
  topLevelModalOpen = open;
}

export function isTopLevelModalOpen(): boolean {
  return topLevelModalOpen;
}

export function getShortcutById(id: ShortcutId): ShortcutDefinition | undefined {
  return BY_ID.get(id);
}

export function getShortcutsByScope(scope: ShortcutScope): readonly ShortcutDefinition[] {
  return SHORTCUT_REGISTRY.filter((entry) => entry.scope === scope);
}

export function getShortcutBadge(id: ShortcutId): string | undefined {
  return BY_ID.get(id)?.badge;
}

export function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

export type KeyEventLike = Pick<
  KeyboardEvent,
  'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'
>;

export function matchesShortcutCombo(e: KeyEventLike, combo: ShortcutCombo): boolean {
  if (combo.pointerOnly) return false;

  const hasMod = Boolean(e.metaKey || e.ctrlKey);
  if (Boolean(combo.mod) !== hasMod) return false;
  if (Boolean(combo.alt) !== Boolean(e.altKey)) return false;
  if (!combo.allowShift && Boolean(combo.shift) !== Boolean(e.shiftKey)) return false;

  if (combo.keyRange) {
    const [minKey, maxKey] = combo.keyRange;
    return e.key.length === 1 && e.key >= minKey && e.key <= maxKey;
  }

  if (combo.code === 'Space' || combo.key === ' ') {
    return e.code === 'Space' || e.key === ' ';
  }

  if (combo.code && e.code === combo.code) {
    return true;
  }

  if (combo.key !== undefined) {
    if (combo.key.length === 1 && /[a-z]/i.test(combo.key)) {
      return e.key.toLowerCase() === combo.key.toLowerCase();
    }
    return e.key === combo.key;
  }

  return false;
}

export function matchesShortcutDefinition(
  e: KeyEventLike,
  def: ShortcutDefinition,
): boolean {
  return def.combos.some((combo) => matchesShortcutCombo(e, combo));
}

export function matchesModalBlockedShortcut(e: KeyEventLike): boolean {
  return MODAL_BLOCKED_SHORTCUTS.some((def) => matchesShortcutDefinition(e, def));
}

export interface ShortcutHelpRow {
  readonly id: string;
  readonly scope: ShortcutScope;
  readonly labelKey: TranslationKey;
  readonly keyCaps: readonly ShortcutKeyToken[];
  readonly searchTokens: readonly string[];
  readonly shortcutIds: readonly ShortcutId[];
}

export interface ShortcutHelpGroup {
  readonly scope: ShortcutScope;
  readonly titleKey: TranslationKey;
  readonly rows: readonly ShortcutHelpRow[];
}

export function getShortcutHelpGroups(): readonly ShortcutHelpGroup[] {
  return SHORTCUT_SCOPES.map((scope) => {
    const rowMap = new Map<
      string,
      {
        id: string;
        scope: ShortcutScope;
        labelKey: TranslationKey;
        keyCaps: ShortcutKeyToken[];
        searchTokens: Set<string>;
        shortcutIds: ShortcutId[];
      }
    >();

    for (const def of SHORTCUT_REGISTRY) {
      if (def.scope !== scope) continue;
      let row = rowMap.get(def.helpRowId);
      if (!row) {
        row = {
          id: def.helpRowId,
          scope,
          labelKey: def.labelKey,
          keyCaps: def.helpKeyCaps ? [...def.helpKeyCaps] : [],
          searchTokens: new Set<string>(),
          shortcutIds: [],
        };
        rowMap.set(def.helpRowId, row);
      } else if (row.keyCaps.length === 0 && def.helpKeyCaps) {
        row.keyCaps = [...def.helpKeyCaps];
      }
      row.shortcutIds.push(def.id);
      for (const token of def.searchTokens ?? []) {
        row.searchTokens.add(token.toLowerCase());
      }
    }

    const rows: ShortcutHelpRow[] = Array.from(rowMap.values()).map((r) => ({
      id: r.id,
      scope: r.scope,
      labelKey: r.labelKey,
      keyCaps: r.keyCaps,
      searchTokens: Array.from(r.searchTokens),
      shortcutIds: r.shortcutIds,
    }));

    return {
      scope,
      titleKey: SHORTCUT_SCOPE_META[scope].groupTitleKey,
      rows,
    };
  });
}

/**
 * Expand a ShortcutCombo into canonical normalized keys for duplicate-detection tests.
 */
export function expandComboSignatures(combo: ShortcutCombo): string[] {
  const mods: string[] = [];
  if (combo.mod) mods.push('mod');
  if (combo.alt) mods.push('alt');
  if (combo.shift) mods.push('shift');
  if (combo.pointerOnly) mods.push('pointer');
  const prefix = mods.length > 0 ? `${mods.join('+')}+` : '';

  if (combo.keyRange) {
    const [start, end] = combo.keyRange;
    const out: string[] = [];
    for (let code = start.charCodeAt(0); code <= end.charCodeAt(0); code += 1) {
      out.push(`${prefix}${String.fromCharCode(code).toLowerCase()}`);
    }
    return out;
  }

  if (combo.code === 'Space' || combo.key === ' ') {
    return [`${prefix}space`];
  }

  const keyName = (combo.key ?? combo.code ?? '').toLowerCase();
  return [`${prefix}${keyName}`];
}
