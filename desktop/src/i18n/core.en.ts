import { chartEn } from './slices/chart.en';
import { shellEn } from './slices/shell.en';
import { watchEn } from './slices/watch.en';

export const coreEn: Readonly<Record<string, string>> = {
  ...shellEn,
  ...chartEn,
  ...watchEn,
};
