import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  BellOff,
  Database,
  Download,
  Eye,
  EyeOff,
  Globe,
  Lock,
  Maximize2,
  Palette,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Upload,
} from 'lucide-react';
import { ModalShell } from './ModalShell';
import type { DeskClient } from '../services/deskClient';
import {
  applyLocalStorageBackup,
  buildBackupFilename,
  buildWorkspaceBackupBundle,
  parseAndValidateWorkspaceBackup,
  type WorkspaceBackupPreview,
} from '../utils/workspaceBackup';
import { openDesktopJsonFile, saveDesktopFile } from '../utils/desktopFileBridge';
import {
  CHART_FONT_SIZE_OPTIONS,
  UI_SCALE_OPTIONS,
  resetDisplayPrefs,
  updateDisplayPrefs,
  useDisplayPrefs,
  type ModalScale,
} from '../utils/displayPrefs';
import { useI18n, type Locale } from '../i18n';
import type {
  AccountSyncResponse,
  BackupImportMode,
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
  client?: DeskClient | null;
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
  onBackupRestored?: () => Promise<void> | void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  onClose,
  client,
  status,
  chimeEnabled,
  onToggleChime,
  theme,
  onChangeTheme,
  syncingAccount,
  onSyncAccount,
  onSaveSettings,
  onBackupRestored,
}) => {
  const { locale, setLocale, t } = useI18n();
  const displayPrefs = useDisplayPrefs();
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
  const [section, setSection] = useState<
    'display' | 'market' | 'account' | 'prefs' | 'appearance' | 'network' | 'backup'
  >('display');
  const [saving, setSaving] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupPreview, setBackupPreview] = useState<WorkspaceBackupPreview | null>(null);
  const [backupFileName, setBackupFileName] = useState<string>('');
  const [backupImportMode, setBackupImportMode] = useState<BackupImportMode>('merge');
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

  const handleExportBackup = async () => {
    if (!client || backupBusy) return;
    setErrorMsg(null);
    setSuccessMsg(null);
    setBackupBusy(true);
    try {
      const sqliteExport = await client.exportBackup();
      const bundle = buildWorkspaceBackupBundle(sqliteExport);
      const jsonText = `${JSON.stringify(bundle, null, 2)}\n`;
      const defaultName = buildBackupFilename();
      const res = await saveDesktopFile({
        defaultName,
        content: jsonText,
        encoding: 'utf8',
        mimeType: 'application/json;charset=utf-8',
        title: locale === 'zh' ? '导出 Kairos 数据备份' : 'Export Kairos Workspace Backup',
        filters: [{ name: 'Kairos Backup JSON', extensions: ['json'] }],
      });
      if (res.saved) {
        const c = sqliteExport.counts;
        setSuccessMsg(
          locale === 'zh'
            ? `已导出备份（画线 ${c.chart_drawings} · 交易员 ${c.imported_traders} · 训练 ${c.trainer_sessions}/${c.trainer_attempts}）`
            : `Backup exported (${c.chart_drawings} drawings · ${c.imported_traders} traders · ${c.trainer_sessions}/${c.trainer_attempts} trainer records)`,
        );
      } else if (!res.canceled && res.error) {
        setErrorMsg(res.error);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : locale === 'zh'
            ? '导出备份失败'
            : 'Failed to export backup',
      );
    } finally {
      setBackupBusy(false);
    }
  };

  const handleChooseImportBackup = async () => {
    if (backupBusy) return;
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const opened = await openDesktopJsonFile({
        title: locale === 'zh' ? '选择 Kairos 备份文件' : 'Select Kairos Backup File',
        filters: [{ name: 'Kairos Backup JSON', extensions: ['json'] }],
      });
      if (opened.canceled) return;
      if (opened.error || typeof opened.content !== 'string') {
        setErrorMsg(
          opened.error || (locale === 'zh' ? '读取备份文件失败' : 'Failed to read backup file'),
        );
        return;
      }
      const preview = parseAndValidateWorkspaceBackup(opened.content);
      setBackupPreview(preview);
      setBackupFileName(opened.filePath || 'backup.kairos-backup.json');
    } catch (err) {
      setBackupPreview(null);
      setBackupFileName('');
      setErrorMsg(
        err instanceof Error
          ? err.message
          : locale === 'zh'
            ? '备份文件校验失败'
            : 'Invalid backup file',
      );
    }
  };

  const handleConfirmImportBackup = async () => {
    if (!client || !backupPreview || backupBusy) return;
    setErrorMsg(null);
    setSuccessMsg(null);
    setBackupBusy(true);
    try {
      const res = await client.importBackup({
        schema_version: backupPreview.bundle.schema_version,
        mode: backupImportMode,
        tables: backupPreview.bundle.sqlite,
      });
      applyLocalStorageBackup(backupPreview.bundle.local_storage, backupImportMode);
      await onBackupRestored?.();
      setBackupPreview(null);
      setBackupFileName('');
      setSuccessMsg(
        locale === 'zh'
          ? `已恢复备份（${backupImportMode === 'replace' ? '覆盖' : '合并'}：画线 ${res.counts.chart_drawings} · 交易员 ${res.counts.imported_traders} · 训练 ${res.counts.trainer_sessions}/${res.counts.trainer_attempts}）`
          : `Backup restored (${backupImportMode}: ${res.counts.chart_drawings} drawings · ${res.counts.imported_traders} traders · ${res.counts.trainer_sessions}/${res.counts.trainer_attempts} trainer records)`,
      );
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : locale === 'zh'
            ? '恢复备份失败'
            : 'Failed to restore backup',
      );
    } finally {
      setBackupBusy(false);
    }
  };

  const navItems: Array<{
    id: 'display' | 'market' | 'account' | 'prefs' | 'appearance' | 'network' | 'backup';
    label: string;
    pageTitle: string;
    icon: React.ReactNode;
  }> = [
    {
      id: 'display',
      label: locale === 'zh' ? '显示与缩放' : 'Display & Scale',
      pageTitle: locale === 'zh' ? '显示与缩放' : 'Display & Scale',
      icon: <Maximize2 className="h-3.5 w-3.5" />,
    },
    {
      id: 'market',
      label: locale === 'zh' ? '行情数据源' : 'Market Data',
      pageTitle: t('settings.section.marketSource'),
      icon: <Globe className="h-3.5 w-3.5" />,
    },
    {
      id: 'account',
      label: locale === 'zh' ? '账户对账' : 'Account API',
      pageTitle: t('settings.accountExchangeLabel'),
      icon: <Lock className="h-3.5 w-3.5" />,
    },
    {
      id: 'prefs',
      label: locale === 'zh' ? '偏好与声音' : 'Preferences',
      pageTitle: t('settings.section.preferences'),
      icon: <SlidersHorizontal className="h-3.5 w-3.5" />,
    },
    {
      id: 'appearance',
      label: t('settings.themeLabel'),
      pageTitle: t('settings.themeLabel'),
      icon: <Palette className="h-3.5 w-3.5" />,
    },
    {
      id: 'network',
      label: t('settings.section.network'),
      pageTitle: t('settings.section.network'),
      icon: <RefreshCw className="h-3.5 w-3.5" />,
    },
    {
      id: 'backup',
      label: locale === 'zh' ? '数据备份' : 'Data Backup',
      pageTitle: locale === 'zh' ? '数据备份与恢复' : 'Data Backup & Restore',
      icon: <Database className="h-3.5 w-3.5" />,
    },
  ];

  const activeNavLabel = navItems.find((n) => n.id === section)?.pageTitle ?? t('settings.title');

  return (
    <ModalShell
      onClose={onClose}
      title={activeNavLabel}
      ariaLabel={t('settings.title')}
      closeAriaLabel={t('settings.closeAria')}
      closeBtnRef={closeBtnRef}
      size="xl"
      heightClass="h-[540px]"
      maxHeightClass="max-h-[86dvh]"
      bodyClassName="px-6 py-5"
      sidebar={
        <div className="flex h-full flex-col">
          <div className="px-2.5 pt-1 pb-3">
            <div className="text-[13px] font-semibold tracking-[-0.015em]" style={{ color: 'var(--text-primary)' }}>
              {t('settings.title')}
            </div>
          </div>
          <nav className="space-y-0.5" aria-label={t('settings.title')}>
            {navItems.map((item) => {
              const active = item.id === section;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSection(item.id)}
                  className="flex w-full items-center gap-2.5 rounded-[7px] px-2.5 py-2 text-left text-[12.5px] transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    fontWeight: active ? 500 : 400,
                  }}
                >
                  <span style={{ color: active ? 'var(--accent-brand)' : 'var(--text-muted)' }}>
                    {item.icon}
                  </span>
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>
      }
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="kairos-btn rounded-[6px] px-3 py-1.5 text-[12px] font-medium hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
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
              borderColor: 'var(--border-hairline)',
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
            className="kairos-press flex items-center gap-1.5 rounded-[6px] px-3.5 py-1.5 text-[12px] font-medium hover:brightness-105 disabled:opacity-60"
            style={{
              backgroundColor: 'var(--accent-brand-solid)',
              color: 'var(--bg-canvas)',
            }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${saving ? 'animate-spin' : ''}`} />
            {t('settings.saveAndSync')}
          </button>
        </>
      }
    >
      {section === 'display' ? (
        <div>
          <div
            className="flex flex-wrap items-center justify-between gap-4 border-b pb-4"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div>
              <div className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {locale === 'zh' ? '界面整体缩放' : 'UI Scale'}
              </div>
              <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                {locale === 'zh'
                  ? '原生矢量缩放文字、图标与图表（快捷键 Ctrl + / - / 0）'
                  : 'Native vector scaling for text, icons and charts (Ctrl + / - / 0)'}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {UI_SCALE_OPTIONS.map((scale) => {
                const active = displayPrefs.uiScale === scale;
                return (
                  <button
                    key={scale}
                    type="button"
                    aria-pressed={active}
                    onClick={() => updateDisplayPrefs({ uiScale: scale })}
                    className="rounded-[6px] px-2.5 py-1 font-mono text-[11.5px] font-medium tabular-nums transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--bg-active)' : 'var(--bg-canvas)',
                      boxShadow: active ? 'inset 0 0 0 1px var(--accent-brand)' : 'none',
                      color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    }}
                  >
                    {Math.round(scale * 100)}%
                  </button>
                );
              })}
            </div>
          </div>

          <div
            className="flex flex-wrap items-center justify-between gap-4 border-b py-4"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div>
              <div className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {locale === 'zh' ? '弹窗默认宽度' : 'Modal Width'}
              </div>
              <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                {locale === 'zh' ? '统一放大或收紧设置、选币、异动与复盘弹窗' : 'Scale all modal widths uniformly'}
              </div>
            </div>
            <SegmentedControl<ModalScale>
              options={[
                { value: 'compact', label: locale === 'zh' ? '紧凑' : 'Compact' },
                { value: 'standard', label: locale === 'zh' ? '标准' : 'Standard' },
                { value: 'wide', label: locale === 'zh' ? '宽大' : 'Wide' },
              ]}
              value={displayPrefs.modalScale}
              onChange={(modalScale) => updateDisplayPrefs({ modalScale })}
              size="xs"
            />
          </div>

          <div
            className="flex flex-wrap items-center justify-between gap-4 border-b py-4"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div>
              <div className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {locale === 'zh' ? 'K 线坐标字号' : 'Chart Axis Font Size'}
              </div>
              <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                {locale === 'zh' ? '同步调整价格轴与时间轴字号' : 'Updates price and time axes across all charts'}
              </div>
            </div>
            <div className="flex items-center gap-1">
              {CHART_FONT_SIZE_OPTIONS.map((sz) => {
                const active = displayPrefs.chartFontSize === sz;
                return (
                  <button
                    key={sz}
                    type="button"
                    aria-pressed={active}
                    onClick={() => updateDisplayPrefs({ chartFontSize: sz })}
                    className="rounded-[6px] px-2.5 py-1 font-mono text-[11.5px] font-medium tabular-nums transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--bg-active)' : 'var(--bg-canvas)',
                      boxShadow: active ? 'inset 0 0 0 1px var(--accent-brand)' : 'none',
                      color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    }}
                  >
                    {sz}px
                  </button>
                );
              })}
            </div>
          </div>

          <div
            className="flex flex-wrap items-center justify-between gap-4 border-b py-4"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <span className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
              {locale === 'zh' ? '显示图表网格线' : 'Show Chart Grid'}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={displayPrefs.showChartGrid}
              onClick={() => updateDisplayPrefs({ showChartGrid: !displayPrefs.showChartGrid })}
              className="relative inline-flex h-[20px] w-[36px] shrink-0 items-center rounded-full transition-colors duration-200"
              style={{
                backgroundColor: displayPrefs.showChartGrid ? 'var(--accent-brand)' : 'var(--bg-elevated)',
              }}
            >
              <span
                className="inline-block h-[16px] w-[16px] rounded-full transition-transform duration-200"
                style={{
                  backgroundColor: 'var(--text-primary)',
                  transform: displayPrefs.showChartGrid ? 'translateX(18px)' : 'translateX(2px)',
                }}
              />
            </button>
          </div>

          <div
            className="flex flex-wrap items-center justify-between gap-4 border-b py-4"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <span className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
              {locale === 'zh' ? '精简界面动效' : 'Reduce Motion'}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={displayPrefs.reducedMotion}
              onClick={() => updateDisplayPrefs({ reducedMotion: !displayPrefs.reducedMotion })}
              className="relative inline-flex h-[20px] w-[36px] shrink-0 items-center rounded-full transition-colors duration-200"
              style={{
                backgroundColor: displayPrefs.reducedMotion ? 'var(--accent-brand)' : 'var(--bg-elevated)',
              }}
            >
              <span
                className="inline-block h-[16px] w-[16px] rounded-full transition-transform duration-200"
                style={{
                  backgroundColor: 'var(--text-primary)',
                  transform: displayPrefs.reducedMotion ? 'translateX(18px)' : 'translateX(2px)',
                }}
              />
            </button>
          </div>

          <div className="flex items-center justify-between pt-4">
            <span className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
              {locale === 'zh' ? '所有显示调整立即生效并自动保存' : 'Changes apply immediately and persist locally'}
            </span>
            <button
              type="button"
              onClick={() => resetDisplayPrefs()}
              className="flex items-center gap-1.5 rounded-[6px] border px-2.5 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
              style={{
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-secondary)',
              }}
            >
              <RotateCcw className="h-3 w-3" />
              <span>{locale === 'zh' ? '恢复默认' : 'Reset'}</span>
            </button>
          </div>
        </div>
      ) : null}

      {section === 'market' ? (
        <div className="flex flex-wrap items-start justify-between gap-4 py-1">
          <p className="min-w-0 max-w-[360px] text-[12.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {t('settings.marketSourceHint')}
          </p>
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
      ) : null}

      {section === 'account' ? (
        <div className="space-y-5">
          <div
            className="flex flex-wrap items-center justify-between gap-4 border-b pb-4"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div>
              <div className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {t('settings.accountExchangeLabel')}
              </div>
              <div className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                {t('settings.apiSectionTitle', { exchange: exchangeLabel })}
              </div>
            </div>
            <SegmentedControl<AccountExchange>
              options={exchangeOptions}
              value={accountExchange}
              onChange={handleAccountExchangeSwitch}
              ariaLabel={t('settings.accountExchangeLabel')}
              size="xs"
            />
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between text-[12px]">
              <span style={{ color: 'var(--text-secondary)' }}>
                {t('settings.apiSectionTitle', { exchange: exchangeLabel })}
              </span>
              <span
                className="tabular-nums font-medium"
                style={{ color: acctConfigured ? 'var(--pnl-pos)' : 'var(--text-muted)' }}
              >
                {acctConfigured
                  ? t('settings.apiConfigured', {
                      masked: acctMasked,
                      balance: acctBalance.toFixed(2),
                    })
                  : t('settings.apiNotConfigured')}
              </span>
            </div>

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
              className="tabular-nums w-full rounded-[7px] border px-3 py-2 text-[12.5px] outline-none transition-colors focus:border-[var(--accent-brand)]"
              style={{
                backgroundColor: 'var(--bg-canvas)',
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
                className="tabular-nums w-full rounded-[7px] border py-2 pr-9 pl-3 text-[12.5px] outline-none transition-colors focus:border-[var(--accent-brand)]"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              />
              <button
                type="button"
                onClick={() => setShowSecret((v) => !v)}
                className="kairos-press absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-muted)' }}
                aria-label={
                  showSecret
                    ? t('settings.hideSecretAria')
                    : t('settings.showSecretAria')
                }
              >
                {showSecret ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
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
                className="tabular-nums w-full rounded-[7px] border px-3 py-2 text-[12.5px] outline-none transition-colors focus:border-[var(--accent-brand)]"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              />
            ) : null}

            <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              {t(permHintKey)}
            </p>

            {acctSyncError && !errorMsg ? (
              <p className="text-[12px]" style={{ color: 'var(--pnl-neg)' }}>
                {t('settings.lastSyncError', { error: acctSyncError })}
              </p>
            ) : null}
          </div>

          <div
            className="flex flex-wrap items-center justify-between gap-3 border-t pt-4"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
              {t('settings.secretsPrefix')}
              <code>~/.config/kairos/secrets.env</code>
              {t('settings.secretsSuffix')}
            </p>
            <button
              type="button"
              disabled={syncingAccount || saving}
              onClick={() => void handleImmediateSync()}
              className="kairos-btn flex shrink-0 items-center gap-1.5 rounded-[6px] border px-3 py-1.5 text-[12px] font-medium disabled:opacity-60"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: acctSyncError ? 'var(--pnl-neg)' : 'var(--text-primary)',
              }}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncingAccount || saving ? 'animate-spin' : ''}`} />
              <span>{t('settings.syncNow')}</span>
            </button>
          </div>
        </div>
      ) : null}

      {section === 'prefs' ? (
        <div>
          <div
            className="flex flex-wrap items-center justify-between gap-4 border-b pb-4"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
              {t('settings.languageLabel')}
            </div>
            <SegmentedControl<Locale>
              options={localeOptions}
              value={locale}
              onChange={setLocale}
              ariaLabel={t('settings.languageLabel')}
              size="xs"
            />
          </div>

          <div
            className="flex flex-wrap items-center justify-between gap-4 border-b py-4"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
              {t('settings.timezoneLabel')}
            </div>
            <input
              type="text"
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              placeholder="Asia/Shanghai"
              className="w-[210px] rounded-[7px] border px-3 py-1.5 text-[12.5px] outline-none transition-colors focus:border-[var(--accent-brand)]"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-primary)',
              }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 py-4">
            <div className="flex items-center gap-2">
              {chimeEnabled ? (
                <Bell className="h-3.5 w-3.5" style={{ color: 'var(--accent-brand)' }} />
              ) : (
                <BellOff className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />
              )}
              <span className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {t('settings.chimeLabel')}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={chimeEnabled}
              onClick={onToggleChime}
              className="relative inline-flex h-[20px] w-[36px] shrink-0 items-center rounded-full transition-colors duration-200"
              style={{
                backgroundColor: chimeEnabled ? 'var(--accent-brand)' : 'var(--bg-elevated)',
              }}
            >
              <span
                className="inline-block h-[16px] w-[16px] rounded-full transition-transform duration-200"
                style={{
                  backgroundColor: 'var(--text-primary)',
                  transform: chimeEnabled ? 'translateX(18px)' : 'translateX(2px)',
                }}
              />
            </button>
          </div>
        </div>
      ) : null}

      {section === 'appearance' ? (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <span className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              {t('settings.themeHint')}
            </span>
            <span className="text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
              {t('settings.themeActive')}
            </span>
          </div>
          <div
            role="group"
            aria-label={t('settings.themeLabel')}
            className="grid grid-cols-2 gap-2"
          >
            {THEME_OPTIONS.map((option) => {
              const active = option.id === theme;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onChangeTheme(option.id)}
                  className="flex items-center gap-2.5 rounded-[8px] px-3 py-2.5 text-left text-[12.5px] transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--bg-active)' : 'var(--bg-canvas)',
                    boxShadow: active ? 'inset 0 0 0 1px var(--accent-brand)' : 'none',
                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    fontWeight: active ? 500 : 400,
                  }}
                >
                  <span
                    aria-hidden="true"
                    data-theme={option.id}
                    className="flex shrink-0 items-center gap-[3px]"
                  >
                    <span
                      className="h-2.5 w-2.5 rounded-full"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        boxShadow: 'inset 0 0 0 1px var(--border-strong)',
                      }}
                    />
                    <span
                      className="h-2.5 w-2.5 rounded-full"
                      style={{ backgroundColor: 'var(--accent-brand)' }}
                    />
                    <span
                      className="h-2.5 w-2.5 rounded-full"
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
        </div>
      ) : null}

      {section === 'network' ? (
        <div className="space-y-3">
          <div>
            <div className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
              {t('settings.proxyLabel')}
            </div>
            <p className="mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              {t('settings.proxyHint')}
            </p>
          </div>
          <input
            type="text"
            value={proxyUrl}
            onChange={(e) => {
              setErrorMsg(null);
              setSuccessMsg(null);
              setProxyUrl(e.target.value);
            }}
            placeholder={t('settings.proxyPlaceholder')}
            className="w-full rounded-[7px] border px-3 py-2 font-mono text-[12.5px] outline-none transition-colors focus:border-[var(--accent-brand)]"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          />
        </div>
      ) : null}

      {section === 'backup' ? (
        <div className="space-y-4">
          <div
            className="rounded-[8px] border p-3.5"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  {locale === 'zh' ? '导出工作区备份 (.kairos-backup.json)' : 'Export Workspace Backup (.kairos-backup.json)'}
                </div>
                <p className="mt-1 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  {locale === 'zh'
                    ? '合并本地 SQLite（画线、导入交易员、训练会话与记录）与浏览器存储（复盘笔记、模拟盘账本、关键事件、交易员叠加配置）为单个版本化 JSON 文件。'
                    : 'Bundles local SQLite user tables (drawings, imported traders, trainer sessions & attempts) with local notes, paper ledger, key events, and trader overlay preferences.'}
                </p>
              </div>
              <button
                type="button"
                disabled={!client || backupBusy}
                onClick={() => void handleExportBackup()}
                className="kairos-press flex shrink-0 items-center gap-1.5 rounded-[6px] border px-3 py-1.5 text-[12px] font-medium disabled:opacity-55"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              >
                <Download className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? '导出备份' : 'Export backup'}</span>
              </button>
            </div>
            <div
              className="mt-2.5 flex items-center gap-1.5 text-[11px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--pnl-pos)' }} />
              <span>
                {locale === 'zh'
                  ? '绝不包含交易所 API Key、Secret、Passphrase 或登录令牌。'
                  : 'Never includes exchange API keys, secrets, passphrases, or auth tokens.'}
              </span>
            </div>
          </div>

          <div
            className="rounded-[8px] border p-3.5"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  {locale === 'zh' ? '从备份文件恢复' : 'Import & Restore Backup'}
                </div>
                <p className="mt-1 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  {locale === 'zh'
                    ? '先校验 schema 版本与记录数量，再以单事务方式写入 SQLite 并即时刷新当前页面，无需重启。'
                    : 'Validates schema version and record counts first, then restores SQLite inside a single transaction and refreshes open views immediately.'}
                </p>
              </div>
              <button
                type="button"
                disabled={!client || backupBusy}
                onClick={() => void handleChooseImportBackup()}
                className="kairos-btn flex shrink-0 items-center gap-1.5 rounded-[6px] border px-3 py-1.5 text-[12px] font-medium disabled:opacity-55"
                style={{
                  backgroundColor: 'transparent',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              >
                <Upload className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? '导入备份' : 'Import backup'}</span>
              </button>
            </div>

            {backupPreview ? (
              <div
                className="mt-3 space-y-3 rounded-[7px] border p-3"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--accent-brand)',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                    {locale === 'zh' ? '备份校验通过 · 恢复预览' : 'Backup Validated · Restore Preview'}
                  </div>
                  <div className="font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                    v{backupPreview.bundle.schema_version} · {backupFileName}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11.5px] tabular-nums sm:grid-cols-4">
                  <div>
                    <span style={{ color: 'var(--text-muted)' }}>{locale === 'zh' ? '画线: ' : 'Drawings: '}</span>
                    <span className="font-mono font-medium" style={{ color: 'var(--text-primary)' }}>
                      {backupPreview.sqliteCounts.chart_drawings}
                    </span>
                  </div>
                  <div>
                    <span style={{ color: 'var(--text-muted)' }}>{locale === 'zh' ? '交易员: ' : 'Traders: '}</span>
                    <span className="font-mono font-medium" style={{ color: 'var(--text-primary)' }}>
                      {backupPreview.sqliteCounts.imported_traders}
                    </span>
                  </div>
                  <div>
                    <span style={{ color: 'var(--text-muted)' }}>{locale === 'zh' ? '训练会话: ' : 'Sessions: '}</span>
                    <span className="font-mono font-medium" style={{ color: 'var(--text-primary)' }}>
                      {backupPreview.sqliteCounts.trainer_sessions}
                    </span>
                  </div>
                  <div>
                    <span style={{ color: 'var(--text-muted)' }}>{locale === 'zh' ? '训练记录: ' : 'Attempts: '}</span>
                    <span className="font-mono font-medium" style={{ color: 'var(--text-primary)' }}>
                      {backupPreview.sqliteCounts.trainer_attempts}
                    </span>
                  </div>
                  <div>
                    <span style={{ color: 'var(--text-muted)' }}>{locale === 'zh' ? '复盘笔记: ' : 'Notes: '}</span>
                    <span className="font-mono font-medium" style={{ color: 'var(--text-primary)' }}>
                      {backupPreview.localStorageCounts['kairos.review.studyNotes.v1']}
                    </span>
                  </div>
                  <div>
                    <span style={{ color: 'var(--text-muted)' }}>{locale === 'zh' ? '模拟盘: ' : 'Paper: '}</span>
                    <span className="font-mono font-medium" style={{ color: 'var(--text-primary)' }}>
                      {backupPreview.localStorageCounts['kairos.train.paperAccount.v1']}
                    </span>
                  </div>
                  <div>
                    <span style={{ color: 'var(--text-muted)' }}>{locale === 'zh' ? '关键事件: ' : 'Events: '}</span>
                    <span className="font-mono font-medium" style={{ color: 'var(--text-primary)' }}>
                      {backupPreview.localStorageCounts['kairos.train.keyEvents.v1']}
                    </span>
                  </div>
                  <div>
                    <span style={{ color: 'var(--text-muted)' }}>{locale === 'zh' ? '叠加交易员: ' : 'Overlay: '}</span>
                    <span className="font-mono font-medium" style={{ color: 'var(--text-primary)' }}>
                      {backupPreview.localStorageCounts['kairos.desk.traderOverlay.v2']}
                    </span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="flex items-center gap-3 text-[11.5px]">
                    <label className="flex cursor-pointer items-center gap-1.5" style={{ color: 'var(--text-primary)' }}>
                      <input
                        type="radio"
                        name="kairos-backup-mode"
                        checked={backupImportMode === 'merge'}
                        onChange={() => setBackupImportMode('merge')}
                      />
                      <span>{locale === 'zh' ? '合并（保留现有）' : 'Merge (keep existing)'}</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-1.5" style={{ color: 'var(--text-primary)' }}>
                      <input
                        type="radio"
                        name="kairos-backup-mode"
                        checked={backupImportMode === 'replace'}
                        onChange={() => setBackupImportMode('replace')}
                      />
                      <span>{locale === 'zh' ? '覆盖（清空后恢复）' : 'Replace (wipe & restore)'}</span>
                    </label>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={backupBusy}
                      onClick={() => {
                        setBackupPreview(null);
                        setBackupFileName('');
                      }}
                      className="kairos-btn rounded-[5px] px-2.5 py-1 text-[11.5px]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {t('settings.cancel')}
                    </button>
                    <button
                      type="button"
                      disabled={backupBusy}
                      onClick={() => void handleConfirmImportBackup()}
                      className="kairos-press rounded-[5px] px-3 py-1 text-[11.5px] font-medium disabled:opacity-55"
                      style={{
                        backgroundColor: 'var(--accent-brand-solid)',
                        color: 'var(--bg-canvas)',
                      }}
                    >
                      {backupBusy
                        ? locale === 'zh'
                          ? '恢复中...'
                          : 'Restoring...'
                        : locale === 'zh'
                          ? '确认恢复'
                          : 'Confirm restore'}
                    </button>
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {successMsg ? (
        <div
          className="kairos-animate-view tabular-nums mt-4 rounded-[7px] px-3 py-2 text-[12px]"
          style={{
            backgroundColor: 'var(--candle-bull-soft)',
            color: 'var(--pnl-pos)',
          }}
        >
          {successMsg}
        </div>
      ) : null}

      {errorMsg ? (
        <div
          className="kairos-animate-view mt-4 rounded-[7px] px-3 py-2 text-[12px]"
          style={{
            backgroundColor: 'var(--candle-bear-soft)',
            color: 'var(--pnl-neg)',
          }}
        >
          {errorMsg}
        </div>
      ) : null}
    </ModalShell>
  );
};
