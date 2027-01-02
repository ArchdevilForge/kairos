import { chartZh } from './slices/chart.zh';
import { reviewZh } from './slices/review.zh';
import { shellZh } from './slices/shell.zh';
import { trainZh } from './slices/train.zh';
import { watchZh } from './slices/watch.zh';

export const zh = {
  ...shellZh,
  ...chartZh,
  ...watchZh,
  ...reviewZh,
  ...trainZh,
} as const;

export type TranslationKey = keyof typeof zh;
