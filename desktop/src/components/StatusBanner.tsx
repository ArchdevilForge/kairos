import React, { useEffect } from 'react';
import { useLiveAnnouncer, type LivePoliteness } from './LiveAnnouncer';

export type StatusBannerVariant = 'alert' | 'status';
export type StatusBannerAnnounceMode = 'inline' | 'live' | 'none';

export interface StatusBannerProps
  extends Omit<React.HTMLAttributes<HTMLElement>, 'role'> {
  variant?: StatusBannerVariant;
  as?: 'div' | 'p' | 'span';
  /**
   * Controls how assistive technologies are notified without causing duplicate announcements:
   * - 'inline' (default): renders role="alert"/role="status" and aria-live directly on the element.
   * - 'live': announces `announceText` via the persistent root LiveAnnouncer without adding inline live roles.
   * - 'none': visual only.
   */
  announce?: StatusBannerAnnounceMode;
  /** Text to announce through LiveAnnouncer when `announce="live"`. */
  announceText?: string;
  /** Optional version counter/key to force re-announcing identical messages when `announce="live"`. */
  announceVersion?: number | string;
  /** Optional debounce delay in ms when `announce="live"`. */
  debounceMs?: number;
  /** Optional debounce key when `announce="live"`. */
  announceKey?: string;
}

export function StatusBanner({
  variant = 'status',
  as = 'div',
  announce = 'inline',
  announceText,
  announceVersion,
  debounceMs,
  announceKey,
  children,
  ...rest
}: StatusBannerProps) {
  const { announce: announceLive } = useLiveAnnouncer();

  useEffect(() => {
    if (announce !== 'live') return;
    const text = announceText?.trim();
    if (!text) return;
    const politeness: LivePoliteness = variant === 'alert' ? 'assertive' : 'polite';
    announceLive(text, politeness, {
      debounceMs,
      key: announceKey,
      forceRepeat: true,
    });
  }, [announce, announceKey, announceLive, announceText, announceVersion, debounceMs, variant]);

  const inlineAriaProps =
    announce === 'inline'
      ? {
          role: variant === 'alert' ? ('alert' as const) : ('status' as const),
          'aria-live': variant === 'alert' ? ('assertive' as const) : ('polite' as const),
          'aria-atomic': true,
        }
      : {};

  const Tag = as;
  return (
    <Tag {...inlineAriaProps} {...rest}>
      {children}
    </Tag>
  );
}
