import { chartZh } from './slices/chart.zh';
import { shellZh } from './slices/shell.zh';
import { watchZh } from './slices/watch.zh';

export const coreZh: Readonly<Record<string, string>> = {
  ...shellZh,
  ...chartZh,
  ...watchZh,
};
