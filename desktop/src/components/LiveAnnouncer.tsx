import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

export type LivePoliteness = 'polite' | 'assertive';

export interface AnnounceOptions {
  /** Debounce delay in milliseconds for high-frequency updates. */
  debounceMs?: number;
  /** Optional key to coalesce or cancel pending debounced announcements from the same source. */
  key?: string;
  /** Force clearing and re-inserting when the new message matches the previous message (default: true). */
  forceRepeat?: boolean;
}

export interface LiveAnnouncerContextValue {
  announce: (
    message: string,
    politeness?: LivePoliteness,
    options?: AnnounceOptions,
  ) => void;
  clear: (politeness?: LivePoliteness) => void;
}

const LiveAnnouncerContext = createContext<LiveAnnouncerContextValue | null>(null);

const REPEAT_REINSERT_DELAY_MS = 16;

export function LiveAnnouncerProvider({ children }: { children: React.ReactNode }) {
  const [politeMessage, setPoliteMessage] = useState('');
  const [assertiveMessage, setAssertiveMessage] = useState('');

  const lastMessageRef = useRef<Record<LivePoliteness, string>>({
    polite: '',
    assertive: '',
  });
  const reinsertTimersRef = useRef<Record<LivePoliteness, number | null>>({
    polite: null,
    assertive: null,
  });
  const debounceTimersRef = useRef<Map<string, number>>(new Map());

  const cancelReinsert = useCallback((politeness: LivePoliteness) => {
    const existing = reinsertTimersRef.current[politeness];
    if (existing !== null) {
      window.clearTimeout(existing);
      reinsertTimersRef.current[politeness] = null;
    }
  }, []);

  const setChannelMessage = useCallback((politeness: LivePoliteness, next: string) => {
    lastMessageRef.current[politeness] = next;
    if (politeness === 'assertive') {
      setAssertiveMessage(next);
    } else {
      setPoliteMessage(next);
    }
  }, []);

  const commitAnnouncement = useCallback(
    (politeness: LivePoliteness, text: string, forceRepeat: boolean) => {
      cancelReinsert(politeness);
      const prev = lastMessageRef.current[politeness];
      if (forceRepeat && prev === text) {
        // Keep lastMessageRef as `text` while clearing rendered state so that
        // synchronous duplicate calls (e.g. React StrictMode double-effect)
        // stay on the clear-then-reinsert path instead of collapsing in a batch.
        if (politeness === 'assertive') {
          setAssertiveMessage('');
        } else {
          setPoliteMessage('');
        }
        reinsertTimersRef.current[politeness] = window.setTimeout(() => {
          reinsertTimersRef.current[politeness] = null;
          setChannelMessage(politeness, text);
        }, REPEAT_REINSERT_DELAY_MS);
        return;
      }
      setChannelMessage(politeness, text);
    },
    [cancelReinsert, setChannelMessage],
  );

  const announce = useCallback(
    (
      message: string,
      politeness: LivePoliteness = 'polite',
      options?: AnnounceOptions,
    ) => {
      const normalized = message.trim();
      const debounceMs = options?.debounceMs ?? 0;
      const forceRepeat = options?.forceRepeat !== false;
      const timerKey = options?.key ?? `${politeness}:default`;

      const pending = debounceTimersRef.current.get(timerKey);
      if (pending !== undefined) {
        window.clearTimeout(pending);
        debounceTimersRef.current.delete(timerKey);
      }

      if (!normalized) {
        return;
      }

      if (debounceMs > 0) {
        const handle = window.setTimeout(() => {
          debounceTimersRef.current.delete(timerKey);
          commitAnnouncement(politeness, normalized, forceRepeat);
        }, debounceMs);
        debounceTimersRef.current.set(timerKey, handle);
        return;
      }

      commitAnnouncement(politeness, normalized, forceRepeat);
    },
    [commitAnnouncement],
  );

  const clear = useCallback(
    (politeness?: LivePoliteness) => {
      if (!politeness || politeness === 'polite') {
        cancelReinsert('polite');
        setChannelMessage('polite', '');
      }
      if (!politeness || politeness === 'assertive') {
        cancelReinsert('assertive');
        setChannelMessage('assertive', '');
      }
    },
    [cancelReinsert, setChannelMessage],
  );

  useEffect(() => {
    const debounceTimers = debounceTimersRef.current;
    const reinsertTimers = reinsertTimersRef.current;
    return () => {
      for (const timer of debounceTimers.values()) {
        window.clearTimeout(timer);
      }
      debounceTimers.clear();
      if (reinsertTimers.polite !== null) {
        window.clearTimeout(reinsertTimers.polite);
        reinsertTimers.polite = null;
      }
      if (reinsertTimers.assertive !== null) {
        window.clearTimeout(reinsertTimers.assertive);
        reinsertTimers.assertive = null;
      }
    };
  }, []);

  const value = useMemo(
    () => ({ announce, clear }),
    [announce, clear],
  );

  return (
    <LiveAnnouncerContext.Provider value={value}>
      {children}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-live-announcer="polite"
        className="sr-only"
      >
        {politeMessage}
      </div>
      <div
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        data-live-announcer="assertive"
        className="sr-only"
      >
        {assertiveMessage}
      </div>
    </LiveAnnouncerContext.Provider>
  );
}

const NOOP_ANNOUNCER: LiveAnnouncerContextValue = {
  announce: () => {},
  clear: () => {},
};

export function useLiveAnnouncer(): LiveAnnouncerContextValue {
  return useContext(LiveAnnouncerContext) ?? NOOP_ANNOUNCER;
}
