import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeskClient } from '../services/deskClient';
import type {
  TraderProfile,
  TraderRecordsResponse,
  TraderSource,
} from '../types/kairos';

export interface SelectedTraderEntry {
  id: string;
  source: TraderSource;
  externalId: string;
  nickname: string;
  colorVar: string;
}

export interface TraderOverlayPersisted {
  enabled: boolean;
  selected: SelectedTraderEntry[];
  /** True once the default leaderboard seed or any manual edit has been persisted. */
  seeded: boolean;
}

export const TRADER_OVERLAY_STORAGE_KEY = 'kairos.desk.traderOverlay.v1';
export const TRADER_OVERLAY_CHANGED_EVENT = 'kairos-trader-overlay-changed';

/** The default board fetched for the very first run (all sources, ROI ranked). */
export const TRADER_DEFAULT_SEED_QUERY = {
  source: 'all',
  sort: 'roi',
  limit: 80,
} as const;

export const MAX_SELECTED_TRADERS = 12;

export const TRADER_COLOR_PALETTE: readonly string[] = [
  'var(--accent-info)',
  'var(--accent-brand)',
  'var(--state-warn)',
  'var(--candle-bull)',
  'var(--pnl-pos)',
  'var(--pnl-neg)',
];

function isTraderSource(raw: unknown): raw is TraderSource {
  return raw === 'binance' || raw === 'okx' || raw === 'hyperliquid';
}

export function loadTraderOverlayState(): TraderOverlayPersisted {
  try {
    const raw = window.localStorage.getItem(TRADER_OVERLAY_STORAGE_KEY);
    // First run: overlay starts on and waits for the leaderboard seed.
    if (!raw) return { enabled: true, selected: [], seeded: false };
    const parsed = JSON.parse(raw) as Partial<TraderOverlayPersisted>;
    const enabled = Boolean(parsed?.enabled);
    const list = Array.isArray(parsed?.selected)
      ? parsed.selected
          .filter(
            (s): s is SelectedTraderEntry =>
              Boolean(s) &&
              typeof s.id === 'string' &&
              isTraderSource(s.source) &&
              typeof s.externalId === 'string' &&
              s.externalId.length > 0 &&
              typeof s.nickname === 'string' &&
              typeof s.colorVar === 'string',
          )
          .slice(0, MAX_SELECTED_TRADERS)
      : [];
    // Legacy payloads (no seeded flag) already carry a user choice: never re-seed them.
    const seeded = typeof parsed?.seeded === 'boolean' ? parsed.seeded : true;
    return { enabled, selected: list, seeded };
  } catch {
    return { enabled: false, selected: [], seeded: false };
  }
}

export function saveTraderOverlayState(state: TraderOverlayPersisted): void {
  try {
    const trimmed: TraderOverlayPersisted = {
      enabled: Boolean(state.enabled),
      selected: state.selected.slice(0, MAX_SELECTED_TRADERS),
      seeded: Boolean(state.seeded),
    };
    window.localStorage.setItem(TRADER_OVERLAY_STORAGE_KEY, JSON.stringify(trimmed));
    window.dispatchEvent(new CustomEvent(TRADER_OVERLAY_CHANGED_EVENT));
  } catch {
    // Ignore storage error.
  }
}

export function pickNextTraderColor(existing: readonly SelectedTraderEntry[]): string {
  const used = new Set(existing.map((e) => e.colorVar));
  return TRADER_COLOR_PALETTE.find((c) => !used.has(c)) ?? TRADER_COLOR_PALETTE[existing.length % TRADER_COLOR_PALETTE.length];
}

