import { useSyncExternalStore } from 'react';
import { getTimezone, subscribeTimezone } from './timezone';

/** React hook that subscribes to the active display IANA timezone store. */
export function useTimezone(): string {
  return useSyncExternalStore(subscribeTimezone, getTimezone, getTimezone);
}
