/**
 * Canonical symbol formatting and base-coin extraction helpers shared across
 * desktop views, components, and utilities.
 */

/**
 * Strips the perpetual settlement suffix (`:USDT`) for display.
 * When `marketLabel` is provided and `sym` is `"MARKET"`, returns `marketLabel`.
 */
export function cleanSymbol(sym: string, marketLabel?: string): string {
  if (marketLabel !== undefined && sym.trim().toUpperCase() === 'MARKET') {
    return marketLabel;
  }
  return sym.replace(/:USDT$/i, '');
}

/** Strips the trailing `:USDT` settlement suffix from a perpetual symbol. */
export function stripQuote(sym: string): string {
  return sym.replace(/:USDT$/i, '');
}

/** Extracts the short ticker by removing `/USDT:USDT`, `/USDT`, or `:USDT` suffixes. */
export function shortTicker(sym: string): string {
  return sym.replace(/\/USDT(:USDT)?$/i, '').replace(/:USDT$/i, '');
}

/** Extracts the base coin ticker (e.g. `BTC/USDT:USDT`, `BTCUSDT` -> `BTC`). */
export function baseCoin(sym: string): string {
  const clean = sym.trim().replace(/\/USDT(:USDT)?$/i, '').replace(/:USDT$/i, '');
  if (clean.length > 4 && /USDT$/i.test(clean)) {
    return clean.slice(0, -4);
  }
  return clean;
}

/** Reports whether two symbol strings refer to the same base asset. */
export function isSameBaseSymbol(a: string, b: string): boolean {
  return shortTicker(a).toUpperCase() === shortTicker(b).toUpperCase();
}