export function useTraderOverlay(client: DeskClient) {
  const [overlayState, setOverlayState] = useState<TraderOverlayPersisted>(() =>
    loadTraderOverlayState(),
  );
  const [recordsByTrader, setRecordsByTrader] = useState<Record<string, TraderRecordsResponse>>({});
  const [loadingRecords, setLoadingRecords] = useState(false);

  // Sync changes across Watch & Train workspaces instantaneously
  useEffect(() => {
    const onChanged = () => {
      setOverlayState(loadTraderOverlayState());
    };
    window.addEventListener(TRADER_OVERLAY_CHANGED_EVENT, onChanged);
    window.addEventListener('storage', onChanged);
    return () => {
      window.removeEventListener(TRADER_OVERLAY_CHANGED_EVENT, onChanged);
      window.removeEventListener('storage', onChanged);
    };
  }, []);

  const commitState = useCallback(
    (updater: (prev: TraderOverlayPersisted) => TraderOverlayPersisted) => {
      setOverlayState((prev) => {
        const next = updater(prev);
        saveTraderOverlayState(next);
        return next;
      });
    },
    [],
  );

  const toggleEnabled = useCallback(() => {
    commitState((prev) => ({ ...prev, enabled: !prev.enabled }));
  }, [commitState]);

  const setEnabled = useCallback(
    (enabled: boolean) => {
      commitState((prev) => ({ ...prev, enabled }));
    },
    [commitState],
  );

  const toggleTrader = useCallback(
    (trader: Pick<TraderProfile, 'id' | 'source' | 'external_id' | 'nickname'>) => {
      commitState((prev) => {
        const exists = prev.selected.some((e) => e.id === trader.id);
        if (exists) {
          return {
            ...prev,
            selected: prev.selected.filter((e) => e.id !== trader.id),
            seeded: true,
          };
        }
        if (prev.selected.length >= MAX_SELECTED_TRADERS) {
          return { ...prev, seeded: true };
        }
        const entry: SelectedTraderEntry = {
          id: trader.id,
          source: trader.source,
          externalId: trader.external_id,
          nickname: trader.nickname,
          colorVar: pickNextTraderColor(prev.selected),
        };
        return {
          enabled: true,
          selected: [...prev.selected, entry],
          seeded: true,
        };
      });
    },
    [commitState],
  );

  /** Add every given trader that is not selected yet, honouring MAX_SELECTED_TRADERS. */
  const selectTraders = useCallback(
    (traders: readonly Pick<TraderProfile, 'id' | 'source' | 'external_id' | 'nickname'>[]) => {
      commitState((prev) => {
        const selected = [...prev.selected];
        const seen = new Set(selected.map((e) => e.id));
        let added = 0;
        for (const trader of traders) {
          if (selected.length >= MAX_SELECTED_TRADERS) break;
          if (seen.has(trader.id)) continue;
          seen.add(trader.id);
          added += 1;
          selected.push({
            id: trader.id,
            source: trader.source,
            externalId: trader.external_id,
            nickname: trader.nickname,
            colorVar: pickNextTraderColor(selected),
          });
        }
        if (added === 0) {
          return { ...prev, seeded: true };
        }
        return {
          enabled: selected.length > 0 ? true : prev.enabled,
          selected,
          seeded: true,
        };
      });
    },
    [commitState],
  );

  const clearTraders = useCallback(() => {
    commitState((prev) => ({ ...prev, selected: [], seeded: true }));
  }, [commitState]);

  // First run: seed the overlay with the top of the default leaderboard (select-all by default).
  const seedAttemptedRef = useRef(false);
  useEffect(() => {
    if (overlayState.seeded) return;
    if (overlayState.selected.length > 0) return;
    if (seedAttemptedRef.current) return;
    seedAttemptedRef.current = true;
    let cancelled = false;
    void (async () => {
      try {
        const res = await client.getPublicTraders({ ...TRADER_DEFAULT_SEED_QUERY });
        if (cancelled) return;
        const entries: SelectedTraderEntry[] = [];
        for (const trader of res.traders.slice(0, MAX_SELECTED_TRADERS)) {
          entries.push({
            id: trader.id,
            source: trader.source,
            externalId: trader.external_id,
            nickname: trader.nickname,
            colorVar: pickNextTraderColor(entries),
          });
        }
        if (entries.length === 0) {
          // Empty board: stay unseeded so a later mount can retry.
          seedAttemptedRef.current = false;
          return;
        }
        commitState((prev) => {
          if (prev.seeded || prev.selected.length > 0) return prev;
          return { enabled: true, selected: entries, seeded: true };
        });
      } catch {
        if (!cancelled) seedAttemptedRef.current = false;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, commitState, overlayState.seeded, overlayState.selected.length]);

  const addCustomTrader = useCallback(
    (source: TraderSource, externalId: string, nickname?: string) => {
      const cleanId = externalId.trim();
      if (!cleanId) return;
      const normId = `${source}:${cleanId.toLowerCase()}`;
      const label =
        nickname?.trim() ||
        (cleanId.length > 14 ? `${cleanId.slice(0, 6)}...${cleanId.slice(-4)}` : cleanId);
      toggleTrader({
        id: normId,
        source,
        external_id: cleanId,
        nickname: label,
      });
    },
    [toggleTrader],
  );

  const refreshSelectedRecords = useCallback(
    async (force = false) => {
      if (overlayState.selected.length === 0) {
        setRecordsByTrader({});
        return;
      }
      setLoadingRecords(true);
      try {
        const entries = await Promise.all(
          overlayState.selected.map(async (sel) => {
            try {
              const res = await client.getPublicTraderRecords({
                source: sel.source,
                id: sel.externalId,
                name: sel.nickname,
                limit: 80,
                force,
              });
              return [sel.id, res] as const;
            } catch {
              return null;
            }
          }),
        );
        const map: Record<string, TraderRecordsResponse> = {};
        for (const item of entries) {
          if (item) map[item[0]] = item[1];
        }
        setRecordsByTrader(map);
      } finally {
        setLoadingRecords(false);
      }
    },
    [client, overlayState.selected],
  );

  useEffect(() => {
    if (overlayState.selected.length === 0) {
      setRecordsByTrader({});
      return;
    }
    if (!overlayState.enabled) return;
    void refreshSelectedRecords(false);
  }, [overlayState.enabled, overlayState.selected, refreshSelectedRecords]);

  return {
    enabled: overlayState.enabled,
    selected: overlayState.selected,
    recordsByTrader,
    loadingRecords,
    toggleEnabled,
    setEnabled,
    toggleTrader,
    selectTraders,
    clearTraders,
    addCustomTrader,
    refreshSelectedRecords,
  };
}
