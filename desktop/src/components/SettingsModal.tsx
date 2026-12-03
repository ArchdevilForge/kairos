import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  BellOff,
  Eye,
  EyeOff,
  Globe,
  Lock,
  RefreshCw,
  Save,
  X,
} from 'lucide-react';
import { useI18n, type Locale } from '../i18n';
import type {
  AccountSyncResponse,
  DeskStatus,
  UpdateSettingsRequest,
} from '../types/kairos';
import {
  formatExchangeLabel,
  resolveAccountExchange,
  resolveMarketExchange,
  type AccountExchange,
} from '../utils/doctrine';
import { THEME_OPTIONS, type ThemeId } from '../utils/themes';
import { SegmentedControl, type SegmentedOption } from './SegmentedControl';

export interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  status: DeskStatus;
  chimeEnabled: boolean;
  onToggleChime: () => void;
  theme: ThemeId;
  onChangeTheme: (id: ThemeId) => void;
  syncingAccount: boolean;
  onSyncAccount: (opts?: { rethrow?: boolean }) => Promise<AccountSyncResponse | undefined>;
  onSaveSettings: (
    req: UpdateSettingsRequest,
    syncAfter: boolean,
  ) => Promise<AccountSyncResponse | undefined>;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  onClose,
  status,
  chimeEnabled,
  onToggleChime,
  theme,
  onChangeTheme,
  syncingAccount,
  onSyncAccount,
  onSaveSettings,
}) => {
  const { locale, setLocale, t } = useI18n();
  const initialMarketExchange = resolveMarketExchange(status);
  const initialAccountExchange = resolveAccountExchange(status);

  const [marketExchange, setMarketExchange] = useState<AccountExchange>(initialMarketExchange);
  const [accountExchange, setAccountExchange] = useState<AccountExchange>(initialAccountExchange);
  const [timezone, setTimezone] = useState(status.timezone || 'Asia/Shanghai');
  const [proxyUrl, setProxyUrl] = useState(status.proxy_url ?? '');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [apiPassphrase, setApiPassphrase] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const timer = window.setTimeout(() => closeBtnRef.current?.focus(), 10);
    return () => {
      window.clearTimeout(timer);
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) {
        requestAnimationFrame(() => prev.focus());
      }
    };
  }, [open]);

  const exchangeOptions = useMemo<ReadonlyArray<SegmentedOption<AccountExchange>>>(
    () => [
      { value: 'bybit', label: 'Bybit' },
      { value: 'binance', label: locale === 'zh' ? '币安' : 'Binance' },
      { value: 'okx', label: 'OKX' },
    ],
    [locale],
  );

  const localeOptions = useMemo<ReadonlyArray<SegmentedOption<Locale>>>(
    () => [
      { value: 'zh', label: '中文' },
      { value: 'en', label: 'EN' },
    ],
    [],
  );

  useEffect(() => {
    if (!open) return;
    setMarketExchange(initialMarketExchange);
    setAccountExchange(initialAccountExchange);
    setTimezone(status.timezone || 'Asia/Shanghai');
    setProxyUrl(status.proxy_url ?? '');
    setApiKey('');
    setApiSecret('');
    setApiPassphrase('');
    setShowSecret(false);
    setErrorMsg(null);
    setSuccessMsg(null);
  }, [
    open,
    initialMarketExchange,
    initialAccountExchange,
    status.timezone,
    status.proxy_url,
  ]);

  if (!open) return null;

  const selectedAcctStatus =
    status.accounts?.[accountExchange] ??
    (status.account.exchange === accountExchange ? status.account : undefined);
  const acctConfigured = Boolean(selectedAcctStatus?.configured);
  const acctMasked = selectedAcctStatus?.api_key_masked ?? '';
  const acctBalance = selectedAcctStatus?.wallet_balance_usd ?? 0;
  const acctSyncError = selectedAcctStatus?.sync_error ?? '';

  const exchangeLabel = formatExchangeLabel(accountExchange, locale);
  const envPrefix =
    accountExchange === 'binance'
      ? 'BINANCE'
      : accountExchange === 'okx'
        ? 'OKX'
        : 'BYBIT';
  const permHintKey =
    accountExchange === 'binance'
      ? 'settings.apiPermHintBinance'
      : accountExchange === 'okx'
        ? 'settings.apiPermHintOkx'
        : 'settings.apiPermHintBybit';

  const handleAccountExchangeSwitch = (nextEx: AccountExchange) => {
    setAccountExchange(nextEx);
    setApiKey('');
    setApiSecret('');
    setApiPassphrase('');
    setShowSecret(false);
    setErrorMsg(null);
    setSuccessMsg(null);
  };

  const handleApiKeyChange = (value: string) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    if (accountExchange !== 'okx' && apiSecret === '') {
      const parts = value.trim().split(/\s+/);
      if (parts.length === 2 && parts[0].length >= 16 && parts[1].length >= 16) {
        setApiKey(parts[0]);
        setApiSecret(parts[1]);
        return;
      }
    }
    setApiKey(value);
  };

  const buildSettingsRequest = (): UpdateSettingsRequest | null => {
    const trimmedKey = apiKey.trim();
    const trimmedSecret = apiSecret.trim();
    const trimmedPass = apiPassphrase.trim();
    const hasKey = Boolean(trimmedKey);
    const hasSecret = Boolean(trimmedSecret);
    const hasPass = Boolean(trimmedPass);

    if (accountExchange === 'okx') {
      if (!acctConfigured && (hasKey || hasSecret || hasPass) && !(hasKey && hasSecret && hasPass)) {
        setErrorMsg(t('settings.err.okxCredsRequired'));
        return null;
      }
    } else if (!acctConfigured && hasKey !== hasSecret) {
      setErrorMsg(t('settings.err.keySecretRequired'));
      return null;
    }

    const req: UpdateSettingsRequest = {
      timezone: timezone.trim() || 'Asia/Shanghai',
      proxy_url: proxyUrl.trim(),
      market_exchange: marketExchange,
      account_exchange: accountExchange,
    };
    if (accountExchange === 'binance') {
      if (hasKey) req.binance_readonly_api_key = trimmedKey;
      if (hasSecret) req.binance_readonly_api_secret = trimmedSecret;
    } else if (accountExchange === 'okx') {
      if (hasKey) req.okx_readonly_api_key = trimmedKey;
      if (hasSecret) req.okx_readonly_api_secret = trimmedSecret;
      if (hasPass) req.okx_readonly_passphrase = trimmedPass;
    } else {
      if (hasKey) req.bybit_readonly_api_key = trimmedKey;
      if (hasSecret) req.bybit_readonly_api_secret = trimmedSecret;
    }
    return req;
  };

  const handleImmediateSync = async () => {
    setErrorMsg(null);
    setSuccessMsg(null);
    const needsSave =
      Boolean(apiKey.trim() || apiSecret.trim() || apiPassphrase.trim()) ||
      accountExchange !== initialAccountExchange ||
      marketExchange !== initialMarketExchange;

    if (needsSave) {
      const req = buildSettingsRequest();
      if (!req) return;
      setSaving(true);
      try {
        const res = await onSaveSettings(req, true);
        setApiKey('');
        setApiSecret('');
        setApiPassphrase('');
        if (res?.account) {
          setSuccessMsg(
            t('settings.syncSuccessDetail', {
              balance: res.account.wallet_balance_usd.toFixed(2),
              trades: res.synced_trades,
              fills: res.synced_fills,
            }),
          );
        } else {
          setSuccessMsg(t('settings.syncSuccess'));
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : t('settings.err.syncFailed'));
      } finally {
        setSaving(false);
      }
      return;
    }

    try {
      const res = await onSyncAccount({ rethrow: true });
      if (res?.account) {
        setSuccessMsg(
          t('settings.syncSuccessDetail', {
            balance: res.account.wallet_balance_usd.toFixed(2),
            trades: res.synced_trades,
            fills: res.synced_fills,
          }),
        );
      } else {
        setSuccessMsg(t('settings.syncSuccess'));
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('settings.err.syncFailed'));
    }
  };

  const submit = async (syncAfter: boolean) => {
    setSuccessMsg(null);
    const req = buildSettingsRequest();
    if (!req) return;

    setSaving(true);
    setErrorMsg(null);
    try {
      await onSaveSettings(req, syncAfter);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('settings.err.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="kairos-glass-backdrop kairos-animate-backdrop fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.title')}
        className="kairos-floating kairos-animate-modal kairos-contain-panel max-h-[88dvh] w-full max-w-[500px] overflow-y-auto rounded-[10px]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className="sticky top-0 z-10 flex items-center justify-between border-b px-4 py-3"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          <div>
            <h2
              className="font-editorial text-[17px] font-medium leading-tight"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('settings.title')}
            </h2>
            <p className="mt-0.5 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
              {t('settings.subtitle')}
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            className="kairos-btn rounded-[6px] border border-transparent p-1"
            style={{ color: 'var(--text-muted)' }}
            aria-label={t('settings.closeAria')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-4">
          {/* Section 1: Perpetual Futures Market Data Source */}
          <section
            className="rounded-[8px] border p-3 space-y-2"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span
                className="flex items-center gap-1.5 text-[11px] font-medium"
                style={{ color: 'var(--text-primary)' }}
              >
                <Globe className="h-3.5 w-3.5" style={{ color: 'var(--accent-brand)' }} />
                {t('settings.section.marketSource')}
              </span>
              <SegmentedControl<AccountExchange>
                options={exchangeOptions}
                value={marketExchange}
                onChange={(v) => {
                  setMarketExchange(v);
                  setErrorMsg(null);
                  setSuccessMsg(null);
                }}
                ariaLabel={t('settings.section.marketSource')}
                size="xs"
              />
            </div>
            <p className="text-[10px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              {t('settings.marketSourceHint')}
            </p>
          </section>

          {/* Section 2: Read-Only Exchange Account API */}
          <section
            className="rounded-[8px] border p-3 space-y-2.5"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span
                className="flex items-center gap-1.5 text-[11px] font-medium"
                style={{ color: 'var(--text-primary)' }}
              >
                <Lock className="h-3.5 w-3.5" style={{ color: 'var(--accent-info)' }} />
                {t('settings.accountExchangeLabel')}
              </span>
              <SegmentedControl<AccountExchange>
                options={exchangeOptions}
                value={accountExchange}
                onChange={handleAccountExchangeSwitch}
                ariaLabel={t('settings.accountExchangeLabel')}
                size="xs"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
                {t('settings.apiSectionTitle', { exchange: exchangeLabel })}
              </span>
              <span
                className="tabular-nums rounded px-1.5 py-0.5 text-[10px] font-medium"
                style={{
                  backgroundColor: acctConfigured
                    ? 'var(--candle-bull-soft)'
                    : 'var(--bg-elevated)',
                  color: acctConfigured ? 'var(--pnl-pos)' : 'var(--text-muted)',
                }}
              >
                {acctConfigured
                  ? t('settings.apiConfigured', {
                      masked: acctMasked,
                      balance: acctBalance.toFixed(2),
                    })
                  : t('settings.apiNotConfigured')}
              </span>
            </div>

            <div className="space-y-2">
              <input
                type="text"
                value={apiKey}
                onChange={(e) => handleApiKeyChange(e.target.value)}
                placeholder={
                  acctConfigured
                    ? t('settings.apiKeyKeepPlaceholder', { masked: acctMasked })
                    : t('settings.apiKeyPlaceholder', { envPrefix })
                }
                autoComplete="off"
                className="tabular-nums w-full rounded-[6px] border px-2.5 py-1.5 text-[12px] outline-none transition-colors focus:border-[var(--accent-brand)]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              />

              <div className="relative">
                <input
                  type={showSecret ? 'text' : 'password'}
                  value={apiSecret}
                  onChange={(e) => {
                    setErrorMsg(null);
                    setSuccessMsg(null);
                    setApiSecret(e.target.value);
                  }}
                  placeholder={t('settings.apiSecretPlaceholder', { envPrefix })}
                  autoComplete="new-password"
                  className="tabular-nums w-full rounded-[6px] border py-1.5 pr-8 pl-2.5 text-[12px] outline-none transition-colors focus:border-[var(--accent-brand)]"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                />
                <button
                  type="button"
                  onClick={() => setShowSecret((v) => !v)}
                  className="kairos-press absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-1 hover:opacity-80"
                  style={{ color: 'var(--text-muted)' }}
                  aria-label={
                    showSecret
                      ? t('settings.hideSecretAria')
                      : t('settings.showSecretAria')
                  }
                >
                  {showSecret ? (
                    <EyeOff className="h-3.5 w-3.5" />
                  ) : (
                    <Eye className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>

              {accountExchange === 'okx' ? (
                <input
                  type={showSecret ? 'text' : 'password'}
                  value={apiPassphrase}
                  onChange={(e) => {
                    setErrorMsg(null);
                    setSuccessMsg(null);
                    setApiPassphrase(e.target.value);
                  }}
                  placeholder={t('settings.apiPassphrasePlaceholder')}
                  autoComplete="new-password"
                  className="tabular-nums w-full rounded-[6px] border px-2.5 py-1.5 text-[12px] outline-none transition-colors focus:border-[var(--accent-brand)]"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                />
              ) : null}
            </div>

            <p className="text-[10px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              {t(permHintKey)}
            </p>

            {acctSyncError && !errorMsg ? (
              <p className="text-[11px]" style={{ color: 'var(--pnl-neg)' }}>
                {t('settings.lastSyncError', { error: acctSyncError })}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[10px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                {t('settings.secretsPrefix')}
                <code>~/.config/kairos/secrets.env</code>
                {t('settings.secretsSuffix')}
              </p>
              <button
                type="button"
                disabled={syncingAccount || saving}
                onClick={() => void handleImmediateSync()}
                className="kairos-btn flex shrink-0 items-center gap-1.5 rounded-[6px] border px-2.5 py-1 text-[11px] font-medium disabled:opacity-60"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                  color: acctSyncError ? 'var(--pnl-neg)' : 'var(--text-primary)',
                }}
              >
                <RefreshCw
                  className={`h-3 w-3 ${syncingAccount || saving ? 'animate-spin' : ''}`}
                />
                <span>{t('settings.syncNow')}</span>
              </button>
            </div>
          </section>

          {/* Section 3: Interface & Audio */}
          <section className="space-y-2.5">
            <div
              className="text-[10px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--text-muted)' }}
            >
              {t('settings.section.preferences')}
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <label className="block">
                <span
                  className="mb-1 block text-[11px] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('settings.timezoneLabel')}
                </span>
                <input
                  type="text"
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  placeholder="Asia/Shanghai"
                  className="w-full rounded-[6px] border px-2.5 py-1.5 text-[12px] outline-none transition-colors focus:border-[var(--accent-brand)]"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                />
              </label>

              <div className="flex flex-col justify-end">
                <button
                  type="button"
                  role="switch"
                  aria-checked={chimeEnabled}
                  onClick={onToggleChime}
                  className="kairos-btn flex h-[34px] items-center justify-between rounded-[6px] border px-2.5 text-[12px]"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-hairline)',
                    color: chimeEnabled ? 'var(--text-primary)' : 'var(--text-secondary)',
                  }}
                >
                  <span className="flex items-center gap-1.5">
                    {chimeEnabled ? (
                      <Bell className="h-3.5 w-3.5" style={{ color: 'var(--accent-brand)' }} />
                    ) : (
                      <BellOff className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />
                    )}
                    <span>{t('settings.chimeLabel')}</span>
                  </span>
                  <span
                    className="relative inline-flex h-[18px] w-[32px] shrink-0 items-center rounded-full transition-colors duration-200"
                    style={{
                      backgroundColor: chimeEnabled
                        ? 'var(--accent-brand)'
                        : 'var(--bg-elevated)',
                    }}
                  >
                    <span
                      className="inline-block h-[14px] w-[14px] rounded-full transition-transform duration-200"
                      style={{
                        backgroundColor: 'var(--text-primary)',
                        transform: chimeEnabled ? 'translateX(16px)' : 'translateX(2px)',
                      }}
                    />
                  </span>
                </button>
              </div>
            </div>

            <div
              className="flex items-center justify-between rounded-[7px] border px-3 py-2 text-[12px]"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
              }}
            >
              <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
                {t('settings.languageLabel')}
              </span>
              <SegmentedControl<Locale>
                options={localeOptions}
                value={locale}
                onChange={setLocale}
                ariaLabel={t('settings.languageLabel')}
                size="xs"
              />
            </div>

            <div
              className="rounded-[7px] border px-3 py-2"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
              }}
            >
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  {t('settings.themeLabel')}
                </span>
                <span className="text-[10px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                  {t('settings.themeActive')}
                </span>
              </div>
              <div
                role="group"
                aria-label={t('settings.themeLabel')}
                className="mt-1.5 grid grid-cols-2 gap-1.5"
              >
                {THEME_OPTIONS.map((option) => {
                  const active = option.id === theme;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onChangeTheme(option.id)}
                      className="kairos-btn flex items-center gap-1.5 rounded-[6px] border px-2 py-1 text-left text-[11px]"
                      style={{
                        backgroundColor: active ? 'var(--bg-elevated)' : 'var(--bg-surface)',
                        borderColor: active ? 'var(--accent-brand)' : 'var(--border-hairline)',
                        color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                      }}
                    >
                      <span
                        aria-hidden="true"
                        data-theme={option.id}
                        className="flex shrink-0 items-center gap-[3px]"
                      >
                        <span
                          className="h-2 w-2 rounded-full border"
                          style={{
                            backgroundColor: 'var(--bg-canvas)',
                            borderColor: 'var(--border-strong)',
                          }}
                        />
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{ backgroundColor: 'var(--accent-brand)' }}
                        />
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{ backgroundColor: 'var(--candle-bull)' }}
                        />
                      </span>
                      <span className="truncate">
                        {locale === 'zh' ? option.labelZh : option.labelEn}
                      </span>
                    </button>
                  );
                })}
              </div>
              <p className="mt-1.5 text-[10px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                {t('settings.themeHint')}
              </p>
            </div>
          </section>

          {/* Section 4: Network Proxy */}
          <section className="space-y-2">
            <div
              className="text-[10px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--text-muted)' }}
            >
              {t('settings.section.network')}
            </div>
            <label
              className="block rounded-[7px] border p-3"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
              }}
            >
              <span
                className="mb-1.5 block text-[11px] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('settings.proxyLabel')}
              </span>
              <input
                type="text"
                value={proxyUrl}
                onChange={(e) => {
                  setErrorMsg(null);
                  setSuccessMsg(null);
                  setProxyUrl(e.target.value);
                }}
                placeholder={t('settings.proxyPlaceholder')}
                className="w-full rounded-[6px] border px-2.5 py-1.5 font-mono text-[12px] outline-none transition-colors focus:border-[var(--accent-brand)]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              />
              <span
                className="mt-1.5 block text-[10px] leading-relaxed"
                style={{ color: 'var(--text-muted)' }}
              >
                {t('settings.proxyHint')}
              </span>
            </label>
          </section>

          {successMsg ? (
            <div
              className="kairos-animate-view tabular-nums rounded-[6px] border px-3 py-2 text-[12px]"
              style={{
                backgroundColor: 'var(--candle-bull-soft)',
                borderColor: 'var(--candle-bull)',
                color: 'var(--pnl-pos)',
              }}
            >
              {successMsg}
            </div>
          ) : null}

          {errorMsg ? (
            <div
              className="kairos-animate-view rounded-[6px] border px-3 py-2 text-[12px]"
              style={{
                backgroundColor: 'var(--candle-bear-soft)',
                borderColor: 'var(--candle-bear)',
                color: 'var(--pnl-neg)',
              }}
            >
              {errorMsg}
            </div>
          ) : null}
        </div>

        {/* Sticky Footer */}
        <div
          className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 border-t px-4 py-3"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          <button
            type="button"
            onClick={onClose}
            className="kairos-btn rounded-[6px] border px-3 py-1.5 text-[12px] font-medium"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            {t('settings.cancel')}
          </button>

          <button
            type="button"
            disabled={saving}
            onClick={() => void submit(false)}
            className="kairos-btn flex items-center gap-1.5 rounded-[6px] border px-3 py-1.5 text-[12px] font-medium disabled:opacity-60"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-strong)',
              color: 'var(--text-primary)',
            }}
          >
            <Save className="h-3.5 w-3.5" />
            {t('settings.save')}
          </button>

          <button
            type="button"
            disabled={saving}
            onClick={() => void submit(true)}
            className="kairos-press flex items-center gap-1.5 rounded-[6px] px-3 py-1.5 text-[12px] font-medium hover:brightness-105 disabled:opacity-60"
            style={{
              backgroundColor: 'var(--accent-brand-solid)',
              color: 'var(--bg-canvas)',
            }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${saving ? 'animate-spin' : ''}`} />
            {t('settings.saveAndSync')}
          </button>
        </div>
      </div>
    </div>
  );
};
