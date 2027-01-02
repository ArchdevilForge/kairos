import { chartEn } from './slices/chart.en';
import { reviewEn } from './slices/review.en';
import { shellEn } from './slices/shell.en';
import { trainEn } from './slices/train.en';
import { watchEn } from './slices/watch.en';
import type { TranslationKey } from './zh';

export const en: Record<TranslationKey, string> = {
  ...shellEn,
  ...chartEn,
  ...watchEn,
  ...reviewEn,
  ...trainEn,
};
