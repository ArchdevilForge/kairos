import type { TranslationKey } from '../i18n';

export type ShortcutGroupId = 'global' | 'watch' | 'chart' | 'review' | 'train';

export type ShortcutKeyToken =
  | 'CMD_OR_CTRL'
  | 'CTRL_OR_CMD'
  | 'ARROW_LEFT'
  | 'ARROW_RIGHT'
  | 'ARROW_UP'
  | 'ARROW_DOWN'
  | '...'
  | (string & {});

export interface ShortcutCatalogRow {
  id: string;
  keys: readonly ShortcutKeyToken[];
  labelKey: TranslationKey;
}

export interface ShortcutCatalogGroup {
  id: ShortcutGroupId;
  titleKey: TranslationKey;
  rows: readonly ShortcutCatalogRow[];
}

export const SHORTCUT_CATALOG: readonly ShortcutCatalogGroup[] = [
  {
    id: 'global',
    titleKey: 'shortcuts.group.global',
    rows: [
      { id: 'global.palette', keys: ['CMD_OR_CTRL', 'K'], labelKey: 'shortcuts.item.palette' },
      {
        id: 'global.switchView',
        keys: ['CMD_OR_CTRL', '1', '...', '4'],
        labelKey: 'shortcuts.item.switchView',
      },
      {
        id: 'global.uiZoom',
        keys: ['CMD_OR_CTRL', '=', '-', '0'],
        labelKey: 'shortcuts.item.uiZoom',
      },
      { id: 'global.help', keys: ['?'], labelKey: 'shortcuts.item.help' },
      { id: 'global.escape', keys: ['Esc'], labelKey: 'shortcuts.item.escape' },
    ],
  },
  {
    id: 'watch',
    titleKey: 'shortcuts.group.watch',
    rows: [
      { id: 'watch.timeframes', keys: ['1', '...', '5'], labelKey: 'shortcuts.item.timeframes' },
      { id: 'watch.split', keys: ['S'], labelKey: 'shortcuts.item.split' },
      { id: 'watch.multiTf', keys: ['M'], labelKey: 'shortcuts.item.multiTf' },
      { id: 'watch.queueNav', keys: ['J', 'K'], labelKey: 'shortcuts.item.queueNav' },
    ],
  },
  {
    id: 'chart',
    titleKey: 'shortcuts.group.chart',
    rows: [
      { id: 'chart.quickRuler', keys: ['Shift', 'Drag'], labelKey: 'shortcuts.item.quickRuler' },
      { id: 'chart.magnetInvert', keys: ['CTRL_OR_CMD'], labelKey: 'shortcuts.item.magnetInvert' },
      { id: 'chart.deleteDrawing', keys: ['Del'], labelKey: 'shortcuts.item.deleteDrawing' },
    ],
  },
  {
    id: 'review',
    titleKey: 'shortcuts.group.review',
    rows: [
      { id: 'review.playPause', keys: ['Space'], labelKey: 'shortcuts.item.playPause' },
      {
        id: 'review.stepCursor',
        keys: ['ARROW_LEFT', 'ARROW_RIGHT'],
        labelKey: 'shortcuts.item.stepCursor',
      },
      { id: 'review.jumpAnomaly', keys: ['A', 'N'], labelKey: 'shortcuts.item.jumpAnomaly' },
      { id: 'review.acts', keys: ['1', '2', '3'], labelKey: 'shortcuts.item.reviewActs' },
      { id: 'review.jumpEntry', keys: ['E'], labelKey: 'shortcuts.item.reviewJumpEntry' },
      { id: 'review.jumpExit', keys: ['X'], labelKey: 'shortcuts.item.reviewJumpExit' },
      { id: 'review.resetRange', keys: ['R'], labelKey: 'shortcuts.item.reviewResetRange' },
      { id: 'review.toggleRail', keys: ['['], labelKey: 'shortcuts.item.reviewToggleRail' },
      {
        id: 'review.nextSubject',
        keys: ['J', 'ARROW_DOWN'],
        labelKey: 'shortcuts.item.reviewNextSubject',
      },
      {
        id: 'review.prevSubject',
        keys: ['K', 'ARROW_UP'],
        labelKey: 'shortcuts.item.reviewPrevSubject',
      },
    ],
  },
  {
    id: 'train',
    titleKey: 'shortcuts.group.train',
    rows: [
      { id: 'train.stepOne', keys: ['Space'], labelKey: 'shortcuts.item.trainStepOne' },
      { id: 'train.stepMany', keys: ['ARROW_RIGHT'], labelKey: 'shortcuts.item.trainStepMany' },
      { id: 'train.replay', keys: ['P', 'F'], labelKey: 'shortcuts.item.trainReplay' },
      { id: 'train.random', keys: ['R'], labelKey: 'shortcuts.item.trainRandom' },
      { id: 'train.sizing', keys: ['1', '2', '3'], labelKey: 'shortcuts.item.trainSizing' },
      { id: 'train.open', keys: ['L', 'S'], labelKey: 'shortcuts.item.trainOpen' },
      { id: 'train.close', keys: ['C', 'H'], labelKey: 'shortcuts.item.trainClose' },
      { id: 'train.slTp', keys: ['T', 'E'], labelKey: 'shortcuts.item.trainSlTp' },
      { id: 'train.dock', keys: ['B', 'Shift+B'], labelKey: 'shortcuts.item.trainDock' },
    ],
  },
];
