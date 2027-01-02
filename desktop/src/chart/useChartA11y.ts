import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Throttles polite live-region announcements so rapid keyboard stepping
 * does not flood screen readers, while guaranteeing the final state is announced.
 */
export function useThrottledAnnouncement(delayMs = 180) {
  const [announcement, setAnnouncement] = useState('');
  const lastSentAtRef = useRef(0);
  const pendingTimerRef = useRef<number | null>(null);
  const pendingMsgRef = useRef<string | null>(null);

  const announce = useCallback(
    (message: string, immediate = false) => {
      const trimmed = message.trim();
      if (!trimmed) return;

      if (pendingTimerRef.current !== null) {
        window.clearTimeout(pendingTimerRef.current);
        pendingTimerRef.current = null;
      }

      const now = Date.now();
      const elapsed = now - lastSentAtRef.current;

      if (immediate || elapsed >= delayMs) {
        lastSentAtRef.current = now;
        pendingMsgRef.current = null;
        setAnnouncement(trimmed);
        return;
      }

      pendingMsgRef.current = trimmed;
      pendingTimerRef.current = window.setTimeout(() => {
        pendingTimerRef.current = null;
        if (pendingMsgRef.current) {
          lastSentAtRef.current = Date.now();
          setAnnouncement(pendingMsgRef.current);
          pendingMsgRef.current = null;
        }
      }, Math.max(16, delayMs - elapsed));
    },
    [delayMs],
  );

  const clear = useCallback(() => {
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
    pendingMsgRef.current = null;
    setAnnouncement('');
  }, []);

  useEffect(() => {
    return () => {
      if (pendingTimerRef.current !== null) {
        window.clearTimeout(pendingTimerRef.current);
      }
    };
  }, []);

  return { announcement, announce, clear };
}
