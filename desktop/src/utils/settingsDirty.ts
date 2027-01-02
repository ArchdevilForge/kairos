/**
 * Pure dirty-state detection for SettingsModal editable fields.
 */

export interface SettingsFormInitial {
  marketExchange: string;
  accountExchange: string;
  timezone: string;
  proxyUrl: string;
}

export interface SettingsFormCurrent extends SettingsFormInitial {
  apiKey: string;
  apiSecret: string;
  apiPassphrase: string;
}

export function isSettingsFormDirty(
  initial: SettingsFormInitial,
  current: SettingsFormCurrent,
): boolean {
  if (current.marketExchange !== initial.marketExchange) return true;
  if (current.accountExchange !== initial.accountExchange) return true;
  if (current.timezone.trim() !== initial.timezone.trim()) return true;
  if (current.proxyUrl.trim() !== initial.proxyUrl.trim()) return true;
  if (current.apiKey.trim().length > 0) return true;
  if (current.apiSecret.trim().length > 0) return true;
  if (current.apiPassphrase.trim().length > 0) return true;
  return false;
}
