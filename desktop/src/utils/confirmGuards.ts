export const CONFIRM_ARM_TIMEOUT_MS = 4000;

export interface TwoStepConfirmTransition {
  nextArmed: boolean;
  shouldExecute: boolean;
}

/**
 * Pure state transition for two-step destructive actions:
 * first activation arms confirmation; second activation executes and disarms.
 */
export function stepTwoStepConfirm(armed: boolean): TwoStepConfirmTransition {
  if (armed) {
    return { nextArmed: false, shouldExecute: true };
  }
  return { nextArmed: true, shouldExecute: false };
}

export interface SettingsFormSnapshot {
  marketExchange: string;
  accountExchange: string;
  timezone: string;
  proxyUrl: string;
  apiKey: string;
  apiSecret: string;
  apiPassphrase: string;
}

export interface SettingsFormInitial {
  marketExchange: string;
  accountExchange: string;
  timezone: string;
  proxyUrl: string;
}

/**
 * Returns true when any persisted SettingsModal form field differs from its
 * initial value or when any non-empty credential input has been entered.
 */
export function isSettingsFormDirty(
  current: SettingsFormSnapshot,
  initial: SettingsFormInitial,
): boolean {
  if (current.marketExchange !== initial.marketExchange) return true;
  if (current.accountExchange !== initial.accountExchange) return true;
  if (current.timezone.trim() !== initial.timezone.trim()) return true;
  if (current.proxyUrl.trim() !== initial.proxyUrl.trim()) return true;
  if (
    current.apiKey.trim().length > 0 ||
    current.apiSecret.trim().length > 0 ||
    current.apiPassphrase.trim().length > 0
  ) {
    return true;
  }
  return false;
}

export type DirtyCloseAction = 'close' | 'prompt';

/**
 * Determines whether a close request on a modal with unsaved changes should
 * close immediately or surface an inline discard confirmation prompt.
 */
export function resolveDirtyCloseAction(isDirty: boolean): DirtyCloseAction {
  return isDirty ? 'prompt' : 'close';
}
