/** Detect the browser/system IANA timezone, falling back to 'UTC' if unavailable. */
export function detectSystemTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === 'string' && tz.trim().length > 0) {
      return tz.trim();
    }
  } catch {
    // Ignore Intl resolution errors in restricted environments.
  }
  return 'UTC';
}
