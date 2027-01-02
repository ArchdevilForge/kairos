import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeskClient } from '../services/deskClient';
import type { ChartDrawingItem, ChartDrawingPoint, DrawingKind } from '../types/kairos';

export type ChartDrawingAction = 'create' | 'update' | 'delete' | 'erase';

export interface UseChartDrawingsOptions {
  client: DeskClient;
  symbol: string;
  enabled?: boolean;
  onOptimisticCreate?: (tempId: number) => void;
  onCreatePersisted?: (tempId: number, created: ChartDrawingItem) => void;
  onErased?: () => void;
  onError?: (action: ChartDrawingAction, err: unknown) => void;
}

export interface UseChartDrawingsResult {
  drawings: ChartDrawingItem[];
  handleUserDrawing: (kind: DrawingKind, points: ChartDrawingPoint[]) => Promise<void>;
  handleDeleteDrawing: (id: number) => Promise<void>;
  handleUpdateDrawing: (id: number, points: ChartDrawingPoint[]) => Promise<void>;
  handleEraseDrawings: () => Promise<void>;
}

export function useChartDrawings({
  client,
  symbol,
  enabled = true,
  onOptimisticCreate,
  onCreatePersisted,
  onErased,
  onError,
}: UseChartDrawingsOptions): UseChartDrawingsResult {
  const [drawings, setDrawings] = useState<ChartDrawingItem[]>([]);

  const onOptimisticCreateRef = useRef(onOptimisticCreate);
  onOptimisticCreateRef.current = onOptimisticCreate;

  const onCreatePersistedRef = useRef(onCreatePersisted);
  onCreatePersistedRef.current = onCreatePersisted;

  const onErasedRef = useRef(onErased);
  onErasedRef.current = onErased;

  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  // Load drawings only when symbol changes (never on timeframe switch)
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const ac = new AbortController();
    client
      .getDrawings(symbol, ac.signal)
      .then((list) => {
        if (!cancelled) setDrawings(list);
      })
      .catch(() => {
        if (!cancelled) setDrawings([]);
      });
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [client, symbol, enabled]);

  const handleUserDrawing = useCallback(
    async (kind: DrawingKind, points: ChartDrawingPoint[]) => {
      const nowSec = Math.floor(Date.now() / 1000);
      const tempId = -Date.now() - Math.floor(Math.random() * 1000);
      const optimistic: ChartDrawingItem = {
        id: tempId,
        symbol,
        kind,
        points,
        created_at: nowSec,
        updated_at: nowSec,
      };
      setDrawings((prev) => [...prev, optimistic]);
      onOptimisticCreateRef.current?.(tempId);
      try {
        const created = await client.createDrawing({
          symbol,
          kind,
          points,
        });
        setDrawings((prev) =>
          prev.map((d) => (d.id === tempId ? { ...created, points: d.points } : d)),
        );
        onCreatePersistedRef.current?.(tempId, created);
      } catch (err) {
        onErrorRef.current?.('create', err);
      }
    },
    [client, symbol],
  );

  const handleDeleteDrawing = useCallback(
    async (id: number) => {
      setDrawings((prev) => prev.filter((d) => d.id !== id));
      if (id <= 0) return;
      try {
        await client.deleteDrawing(id);
      } catch (err) {
        onErrorRef.current?.('delete', err);
      }
    },
    [client],
  );

  const handleUpdateDrawing = useCallback(
    async (id: number, points: ChartDrawingPoint[]) => {
      setDrawings((prev) => prev.map((d) => (d.id === id ? { ...d, points } : d)));
      if (id <= 0) return;
      try {
        const updated = await client.updateDrawing(id, { points });
        setDrawings((prev) => prev.map((d) => (d.id === id ? updated : d)));
      } catch (err) {
        onErrorRef.current?.('update', err);
      }
    },
    [client],
  );

  const handleEraseDrawings = useCallback(async () => {
    setDrawings([]);
    try {
      await client.deleteDrawingsForSymbol(symbol);
      onErasedRef.current?.();
    } catch (err) {
      onErrorRef.current?.('erase', err);
    }
  }, [client, symbol]);

  return {
    drawings,
    handleUserDrawing,
    handleDeleteDrawing,
    handleUpdateDrawing,
    handleEraseDrawings,
  };
}
