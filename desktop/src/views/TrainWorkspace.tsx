import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Award,
  BarChart2,
  CheckCircle2,
  Crosshair,
  Database,
  Eye,
  Flag,
  Layers,
  Lock,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  SkipForward,
  Sparkles,
  Unlock,
} from 'lucide-react';
import type { TickMarkType, Time } from 'lightweight-charts';
import KairosChart, { type ChartPriceLineSpec } from '../chart/KairosChart';
import { syncChartGroup, type SyncChartHandle } from '../chart/syncCharts';
import { useI18n } from '../i18n';
import type {
  Bar,
  CycleDirection,
  Timeframe,
  TrainBlockSummary,
  TrainDecision,
  TrainDrillMode,
  TrainDrillPayload,
  TrainPackManifest,
  TrainQuadrant,
  TrainRevealResult,
  TrainRiskPreview,
  TrainScenarioBucket,
  TrainSessionSummary,
  TrainWorkspaceProps,
  WavePhase,
} from '../types/kairos';

const REASON_CODES: ReadonlyArray<{ code: string; zh: string; en: string }> = [
  { code: 'structure_good', zh: '结构清晰', en: 'Structure Good' },
  { code: 'structure_bad', zh: '结构杂乱/震荡', en: 'Structure Bad' },
  { code: 'too_extended', zh: '已拉伸防追高', en: 'Too Extended' },
  { code: 'not_real_leader', zh: '非真龙头/弱势', en: 'Not Leader' },
  { code: 'insufficient_room', zh: '盈亏空间不足', en: 'Low Room' },
  { code: 'counter_trend', zh: '逆势 C 级轻仓', en: 'Counter Trend' },
];

const BUCKET_OPTIONS: ReadonlyArray<{ value: TrainScenarioBucket | ''; labelKey: string }> = [
  { value: '', labelKey: 'train.bucket.all' },
  { value: 'chop_pass', labelKey: 'train.bucket.chop_pass' },
  { value: 'trend_continuation', labelKey: 'train.bucket.trend_continuation' },
  { value: 'leader_pullback', labelKey: 'train.bucket.leader_pullback' },
  { value: 'fakeout_trap', labelKey: 'train.bucket.fakeout_trap' },
  { value: 'liquidation_wick', labelKey: 'train.bucket.liquidation_wick' },
  { value: 'own_trade_probe', labelKey: 'train.bucket.own_trade_probe' },
];

const VIRTUAL_MONDAY_EPOCH = 946857600; // 2000-01-03 00:00:00 UTC

function parseStrictFloat(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed || !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) return Number.NaN;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : Number.NaN;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function formatBlindTime(time: Time, _tickType?: TickMarkType): string {
  const sec = typeof time === 'number' ? time : 0;
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const relDays = Math.floor((sec - VIRTUAL_MONDAY_EPOCH) / 86400);
  const dayNum = relDays >= 0 ? relDays + 1 : 0;
  const mod = ((sec % 86400) + 86400) % 86400;
  const hh = String(Math.floor(mod / 3600)).padStart(2, '0');
  const mm = String(Math.floor((mod % 3600) / 60)).padStart(2, '0');
  return `D${dayNum} ${hh}:${mm}`;
}

function MiniSparkline({
  values,
  color,
  baseline,
  height = 28,
}: {
  values?: number[];
  color: string;
  baseline?: number;
  height?: number;
}) {
  if (!values || values.length < 2) {
    return (
      <div
        className="flex items-center justify-center text-[10px]"
        style={{ height, color: 'var(--text-muted)' }}
      >
        —
      </div>
    );
  }
  const width = 132;
  const minVal = Math.min(...values, baseline ?? values[0]);
  const maxVal = Math.max(...values, baseline ?? values[0]);
  const span = maxVal - minVal || 1;
  const pts = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * width;
      const y = height - 3 - ((v - minVal) / span) * (height - 6);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const baseY =
    baseline !== undefined
      ? height - 3 - ((baseline - minVal) / span) * (height - 6)
      : null;

  return (
    <svg width={width} height={height} className="overflow-visible">
      {baseY !== null ? (
        <line
          x1={0}
          y1={baseY}
          x2={width}
          y2={baseY}
          stroke="var(--border-hairline)"
          strokeDasharray="2 2"
          strokeWidth={1}
        />
      ) : null}
      <polyline
        fill="none"
        stroke={color}
        strokeWidth={1.6}
        strokeLinejoin="round"
        strokeLinecap="round"
        points={pts}
      />
    </svg>
  );
}

export const TrainWorkspace: React.FC<TrainWorkspaceProps> = ({ client, bootstrap }) => {
  const { t, locale } = useI18n();
  const isZh = locale === 'zh';

  // Packs & Lobby state
  const [packs, setPacks] = useState<TrainPackManifest[]>([]);
  const [loadingPacks, setLoadingPacks] = useState(true);
  const [bootstrapping, setBootstrapping] = useState(false);
  const [selectedPackId, setSelectedPackId] = useState<string>('');
  const [mode, setMode] = useState<TrainDrillMode>('kairos');
  const [focusBucket, setFocusBucket] = useState<TrainScenarioBucket | ''>('');
  const [batchSize, setBatchSize] = useState<number>(10);
  const [bankrollUsd, setBankrollUsd] = useState<number>(
    bootstrap.status.risk_config?.trading_bankroll_usd || 100,
  );
  const [defaultRiskUsd, setDefaultRiskUsd] = useState<number>(
    bootstrap.status.risk_config?.max_loss_usd || 3,
  );

  // Active session & drill state
  const [session, setSession] = useState<TrainSessionSummary | null>(null);
  const [drill, setDrill] = useState<TrainDrillPayload | null>(null);
  const [reveal, setReveal] = useState<TrainRevealResult | null>(null);
  const [blockSummary, setBlockSummary] = useState<TrainBlockSummary | null>(null);
  const [showBlockModal, setShowBlockModal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Solo TF zoom (null = multi-pane grid)
  const [focusedTf, setFocusedTf] = useState<Timeframe | null>(null);

  // Stage 1 Context inputs
  const [ctxDir, setCtxDir] = useState<CycleDirection>('neutral');
  const [ctxPhase, setCtxPhase] = useState<WavePhase>('winter');
  const [ctxTradeable, setCtxTradeable] = useState<boolean>(false);

  // Stage 2 Setup inputs
  const [setupRole, setSetupRole] = useState<'leader' | 'neutral' | 'laggard'>('neutral');
  const [setupHold, setSetupHold] = useState<'strong_hold' | 'average' | 'weak_fade'>('average');

  // Stage 3 Trigger & R-Sizing inputs
  const [decision, setDecision] = useState<TrainDecision>('pass');
  const [stopPriceInput, setStopPriceInput] = useState<string>('');
  const [targetPriceInput, setTargetPriceInput] = useState<string>('');
  const [riskUsdInput, setRiskUsdInput] = useState<number>(defaultRiskUsd);
  const [reasonCodes, setReasonCodes] = useState<string[]>([]);
  const [stopBasis, setStopBasis] = useState<string>('5m_structure_hl_lh');
  const [confidence, setConfidence] = useState<number>(3);
  const [riskPreviewState, setRiskPreviewState] = useState<{
    key: string;
    preview: TrainRiskPreview;
  } | null>(null);
  const currentRiskKey = drill
    ? `${drill.attempt_id}|${decision}|${stopPriceInput}|${targetPriceInput}|${riskUsdInput}`
    : '';
  const riskPreview: TrainRiskPreview | null =
    riskPreviewState && riskPreviewState.key === currentRiskKey
      ? riskPreviewState.preview
      : drill && (drill.stage === 'committed' || drill.stage === 'revealed')
        ? (drill.risk_preview ?? null)
        : null;

  const stageStartedAtRef = useRef<number>(Date.now());
  const riskPreviewReqIdRef = useRef<number>(0);
  const syncHandlesRef = useRef<Map<string, SyncChartHandle>>(new Map());
  const syncCallbacksRef = useRef<Map<string, (handle: SyncChartHandle | null) => void>>(
    new Map(),
  );
  const syncDisposeRef = useRef<(() => void) | null>(null);

  const resyncCharts = useCallback(() => {
    if (syncDisposeRef.current) {
      syncDisposeRef.current();
      syncDisposeRef.current = null;
    }
    const handles = Array.from(syncHandlesRef.current.values());
    if (handles.length >= 2) {
      syncDisposeRef.current = syncChartGroup(handles, { syncRange: false });
    }
  }, []);

  useEffect(() => {
    return () => {
      if (syncDisposeRef.current) {
        syncDisposeRef.current();
        syncDisposeRef.current = null;
      }
      syncHandlesRef.current.clear();
      syncCallbacksRef.current.clear();
    };
  }, []);

  const refreshPacks = useCallback(async () => {
    setLoadingPacks(true);
    setErrorMsg(null);
    try {
      const list = await client.listTrainPacks();
      setPacks(list);
      if (list.length > 0) {
        setSelectedPackId((prev) => prev || list[0].pack_id);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingPacks(false);
    }
  }, [client]);

  useEffect(() => {
    void refreshPacks();
  }, [refreshPacks]);

  const resetDrillInputs = useCallback(
    (nextDrill: TrainDrillPayload) => {
      setReveal(null);
      setFocusedTf(null);
      setCtxDir('neutral');
      setCtxPhase('winter');
      setCtxTradeable(false);
      setSetupRole('neutral');
      setSetupHold('average');
      setDecision('pass');
      setStopPriceInput('');
      setTargetPriceInput('');
      setRiskUsdInput(session?.default_risk_usd || defaultRiskUsd);
      setReasonCodes([]);
      setStopBasis('5m_structure_hl_lh');
      setConfidence(3);
      setRiskPreviewState(
        nextDrill.risk_preview
          ? {
              key: `${nextDrill.attempt_id}|pass|||${session?.default_risk_usd || defaultRiskUsd}`,
              preview: nextDrill.risk_preview,
            }
          : null,
      );
      stageStartedAtRef.current = Date.now();
    },
    [defaultRiskUsd, session?.default_risk_usd],
  );

  const handleBootstrapLocal = useCallback(
    async (packId?: string) => {
      setBootstrapping(true);
      setErrorMsg(null);
      try {
        const manifest = await client.bootstrapTrainPack(packId ? { pack_id: packId } : undefined);
        await refreshPacks();
        setSelectedPackId(manifest.pack_id);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setBootstrapping(false);
      }
    },
    [client, refreshPacks],
  );

  const handleStartSession = useCallback(async () => {
    if (!selectedPackId) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const sess = await client.createTrainSession({
        pack_id: selectedPackId,
        mode,
        focus_bucket: focusBucket,
        batch_size: batchSize,
        bankroll_usd: bankrollUsd,
        default_risk_usd: defaultRiskUsd,
      });
      setSession(sess);
      setBlockSummary(null);
      setShowBlockModal(false);
      const first = await client.nextTrainDrill(sess.id);
      setDrill(first);
      resetDrillInputs(first);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [
    bankrollUsd,
    batchSize,
    client,
    defaultRiskUsd,
    focusBucket,
    mode,
    resetDrillInputs,
    selectedPackId,
  ]);

  const handleNextDrill = useCallback(async () => {
    if (!session) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const next = await client.nextTrainDrill(session.id);
      setDrill(next);
      resetDrillInputs(next);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [client, resetDrillInputs, session]);

  const handleSubmitStage1 = useCallback(async () => {
    if (!drill || drill.stage !== 'context') return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const elapsed = Math.max(100, Date.now() - stageStartedAtRef.current);
      const updated = await client.submitTrainStage1(drill.attempt_id, {
        direction: ctxDir,
        phase: ctxPhase,
        tradeable: ctxTradeable,
        elapsed_ms: elapsed,
      });
      setDrill(updated);
      setFocusedTf(null);
      stageStartedAtRef.current = Date.now();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [client, ctxDir, ctxPhase, ctxTradeable, drill]);

  const handleSubmitStage2 = useCallback(async () => {
    if (!drill || drill.stage !== 'setup') return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const elapsed = Math.max(100, Date.now() - stageStartedAtRef.current);
      const updated = await client.submitTrainStage2(drill.attempt_id, {
        relative_role: setupRole,
        hold_quality: setupHold,
        elapsed_ms: elapsed,
      });
      setDrill(updated);
      setFocusedTf(null);
      stageStartedAtRef.current = Date.now();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [client, drill, setupHold, setupRole]);

  // Live debounced Risk Preview whenever stop/target/$R/direction changes.
  useEffect(() => {
    const reqId = ++riskPreviewReqIdRef.current;
    if (!drill || drill.stage !== 'trigger' || decision === 'pass') {
      setRiskPreviewState(null);
      return;
    }
    const stopNum = parseStrictFloat(stopPriceInput);
    const targetNum = parseStrictFloat(targetPriceInput);
    if (!Number.isFinite(stopNum) || stopNum <= 0) {
      setRiskPreviewState(null);
      return;
    }
    const reqKey = currentRiskKey;
    const timer = window.setTimeout(() => {
      void client
        .previewTrainRisk({
          attempt_id: drill.attempt_id,
          decision,
          stop_price_blind: stopNum,
          target_price_blind: Number.isFinite(targetNum) && targetNum > 0 ? targetNum : 0,
          risk_usd: riskUsdInput,
        })
        .then((res) => {
          if (riskPreviewReqIdRef.current === reqId) {
            setRiskPreviewState({ key: reqKey, preview: res });
          }
        })
        .catch(() => {
          if (riskPreviewReqIdRef.current === reqId) {
            setRiskPreviewState(null);
          }
        });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [client, currentRiskKey, decision, drill, riskUsdInput, stopPriceInput, targetPriceInput]);

  const { stopValidationErr, targetValidationErr } = useMemo(() => {
    if (!drill || decision === 'pass') {
      return { stopValidationErr: null as string | null, targetValidationErr: null as string | null };
    }
    const stopTrim = stopPriceInput.trim();
    const targetTrim = targetPriceInput.trim();
    const stopVal = parseStrictFloat(stopTrim);
    const targetVal = parseStrictFloat(targetTrim);

    let stopErr: string | null = null;
    if (stopTrim !== '') {
      if (!Number.isFinite(stopVal) || stopVal <= 0) {
        stopErr = t('train.err.stopInvalid');
      } else if (decision === 'long' && stopVal >= drill.current_price) {
        stopErr = t('train.err.stopLongSide');
      } else if (decision === 'short' && stopVal <= drill.current_price) {
        stopErr = t('train.err.stopShortSide');
      }
    }

    let targetErr: string | null = null;
    if (targetTrim !== '') {
      if (!Number.isFinite(targetVal) || targetVal <= 0) {
        targetErr = t('train.err.targetInvalid');
      } else if (decision === 'long' && targetVal <= drill.current_price) {
        targetErr = t('train.err.targetLongSide');
      } else if (decision === 'short' && targetVal >= drill.current_price) {
        targetErr = t('train.err.targetShortSide');
      }
    }

    return { stopValidationErr: stopErr, targetValidationErr: targetErr };
  }, [decision, drill, stopPriceInput, t, targetPriceInput]);

  const handleCommit = useCallback(async () => {
    if (!drill) return;
    if (drill.stage !== 'trigger' && !(drill.stage === 'setup' && decision === 'pass')) return;
    if (decision !== 'pass' && (stopPriceInput.trim() === '' || stopValidationErr || targetValidationErr)) {
      setErrorMsg(stopValidationErr ?? targetValidationErr ?? t('train.stopPriceHint'));
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const stopNum = parseStrictFloat(stopPriceInput);
      const targetNum = parseStrictFloat(targetPriceInput);
      const elapsed = Math.max(100, Date.now() - stageStartedAtRef.current);
      const committed = await client.commitTrainDrill({
        attempt_id: drill.attempt_id,
        decision,
        stop_price_blind: decision === 'pass' ? 0 : Number.isFinite(stopNum) ? stopNum : 0,
        target_price_blind: decision === 'pass' ? 0 : Number.isFinite(targetNum) ? targetNum : 0,
        risk_usd: decision === 'pass' ? 0 : riskUsdInput,
        reason_codes: reasonCodes,
        stop_basis: decision === 'pass' ? '' : stopBasis,
        confidence,
        elapsed_ms: elapsed,
      });
      setDrill(committed);

      const res = await client.revealTrainDrill(drill.attempt_id);
      setReveal(res);
      setDrill({
        ...committed,
        stage: 'revealed',
        block_progress: res.block_progress,
        process_pre_reveal: res.process_score,
      });
      if (session && res.block_ready) {
        const bs = await client.getTrainBlockSummary(session.id);
        setBlockSummary(bs);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [
    client,
    confidence,
    decision,
    drill,
    reasonCodes,
    riskUsdInput,
    session,
    stopBasis,
    stopPriceInput,
    stopValidationErr,
    t,
    targetPriceInput,
    targetValidationErr,
  ]);

  const handleReveal = useCallback(async () => {
    if (!drill || drill.stage !== 'committed') return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await client.revealTrainDrill(drill.attempt_id);
      setReveal(res);
      setDrill((prev) =>
        prev
          ? {
              ...prev,
              stage: 'revealed',
              block_progress: res.block_progress,
              process_pre_reveal: res.process_score,
            }
          : prev,
      );
      if (session && res.block_ready) {
        const bs = await client.getTrainBlockSummary(session.id);
        setBlockSummary(bs);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [client, drill, session]);

  const handleOpenBlockSummary = useCallback(async () => {
    if (!session) return;
    setBusy(true);
    try {
      const bs = await client.getTrainBlockSummary(session.id);
      setBlockSummary(bs);
      setShowBlockModal(true);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [client, session]);

  const handleToggleContaminated = useCallback(async () => {
    if (!drill) return;
    const nextVal = !drill.contaminated;
    try {
      await client.flagTrainContaminated(drill.attempt_id, nextVal);
      setDrill((prev) => (prev ? { ...prev, contaminated: nextVal } : prev));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [client, drill]);

  const toggleReasonCode = useCallback((code: string) => {
    setReasonCodes((prev) =>
      prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code],
    );
  }, []);

  const handleChartPricePick = useCallback(
    (px: number) => {
      if (!drill || drill.stage !== 'trigger') return;
      const decimals = drill.price_decimals || 2;
      const formatted = px.toFixed(decimals);
      // Auto-select direction if user clicked below/above current price while still on Pass.
      if (decision === 'pass') {
        if (px < drill.current_price) {
          setDecision('long');
        } else if (px > drill.current_price) {
          setDecision('short');
        }
      }
      setStopPriceInput(formatted);
      const dist = Math.abs(drill.current_price - px);
      if (dist > 0) {
        const autoTarget =
          px < drill.current_price
            ? drill.current_price + dist * 2.0
            : drill.current_price - dist * 2.0;
        setTargetPriceInput(autoTarget.toFixed(decimals));
      }
    },
    [decision, drill],
  );

  // Keyboard-first workflow: Q/W/E, 1-5, P/L/S, Enter, Space
  useEffect(() => {
    if (!drill || showBlockModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;
      const key = e.key.toLowerCase();

      // 1..5 focus unlocked TF; 0 resets to multi-pane
      if (key === '0') {
        setFocusedTf(null);
        return;
      }
      const tfMap: Record<string, Timeframe> = {
        '1': '1d',
        '2': '4h',
        '3': '1h',
        '4': '15m',
        '5': '5m',
      };
      if (tfMap[key] && drill.stage !== 'trigger') {
        const tf = tfMap[key];
        if (drill.unlocked_tfs.includes(tf)) {
          setFocusedTf((prev) => (prev === tf ? null : tf));
        }
        return;
      }

      if (drill.stage === 'context') {
        if (key === 'q') {
          setCtxDir('up');
          setCtxPhase('summer');
          setCtxTradeable(true);
        } else if (key === 'w') {
          setCtxDir('neutral');
          setCtxPhase('winter');
          setCtxTradeable(false);
        } else if (key === 'e') {
          setCtxDir('down');
          setCtxPhase('summer');
          setCtxTradeable(true);
        } else if (key === 'enter' && !busy) {
          e.preventDefault();
          void handleSubmitStage1();
        }
        return;
      }

      if (drill.stage === 'setup') {
        if (key === 'q') setSetupRole('leader');
        else if (key === 'w') setSetupRole('neutral');
        else if (key === 'e') setSetupRole('laggard');
        else if (key === 'enter' && !busy) {
          e.preventDefault();
          void handleSubmitStage2();
        }
        return;
      }

      if (drill.stage === 'trigger') {
        if (key === 'p') {
          setDecision('pass');
        } else if (key === 'l') {
          setDecision('long');
          if (!stopPriceInput && drill.current_price > 0) {
            const dec = drill.price_decimals || 2;
            setStopPriceInput((drill.current_price * 0.985).toFixed(dec));
            setTargetPriceInput((drill.current_price * 1.03).toFixed(dec));
          }
        } else if (key === 's') {
          setDecision('short');
          if (!stopPriceInput && drill.current_price > 0) {
            const dec = drill.price_decimals || 2;
            setStopPriceInput((drill.current_price * 1.015).toFixed(dec));
            setTargetPriceInput((drill.current_price * 0.97).toFixed(dec));
          }
        } else if (key >= '1' && key <= '6') {
          const idx = Number(key) - 1;
          if (REASON_CODES[idx]) {
            toggleReasonCode(REASON_CODES[idx].code);
          }
        } else if (key === 'enter' && !busy) {
          e.preventDefault();
          void handleCommit();
        }
        return;
      }

      if (drill.stage === 'committed') {
        if ((key === ' ' || key === 'enter') && !busy) {
          e.preventDefault();
          void handleReveal();
        }
        return;
      }

      if (drill.stage === 'revealed') {
        if ((key === ' ' || key === 'enter') && !busy) {
          e.preventDefault();
          if (reveal?.block_ready) {
            void handleOpenBlockSummary();
          } else {
            void handleNextDrill();
          }
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    busy,
    drill,
    handleCommit,
    handleNextDrill,
    handleOpenBlockSummary,
    handleReveal,
    handleSubmitStage1,
    handleSubmitStage2,
    reveal?.block_ready,
    showBlockModal,
    stopPriceInput,
    toggleReasonCode,
  ]);

  const blindPriceFormatter = useCallback(
    (px: number) => {
      const dec = drill?.price_decimals ?? 2;
      return Number.isFinite(px) ? px.toFixed(dec) : '0';
    },
    [drill?.price_decimals],
  );

  // Build visible panes according to strict stage unlocking (never mounts locked TFs!).
  const visiblePanes = useMemo<Timeframe[]>(() => {
    if (!drill) return [];
    if (focusedTf && drill.unlocked_tfs.includes(focusedTf)) {
      return [focusedTf];
    }
    if (drill.stage === 'context') {
      return drill.unlocked_tfs.filter((tf) => tf === '1d' || tf === '4h');
    }
    if (drill.stage === 'setup') {
      return drill.unlocked_tfs.filter((tf) => tf === '4h' || tf === '1h' || tf === '15m');
    }
    return (['4h', '1h', '15m', '5m'] as Timeframe[]).filter((tf) =>
      drill.unlocked_tfs.includes(tf),
    );
  }, [drill, focusedTf]);

  // Append revealed future bars ONLY to 5m chart after reveal.
  const barsForTf = useCallback(
    (tf: Timeframe): Bar[] => {
      if (!drill) return [];
      const base = drill.bars_by_tf[tf] ?? [];
      if (tf === '5m' && reveal && reveal.future_bars_5m.length > 0) {
        return [...base, ...reveal.future_bars_5m];
      }
      return base;
    },
    [drill, reveal],
  );

  const priceLinesFor5m = useMemo<ChartPriceLineSpec[]>(() => {
    if (!drill || decision === 'pass') return [];
    const lines: ChartPriceLineSpec[] = [
      {
        id: 'train-entry',
        price: drill.current_price,
        title: isZh ? '入场基准' : 'Entry',
        color: 'var(--accent-info)',
        dashed: true,
      },
    ];
    const stopPx = parseStrictFloat(stopPriceInput);
    if (Number.isFinite(stopPx) && stopPx > 0) {
      lines.push({
        id: 'train-stop',
        price: stopPx,
        title: isZh ? '结构失效位 (Stop)' : 'Invalidation',
        color: 'var(--candle-bear)',
        dashed: false,
        draggable: drill.stage === 'trigger',
      });
    }
    const tgtPx = parseStrictFloat(targetPriceInput);
    if (Number.isFinite(tgtPx) && tgtPx > 0) {
      lines.push({
        id: 'train-target',
        price: tgtPx,
        title: isZh ? '第一目标' : 'Target',
        color: 'var(--candle-bull)',
        dashed: true,
        draggable: drill.stage === 'trigger',
      });
    }
    return lines;
  }, [decision, drill, isZh, stopPriceInput, targetPriceInput]);

  const handleDragLine = useCallback(
    (id: string, price: number) => {
      const dec = drill?.price_decimals ?? 2;
      if (id === 'train-stop') setStopPriceInput(price.toFixed(dec));
      if (id === 'train-target') setTargetPriceInput(price.toFixed(dec));
    },
    [drill?.price_decimals],
  );

  const registerSync = useCallback(
    (id: string) => {
      let cb = syncCallbacksRef.current.get(id);
      if (!cb) {
        cb = (handle: SyncChartHandle | null) => {
          if (handle) syncHandlesRef.current.set(id, handle);
          else syncHandlesRef.current.delete(id);
          resyncCharts();
        };
        syncCallbacksRef.current.set(id, cb);
      }
      return cb;
    },
    [resyncCharts],
  );

  // ---------------------------------------------------------------------------
  // Lobby View (Pack Selection & Session Setup)
  // ---------------------------------------------------------------------------
  if (!session || !drill) {
    return (
      <div
        className="flex h-full w-full flex-col overflow-y-auto p-5"
        style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
      >
        <div className="mx-auto w-full max-w-4xl space-y-5">
          {/* Sandbox Banner */}
          <div
            className="flex items-center justify-between rounded-lg border px-4 py-2.5"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--accent-brand)',
            }}
          >
            <div className="flex items-center gap-2.5">
              <Crosshair className="h-4 w-4" style={{ color: 'var(--accent-brand)' }} />
              <div>
                <div className="text-sm font-semibold">{t('train.title')}</div>
                <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  {t('train.subtitle')}
                </div>
              </div>
            </div>
            <span
              className="rounded px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide"
              style={{
                backgroundColor: 'var(--state-warn-soft)',
                color: 'var(--state-warn)',
              }}
            >
              {t('train.sandboxBadge')}
            </span>
          </div>

          {errorMsg ? (
            <div
              className="flex items-center gap-2 rounded-lg border px-3 py-2 text-xs"
              style={{
                backgroundColor: 'var(--candle-bear-soft)',
                borderColor: 'var(--candle-bear)',
                color: 'var(--pnl-neg)',
              }}
            >
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          ) : null}

          {/* Pack Selector Card */}
          <div
            className="rounded-xl border p-4 space-y-3"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold">
                <Database className="h-3.5 w-3.5" style={{ color: 'var(--accent-info)' }} />
                <span>{t('train.packLabel')}</span>
              </div>
              <div className="flex items-center gap-2">
                {(() => {
                  const hasLocalV1 = packs.some((p) => p.pack_id === 'local-cache-v1');
                  return (
                    <button
                      type="button"
                      onClick={() => void handleBootstrapLocal(hasLocalV1 ? 'local-cache-v1' : undefined)}
                      disabled={bootstrapping}
                      className="kairos-press flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        borderColor: 'var(--border-hairline)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <Sparkles className="h-3 w-3" style={{ color: 'var(--accent-brand)' }} />
                      <span>
                        {bootstrapping
                          ? t('train.bootstrapping')
                          : hasLocalV1
                            ? t('train.refreshLocalPack')
                            : t('train.bootstrapLocal')}
                      </span>
                    </button>
                  );
                })()}
                <button
                  type="button"
                  onClick={() => void refreshPacks()}
                  disabled={loadingPacks}
                  className="kairos-press rounded-md border p-1"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingPacks ? 'animate-spin' : ''}`} />
                </button>
              </div>
            </div>

            {packs.length === 0 ? (
              <div
                className="rounded-lg border border-dashed p-4 text-center text-xs space-y-2"
                style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}
              >
                <div className="font-medium" style={{ color: 'var(--text-primary)' }}>
                  {t('train.noPacks')}
                </div>
                <p className="text-[11px]">{t('train.noPacksHint')}</p>
                <pre
                  className="mx-auto mt-2 inline-block rounded px-3 py-1.5 font-mono text-[11px]"
                  style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--accent-info)' }}
                >
                  go run ./cmd/kairos-train seed --from 2024-01 --to 2024-06
                </pre>
              </div>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {packs.map((p) => {
                  const active = p.pack_id === selectedPackId;
                  return (
                    <button
                      key={p.pack_id}
                      type="button"
                      onClick={() => setSelectedPackId(p.pack_id)}
                      className="kairos-press rounded-lg border p-3 text-left transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--bg-elevated)' : 'var(--bg-canvas)',
                        borderColor: active ? 'var(--accent-brand)' : 'var(--border-hairline)',
                      }}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-mono text-xs font-semibold">{p.pack_id}</span>
                        <span
                          className="rounded px-1.5 py-0.5 font-mono text-[10px]"
                          style={{
                            backgroundColor: 'var(--bg-surface)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          {p.source}
                        </span>
                      </div>
                      <div
                        className="mt-1 flex items-center gap-3 text-[11px] tabular-nums"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <span>{p.scenario_count} scenarios</span>
                        <span>{p.symbols.length} symbols</span>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1">
                        {Object.entries(p.bucket_counts ?? {}).map(([b, cnt]) => (
                          <span
                            key={b}
                            className="rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              color: 'var(--text-muted)',
                            }}
                          >
                            {b}:{cnt}
                          </span>
                        ))}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Session Configuration */}
          <div
            className="grid gap-4 rounded-xl border p-4 sm:grid-cols-2"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                {isZh ? '训练轨道' : 'Training Track'}
              </div>
              <div className="grid grid-cols-2 gap-2">
                {(['kairos', 'naked'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setMode(m)}
                    className="kairos-press rounded-md border px-3 py-2 text-xs font-medium"
                    style={{
                      backgroundColor: mode === m ? 'var(--bg-elevated)' : 'var(--bg-canvas)',
                      borderColor: mode === m ? 'var(--accent-brand)' : 'var(--border-hairline)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    {t(m === 'kairos' ? 'train.mode.kairos' : 'train.mode.naked')}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                {t('train.focusBucket')}
              </div>
              <select
                value={focusBucket}
                onChange={(e) => setFocusBucket(e.target.value as TrainScenarioBucket | '')}
                className="w-full rounded-md border px-2.5 py-2 text-xs"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              >
                {BUCKET_OPTIONS.map((opt) => (
                  <option key={opt.value || 'all'} value={opt.value}>
                    {t(opt.labelKey as Parameters<typeof t>[0])}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                {t('train.batchSize')}
              </div>
              <div className="grid grid-cols-2 gap-2">
                {[10, 20].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setBatchSize(n)}
                    className="kairos-press rounded-md border px-3 py-1.5 font-mono text-xs tabular-nums"
                    style={{
                      backgroundColor: batchSize === n ? 'var(--bg-elevated)' : 'var(--bg-canvas)',
                      borderColor: batchSize === n ? 'var(--accent-brand)' : 'var(--border-hairline)',
                    }}
                  >
                    {n} {isZh ? '题 / Block' : 'drills / block'}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  Bankroll ($)
                </span>
                <input
                  type="number"
                  min={20}
                  step={10}
                  value={bankrollUsd}
                  onChange={(e) => setBankrollUsd(Math.max(10, Number(e.target.value) || 100))}
                  className="w-full rounded-md border px-2.5 py-1.5 font-mono text-xs tabular-nums"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  {isZh ? '默认单笔 $R' : 'Default $R'}
                </span>
                <input
                  type="number"
                  min={0.5}
                  step={0.5}
                  value={defaultRiskUsd}
                  onChange={(e) => setDefaultRiskUsd(Math.max(0.5, Number(e.target.value) || 3))}
                  className="w-full rounded-md border px-2.5 py-1.5 font-mono text-xs tabular-nums"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                />
              </label>
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              disabled={!selectedPackId || busy}
              onClick={() => void handleStartSession()}
              className="kairos-press flex items-center gap-2 rounded-lg px-5 py-2.5 text-xs font-semibold"
              style={{
                backgroundColor: selectedPackId ? 'var(--accent-brand)' : 'var(--bg-elevated)',
                color: selectedPackId ? 'var(--bg-canvas)' : 'var(--text-muted)',
              }}
            >
              <Play className="h-3.5 w-3.5" />
              <span>{busy ? t('train.starting') : t('train.startSession')}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // Active Double-Blind Drill View (Compact 3-Column Layout)
  // ---------------------------------------------------------------------------
  const bench = drill.benchmark;
  const preScore = drill.process_pre_reveal;
  const quadColor = (q?: TrainQuadrant) => {
    switch (q) {
      case 'CLEAN_WIN':
        return 'var(--candle-bull)';
      case 'RIGHTEOUS_LOSS':
        return 'var(--accent-info)';
      case 'TOXIC_WIN':
        return 'var(--state-warn)';
      default:
        return 'var(--candle-bear)';
    }
  };

  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      {/* Single Compact Top Bar (~38px): Identity, TF Focus Chips, Kairos Stage Pills, & Actions */}
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-1 text-[11px]"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-hairline)' }}
      >
        <div className="flex items-center gap-2">
          <span
            className="rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold"
            style={{
              backgroundColor: 'var(--state-warn-soft)',
              color: 'var(--state-warn)',
            }}
          >
            {isZh ? '沙盒' : 'SANDBOX'}
          </span>
          <span className="font-mono font-semibold">{drill.asset_alias}</span>
          <span style={{ color: 'var(--text-muted)' }}>·</span>
          <span className="font-mono tabular-nums" style={{ color: 'var(--text-secondary)' }}>
            #{drill.seq_no} ({drill.block_progress}/{drill.block_size})
          </span>
          <span
            className="rounded px-1.5 py-0.5 text-[10px] font-medium"
            style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--accent-brand)' }}
          >
            {drill.mode === 'kairos' ? t('train.mode.kairos') : t('train.mode.naked')}
          </span>
        </div>

        {/* Inline TF Focus Chips */}
        <div className="flex items-center gap-1 text-[10px]">
          <Layers className="h-3 w-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
          <button
            type="button"
            onClick={() => setFocusedTf(null)}
            className="rounded px-1.5 py-0.5 font-mono"
            style={{
              backgroundColor: focusedTf === null ? 'var(--bg-elevated)' : 'transparent',
              color: focusedTf === null ? 'var(--accent-brand)' : 'var(--text-muted)',
            }}
          >
            {t('train.multi4')}
          </button>
          {(['1d', '4h', '1h', '15m', '5m'] as Timeframe[]).map((tf, idx) => {
            const unlocked = drill.unlocked_tfs.includes(tf);
            const active = focusedTf === tf;
            const tfHotkeysActive = drill.stage !== 'trigger';
            return (
              <button
                key={tf}
                type="button"
                disabled={!unlocked}
                onClick={() => setFocusedTf(active ? null : tf)}
                title={
                  !unlocked
                    ? isZh
                      ? '当前阶段未解锁'
                      : 'Locked in current stage'
                    : tfHotkeysActive
                      ? isZh
                        ? `聚焦 ${tf} (快捷键 ${idx + 1})`
                        : `Focus ${tf} (Key ${idx + 1})`
                      : isZh
                        ? `点击聚焦 ${tf}（Trigger 阶段 1–6 为理由码快捷键）`
                        : `Click to focus ${tf} (Keys 1–6 toggle Reason Codes in Trigger)`
                }
                className="flex items-center gap-0.5 rounded px-1.5 py-0.5 font-mono"
                style={{
                  backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
                  color: unlocked
                    ? active
                      ? 'var(--accent-brand)'
                      : 'var(--text-secondary)'
                    : 'var(--text-muted)',
                  opacity: unlocked ? 1 : 0.45,
                }}
              >
                {!unlocked ? <Lock className="h-2.5 w-2.5" /> : <Unlock className="h-2.5 w-2.5" />}
                <span>{tfHotkeysActive ? `${tf}(${idx + 1})` : tf}</span>
              </button>
            );
          })}
        </div>

        {/* Kairos Stage Pills (hidden in naked mode) + Actions */}
        <div className="flex items-center gap-1.5">
          {drill.mode === 'kairos' ? (
            <div className="hidden items-center gap-1 xl:flex">
              {(['context', 'setup', 'trigger', 'revealed'] as const).map((st) => {
                const active = drill.stage === st || (drill.stage === 'committed' && st === 'trigger');
                return (
                  <span
                    key={st}
                    className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                    style={{
                      backgroundColor: active ? 'var(--accent-brand)' : 'var(--bg-elevated)',
                      color: active ? 'var(--bg-canvas)' : 'var(--text-muted)',
                    }}
                  >
                    {t(`train.stage.${st}` as Parameters<typeof t>[0])}
                  </span>
                );
              })}
            </div>
          ) : null}
          <button
            type="button"
            onClick={() => void handleToggleContaminated()}
            className="kairos-press flex items-center gap-1 rounded border px-2 py-0.5 text-[10px]"
            style={{
              backgroundColor: drill.contaminated ? 'var(--state-warn-soft)' : 'var(--bg-elevated)',
              borderColor: drill.contaminated ? 'var(--state-warn)' : 'var(--border-hairline)',
              color: drill.contaminated ? 'var(--state-warn)' : 'var(--text-secondary)',
            }}
          >
            <Flag className="h-3 w-3" />
            <span>
              {drill.contaminated ? t('train.flaggedContaminated') : t('train.flagContaminated')}
            </span>
          </button>
          <button
            type="button"
            onClick={() => void handleOpenBlockSummary()}
            className="kairos-press flex items-center gap-1 rounded border px-2 py-0.5 text-[10px]"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          >
            <BarChart2 className="h-3 w-3" style={{ color: 'var(--accent-info)' }} />
            <span>{t('train.viewBlockSummary')}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setSession(null);
              setDrill(null);
              setReveal(null);
            }}
            className="kairos-press rounded border px-2 py-0.5 text-[10px]"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            {isZh ? '换题库' : 'Lobby'}
          </button>
        </div>
      </div>

      {/* Slim Anonymous Benchmark Strip (Kairos mode only) */}
      {drill.mode === 'kairos' && bench ? (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-3 py-1 text-[10px]"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          {/* Breadth meter */}
          <div className="flex min-w-[180px] items-center gap-2">
            <span style={{ color: 'var(--text-secondary)' }}>{t('train.benchmark.breadth')}</span>
            <div
              className="flex h-1.5 w-16 overflow-hidden rounded-full"
              style={{ backgroundColor: 'var(--bg-elevated)' }}
            >
              <div
                style={{
                  width: `${Math.round(bench.up_breadth * 100)}%`,
                  backgroundColor: 'var(--candle-bull)',
                }}
              />
              <div
                style={{
                  width: `${Math.round(bench.down_breadth * 100)}%`,
                  backgroundColor: 'var(--candle-bear)',
                }}
              />
            </div>
            <span className="font-mono tabular-nums">
              <span style={{ color: 'var(--candle-bull)' }}>
                {(bench.up_breadth * 100).toFixed(0)}%
              </span>
              {' / '}
              <span style={{ color: 'var(--candle-bear)' }}>
                {(bench.down_breadth * 100).toFixed(0)}%
              </span>
            </span>
            <span className="font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>
              · {t('train.benchmark.median1h')} {bench.median_return_1h >= 0 ? '+' : ''}
              {bench.median_return_1h.toFixed(2)}% · {bench.intraday_clock}
            </span>
          </div>

          {/* Normalized Benchmark & RS Sparklines */}
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1.5">
              <span style={{ color: 'var(--text-muted)' }}>{isZh ? '基准(4h)' : 'Idx(4h)'}</span>
              <MiniSparkline values={bench.benchmark_series} color="var(--accent-info)" baseline={100} />
            </div>
            <div className="flex items-center gap-1.5">
              <span style={{ color: 'var(--text-muted)' }}>{t('train.benchmark.rs')}</span>
              <span
                className="font-mono tabular-nums font-semibold"
                style={{
                  color:
                    bench.relative_str_pct >= 0 ? 'var(--candle-bull)' : 'var(--candle-bear)',
                }}
              >
                {bench.relative_str_pct >= 0 ? '+' : ''}
                {bench.relative_str_pct.toFixed(2)}%
              </span>
              <MiniSparkline
                values={bench.rs_series}
                color={bench.relative_str_pct >= 0 ? 'var(--candle-bull)' : 'var(--candle-bear)'}
                baseline={0}
              />
            </div>
          </div>

          {/* Anonymous Peers (physically unlocked at Stage 2+) */}
          <div className="hidden items-center gap-1.5 lg:flex">
            {bench.peers && bench.peers.length > 0 ? (
              bench.peers.map((peer) => (
                <span
                  key={peer.alias}
                  className="rounded border px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-hairline)',
                  }}
                >
                  <span style={{ color: 'var(--text-secondary)' }}>{peer.alias} </span>
                  <span
                    style={{
                      color: peer.change_1h_pct >= 0 ? 'var(--candle-bull)' : 'var(--candle-bear)',
                    }}
                  >
                    {peer.change_1h_pct >= 0 ? '+' : ''}
                    {peer.change_1h_pct.toFixed(1)}%
                  </span>
                </span>
              ))
            ) : (
              <span
                className="flex items-center gap-1 rounded border px-2 py-0.5 text-[10px]"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-muted)',
                }}
              >
                <Lock className="h-2.5 w-2.5" />
                <span>{isZh ? '同行 Stage 2 解锁' : 'Peers @ Stage 2'}</span>
              </span>
            )}
          </div>
        </div>
      ) : null}

      {/* Main Content: Left Multi-TF Synced Charts + Right 280px Decision HUD */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Chart Grid */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {/* Synchronized Chart Panes */}
          <div
            className={`grid min-h-0 flex-1 gap-px ${
              visiblePanes.length === 1
                ? 'grid-cols-1'
                : visiblePanes.length === 2
                  ? 'grid-cols-2'
                  : 'grid-cols-2 grid-rows-2'
            }`}
            style={{ backgroundColor: 'var(--border-hairline)' }}
          >
            {visiblePanes.map((tf, idx) => {
              const spanFullRight = visiblePanes.length === 3 && idx === 2;
              const bars = barsForTf(tf);
              return (
                <div
                  key={`${drill.attempt_id}-${tf}`}
                  className={`flex flex-col min-h-0 min-w-0 overflow-hidden ${spanFullRight ? 'col-span-2' : ''}`}
                  style={{ backgroundColor: 'var(--bg-canvas)' }}
                >
                  <KairosChart
                    chartId={`train-${tf}`}
                    symbol={drill.asset_alias}
                    timeframe={tf}
                    availableTimeframes={[tf]}
                    showTimeframeTabs={false}
                    bars={bars}
                    priceLines={tf === '5m' ? priceLinesFor5m : []}
                    headerBadge={`${tf.toUpperCase()} · ${
                      tf === '1d' || tf === '4h'
                        ? 'Context'
                        : tf === '1h' || tf === '15m'
                          ? 'Setup'
                          : 'Trigger'
                    }`}
                    tickFormatterOverride={formatBlindTime}
                    timeFormatterOverride={formatBlindTime}
                    priceFormatterOverride={blindPriceFormatter}
                    disableAutoShiftRight
                    onChartPriceClick={tf === '5m' ? handleChartPricePick : undefined}
                    onDragPriceLine={tf === '5m' ? handleDragLine : undefined}
                    onChartReady={registerSync(`train-${tf}`)}
                  />
                </div>
              );
            })}
          </div>
        </div>

        {/* Right 280px Keyboard-First Decision & Risk HUD Panel */}
        <aside
          className="flex w-[280px] shrink-0 flex-col overflow-y-auto border-l p-2.5 space-y-2.5"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-hairline)' }}
        >
          {errorMsg ? (
            <div
              className="rounded border px-2.5 py-1.5 text-[11px]"
              style={{
                backgroundColor: 'var(--candle-bear-soft)',
                borderColor: 'var(--candle-bear)',
                color: 'var(--pnl-neg)',
              }}
            >
              {errorMsg}
            </div>
          ) : null}

          {/* STAGE 1: CONTEXT */}
          {drill.stage === 'context' ? (
            <div className="space-y-3">
              <div className="text-xs font-semibold">{t('train.stage.context')}</div>
              <div className="space-y-1.5">
                <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  {isZh ? '主周期方向 (Q / W / E)' : 'Primary Direction (Q / W / E)'}
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { v: 'up', k: 'Q', label: isZh ? '上行 UP' : 'UP' },
                      { v: 'neutral', k: 'W', label: isZh ? '震荡/无' : 'NEUTRAL' },
                      { v: 'down', k: 'E', label: isZh ? '下行 DOWN' : 'DOWN' },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.v}
                      type="button"
                      onClick={() => {
                        setCtxDir(item.v);
                        setCtxTradeable(item.v !== 'neutral');
                      }}
                      className="kairos-press rounded border py-2 text-[11px] font-medium"
                      style={{
                        backgroundColor:
                          ctxDir === item.v ? 'var(--bg-elevated)' : 'var(--bg-canvas)',
                        borderColor:
                          ctxDir === item.v ? 'var(--accent-brand)' : 'var(--border-hairline)',
                      }}
                    >
                      <span className="font-mono text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        [{item.k}]{' '}
                      </span>
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  {isZh ? '波浪阶段 (Direction × WavePhase)' : 'Wave Phase'}
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {(['spring', 'summer', 'autumn', 'winter'] as WavePhase[]).map((ph) => (
                    <button
                      key={ph}
                      type="button"
                      onClick={() => setCtxPhase(ph)}
                      className="kairos-press rounded border px-2 py-1.5 text-[11px]"
                      style={{
                        backgroundColor:
                          ctxPhase === ph ? 'var(--bg-elevated)' : 'var(--bg-canvas)',
                        borderColor:
                          ctxPhase === ph ? 'var(--accent-brand)' : 'var(--border-hairline)',
                      }}
                    >
                      {t(`doctrine.phase.${ph}` as Parameters<typeof t>[0])} ({ph})
                    </button>
                  ))}
                </div>
              </div>

              <label className="flex items-center justify-between rounded border px-2.5 py-2 text-[11px]" style={{ borderColor: 'var(--border-hairline)' }}>
                <span>{isZh ? '环境是否允许方向交易？' : 'Environment Tradeable?'}</span>
                <input
                  type="checkbox"
                  checked={ctxTradeable}
                  onChange={(e) => setCtxTradeable(e.target.checked)}
                />
              </label>

              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSubmitStage1()}
                className="kairos-press w-full rounded-lg py-2.5 text-xs font-semibold"
                style={{ backgroundColor: 'var(--accent-brand)', color: 'var(--bg-canvas)' }}
              >
                {t('train.unlockSetup')}
              </button>
            </div>
          ) : null}

          {/* STAGE 2: SETUP */}
          {drill.stage === 'setup' ? (
            <div className="space-y-3">
              <div className="text-xs font-semibold">{t('train.stage.setup')}</div>
              <div className="space-y-1.5">
                <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  {isZh ? '对比匿名同行 P1–P3，相对强弱角色 (Q/W/E)' : 'Relative Role vs Peers (Q/W/E)'}
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { v: 'leader', k: 'Q', label: isZh ? '龙头领涨' : 'Leader' },
                      { v: 'neutral', k: 'W', label: isZh ? '跟随中性' : 'Neutral' },
                      { v: 'laggard', k: 'E', label: isZh ? '核心领跌' : 'Laggard' },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.v}
                      type="button"
                      onClick={() => setSetupRole(item.v)}
                      className="kairos-press rounded border py-2 text-[11px] font-medium"
                      style={{
                        backgroundColor:
                          setupRole === item.v ? 'var(--bg-elevated)' : 'var(--bg-canvas)',
                        borderColor:
                          setupRole === item.v ? 'var(--accent-brand)' : 'var(--border-hairline)',
                      }}
                    >
                      [{item.k}] {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  {isZh ? '回踩抗跌 / 反弹滞涨质量' : 'Pullback / Rebound Quality'}
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { v: 'strong_hold', label: isZh ? '强承接' : 'Strong' },
                      { v: 'average', label: isZh ? '一般' : 'Average' },
                      { v: 'weak_fade', label: isZh ? '破位/衰减' : 'Weak' },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.v}
                      type="button"
                      onClick={() => setSetupHold(item.v)}
                      className="kairos-press rounded border py-1.5 text-[11px]"
                      style={{
                        backgroundColor:
                          setupHold === item.v ? 'var(--bg-elevated)' : 'var(--bg-canvas)',
                        borderColor:
                          setupHold === item.v ? 'var(--accent-brand)' : 'var(--border-hairline)',
                      }}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSubmitStage2()}
                className="kairos-press w-full rounded-lg py-2.5 text-xs font-semibold"
                style={{ backgroundColor: 'var(--accent-brand)', color: 'var(--bg-canvas)' }}
              >
                {t('train.unlockTrigger')}
              </button>
            </div>
          ) : null}

          {/* STAGE 3: TRIGGER & R-SIZING */}
          {drill.stage === 'trigger' ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold">{t('train.stage.trigger')}</span>
                <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--accent-info)' }}>
                  Px: {blindPriceFormatter(drill.current_price)}
                </span>
              </div>

              {/* Action selector (Pass is 1st-class!) */}
              <div className="grid grid-cols-3 gap-1.5">
                <button
                  type="button"
                  onClick={() => setDecision('pass')}
                  className="kairos-press rounded-md border py-2 text-[11px] font-semibold"
                  style={{
                    backgroundColor: decision === 'pass' ? 'var(--bg-elevated)' : 'var(--bg-canvas)',
                    borderColor: decision === 'pass' ? 'var(--accent-info)' : 'var(--border-hairline)',
                    color: decision === 'pass' ? 'var(--accent-info)' : 'var(--text-secondary)',
                  }}
                >
                  {t('train.pass')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDecision('long');
                    if (!stopPriceInput) {
                      const dec = drill.price_decimals || 2;
                      setStopPriceInput((drill.current_price * 0.985).toFixed(dec));
                      setTargetPriceInput((drill.current_price * 1.03).toFixed(dec));
                    }
                  }}
                  className="kairos-press rounded-md border py-2 text-[11px] font-semibold"
                  style={{
                    backgroundColor:
                      decision === 'long' ? 'var(--candle-bull-soft)' : 'var(--bg-canvas)',
                    borderColor: decision === 'long' ? 'var(--candle-bull)' : 'var(--border-hairline)',
                    color: decision === 'long' ? 'var(--candle-bull)' : 'var(--text-secondary)',
                  }}
                >
                  {t('train.longPlan')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDecision('short');
                    if (!stopPriceInput) {
                      const dec = drill.price_decimals || 2;
                      setStopPriceInput((drill.current_price * 1.015).toFixed(dec));
                      setTargetPriceInput((drill.current_price * 0.97).toFixed(dec));
                    }
                  }}
                  className="kairos-press rounded-md border py-2 text-[11px] font-semibold"
                  style={{
                    backgroundColor:
                      decision === 'short' ? 'var(--candle-bear-soft)' : 'var(--bg-canvas)',
                    borderColor:
                      decision === 'short' ? 'var(--candle-bear)' : 'var(--border-hairline)',
                    color: decision === 'short' ? 'var(--candle-bear)' : 'var(--text-secondary)',
                  }}
                >
                  {t('train.shortPlan')}
                </button>
              </div>

              {/* Mandatory Invalidation -> $R -> Read-Only Leverage Form */}
              {decision !== 'pass' ? (
                <div
                  className="space-y-2 rounded-lg border p-2.5"
                  style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
                >
                  <div className="text-[10px]" style={{ color: 'var(--accent-info)' }}>
                    {t('train.stopPriceHint')}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="space-y-0.5">
                      <span className="text-[10px]" style={{ color: 'var(--candle-bear)' }}>
                        ① {isZh ? '结构失效位 (必填)' : 'Invalidation Stop *'}
                      </span>
                      <input
                        type="text"
                        value={stopPriceInput}
                        onChange={(e) => setStopPriceInput(e.target.value)}
                        placeholder={blindPriceFormatter(
                          decision === 'long'
                            ? drill.current_price * 0.985
                            : drill.current_price * 1.015,
                        )}
                        className="w-full rounded border px-2 py-1 font-mono text-xs tabular-nums"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          borderColor: stopValidationErr ? 'var(--candle-bear)' : 'var(--border-hairline)',
                          color: 'var(--text-primary)',
                        }}
                      />
                    </label>
                    <label className="space-y-0.5">
                      <span className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                        ② {isZh ? '最大亏损 $R' : 'Max Loss $R'}
                      </span>
                      <input
                        type="number"
                        min={0.5}
                        step={0.5}
                        value={riskUsdInput}
                        onChange={(e) => setRiskUsdInput(Number(e.target.value) || 0)}
                        className="w-full rounded border px-2 py-1 font-mono text-xs tabular-nums"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          borderColor: 'var(--border-hairline)',
                          color: 'var(--text-primary)',
                        }}
                      />
                    </label>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <label className="space-y-0.5">
                      <span className="text-[10px]" style={{ color: 'var(--candle-bull)' }}>
                        ③ {isZh ? '目标位 (默认 2R)' : 'Target (def 2R)'}
                      </span>
                      <input
                        type="text"
                        value={targetPriceInput}
                        onChange={(e) => setTargetPriceInput(e.target.value)}
                        className="w-full rounded border px-2 py-1 font-mono text-xs tabular-nums"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          borderColor: targetValidationErr ? 'var(--state-warn)' : 'var(--border-hairline)',
                          color: 'var(--text-primary)',
                        }}
                      />
                    </label>
                    <label className="space-y-0.5">
                      <span className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                        {isZh ? '失效依据' : 'Stop Basis'}
                      </span>
                      <input
                        type="text"
                        value={stopBasis}
                        onChange={(e) => setStopBasis(e.target.value)}
                        className="w-full rounded border px-2 py-1 text-[11px]"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          borderColor: 'var(--border-hairline)',
                          color: 'var(--text-primary)',
                        }}
                      />
                    </label>
                  </div>

                  {stopValidationErr ? (
                    <div className="text-[10px]" style={{ color: 'var(--pnl-neg)' }}>
                      {stopValidationErr}
                    </div>
                  ) : null}
                  {targetValidationErr ? (
                    <div className="text-[10px]" style={{ color: 'var(--state-warn)' }}>
                      {targetValidationErr}
                    </div>
                  ) : null}

                  {/* Read-only Auto-Computed Risk HUD */}
                  {riskPreview ? (
                    <div
                      className="space-y-1.5 rounded border p-2 font-mono text-[10px] tabular-nums"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        borderColor:
                          riskPreview.hard_violations.length > 0
                            ? 'var(--candle-bear)'
                            : 'var(--border-hairline)',
                      }}
                    >
                      <div className="grid grid-cols-2 gap-x-2 gap-y-1">
                        <span>Stop: {riskPreview.stop_pct.toFixed(2)}%</span>
                        <span>Notional: ${riskPreview.notional_usd.toFixed(0)}</span>
                        <span>
                          Lev (RO):{' '}
                          <strong
                            style={{
                              color:
                                riskPreview.implied_leverage > riskPreview.max_leverage
                                  ? 'var(--pnl-neg)'
                                  : 'var(--text-primary)',
                            }}
                          >
                            {riskPreview.implied_leverage.toFixed(2)}x
                          </strong>{' '}
                          / {riskPreview.max_leverage}x
                        </span>
                        <span>Liq Dist: {riskPreview.liq_distance_pct.toFixed(1)}%</span>
                        <span
                          style={{
                            color: riskPreview.fee_r >= 0.2 ? 'var(--state-warn)' : 'var(--text-secondary)',
                          }}
                        >
                          Fee/R: {(riskPreview.fee_r * 100).toFixed(1)}%
                        </span>
                        <span>Fund/R: {(riskPreview.funding_r * 100).toFixed(1)}%</span>
                      </div>
                      {riskPreview.hard_violations.map((v) => (
                        <div key={v} style={{ color: 'var(--pnl-neg)' }}>
                          [P0] {v}
                        </div>
                      ))}
                      {riskPreview.warnings.map((w) => (
                        <div key={w} style={{ color: 'var(--state-warn)' }}>
                          ! {w}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Quick Reason Codes (keys 1-6) */}
              <div className="space-y-1">
                <div className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                  {isZh ? '理由码 (快捷数字键 1–6)' : 'Reason Codes (Keys 1–6)'}
                </div>
                <div className="flex flex-wrap gap-1">
                  {REASON_CODES.map((rc, i) => {
                    const active = reasonCodes.includes(rc.code);
                    return (
                      <button
                        key={rc.code}
                        type="button"
                        onClick={() => toggleReasonCode(rc.code)}
                        className="rounded border px-2 py-0.5 text-[10px]"
                        style={{
                          backgroundColor: active ? 'var(--bg-elevated)' : 'var(--bg-canvas)',
                          borderColor: active ? 'var(--accent-brand)' : 'var(--border-hairline)',
                          color: active ? 'var(--accent-brand)' : 'var(--text-secondary)',
                        }}
                      >
                        {i + 1}. {isZh ? rc.zh : rc.en}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Confidence 1..5 for Calibration ECE */}
              <div className="flex items-center justify-between text-[11px]">
                <span style={{ color: 'var(--text-secondary)' }}>
                  {isZh ? '置信度 (Calibration)' : 'Confidence (1–5)'}
                </span>
                <div className="flex gap-1">
                  {[1, 2, 3, 4, 5].map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setConfidence(c)}
                      className="h-6 w-6 rounded border font-mono text-[11px] tabular-nums"
                      style={{
                        backgroundColor: confidence === c ? 'var(--accent-brand)' : 'var(--bg-canvas)',
                        borderColor: confidence === c ? 'var(--accent-brand)' : 'var(--border-hairline)',
                        color: confidence === c ? 'var(--bg-canvas)' : 'var(--text-primary)',
                      }}
                    >
                      {c}
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="button"
                disabled={
                  busy ||
                  (decision !== 'pass' &&
                    (stopPriceInput.trim() === '' || Boolean(stopValidationErr || targetValidationErr)))
                }
                onClick={() => void handleCommit()}
                className="kairos-press w-full rounded-lg py-2.5 text-xs font-semibold"
                style={{ backgroundColor: 'var(--accent-brand)', color: 'var(--bg-canvas)' }}
              >
                {t('train.commitPlan')}
              </button>
            </div>
          ) : null}

          {/* COMMITTED (PRE-REVEAL PROCESS SCORE LOCKED) */}
          {drill.stage === 'committed' && preScore ? (
            <div className="space-y-3">
              <div
                className="rounded-lg border p-3 space-y-2"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: preScore.p0_failed ? 'var(--candle-bear)' : 'var(--accent-brand)',
                }}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold">{t('train.preRevealLocked')}</span>
                  <span
                    className="font-mono text-lg font-bold tabular-nums"
                    style={{
                      color: preScore.p0_failed
                        ? 'var(--pnl-neg)'
                        : preScore.total_score >= 70
                          ? 'var(--candle-bull)'
                          : 'var(--state-warn)',
                    }}
                  >
                    {preScore.total_score.toFixed(0)}
                  </span>
                </div>
                {preScore.p0_failed ? (
                  <div className="space-y-1 text-[11px]" style={{ color: 'var(--pnl-neg)' }}>
                    <div className="flex items-center gap-1 font-semibold">
                      <ShieldAlert className="h-3.5 w-3.5" />
                      <span>P0 Hard Gate Failed (Score = 0)</span>
                    </div>
                    {preScore.p0_codes.map((c) => (
                      <div key={c} className="font-mono text-[10px]">
                        • {c}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="flex items-center gap-1 text-[11px]" style={{ color: 'var(--candle-bull)' }}>
                    <ShieldCheck className="h-3.5 w-3.5" />
                    <span>{isZh ? '未触碰 P0 行为红线' : 'All P0 behavior gates passed'}</span>
                  </div>
                )}
              </div>

              <button
                type="button"
                disabled={busy}
                onClick={() => void handleReveal()}
                className="kairos-press flex w-full items-center justify-center gap-1.5 rounded-lg py-2.5 text-xs font-semibold"
                style={{ backgroundColor: 'var(--accent-info)', color: 'var(--bg-canvas)' }}
              >
                <Eye className="h-3.5 w-3.5" />
                <span>{t('train.revealNow')}</span>
              </button>
            </div>
          ) : null}

          {/* REVEALED (SIMPLIFIED VERDICT + 2x2 CORE CONTRAST + COLLAPSIBLE DIAGNOSTICS) */}
          {drill.stage === 'revealed' && reveal ? (
            <div className="space-y-2.5">
              {/* Verdict Card */}
              <div
                className="rounded-lg border p-2.5 space-y-1.5"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: quadColor(reveal.quadrant),
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="font-mono text-xs font-bold"
                    style={{ color: quadColor(reveal.quadrant) }}
                  >
                    {t(`train.quad.${reveal.quadrant}` as Parameters<typeof t>[0])}
                  </span>
                  <span className="font-mono text-[11px] tabular-nums font-semibold">
                    {reveal.process_score.total_score.toFixed(0)}/100
                  </span>
                </div>
                <p className="text-[11px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
                  {reveal.quadrant === 'TOXIC_WIN'
                    ? t('train.toxicBanner')
                    : reveal.quadrant === 'RIGHTEOUS_LOSS'
                      ? t('train.righteousLossBanner')
                      : reveal.quadrant === 'CLEAN_WIN'
                        ? t('train.cleanWinBanner')
                        : t('train.fatalLossBanner')}
                </p>
                <div
                  className="flex items-center justify-between border-t pt-1.5 font-mono text-[10px] tabular-nums"
                  style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-muted)' }}
                >
                  <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {reveal.ground_truth.actual_symbol}
                  </span>
                  <span>
                    {new Date(reveal.ground_truth.actual_cursor_ts * 1000).toISOString().slice(0, 16)}Z
                  </span>
                </div>
                {reveal.ground_truth.is_own_trade && reveal.ground_truth.own_trade_note ? (
                  <div
                    className="rounded px-2 py-1 text-[10px]"
                    style={{ backgroundColor: 'var(--state-warn-soft)', color: 'var(--state-warn)' }}
                  >
                    {reveal.ground_truth.own_trade_note}
                  </div>
                ) : null}
              </div>

              {/* 2x2 Core Comparison Grid */}
              <div
                className="grid grid-cols-2 gap-1.5 rounded-lg border p-2 font-mono text-[10px] tabular-nums"
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
              >
                <div className="rounded px-1.5 py-1" style={{ backgroundColor: 'var(--bg-surface)' }}>
                  <div style={{ color: 'var(--text-muted)' }}>{isZh ? '你的决策' : 'Your Call'}</div>
                  <div className="font-semibold uppercase" style={{ color: 'var(--text-primary)' }}>
                    {decision === 'pass'
                      ? 'PASS'
                      : `${decision.toUpperCase()} · $${riskUsdInput.toFixed(0)}R`}
                  </div>
                </div>
                <div className="rounded px-1.5 py-1" style={{ backgroundColor: 'var(--bg-surface)' }}>
                  <div style={{ color: 'var(--text-muted)' }}>{isZh ? '机器评级' : 'Playbook'}</div>
                  <div className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {reveal.ground_truth.playbook_grade || 'D'} ·{' '}
                    {reveal.ground_truth.symbol_cycle.primary_direction || 'neutral'}
                  </div>
                </div>
                <div className="rounded px-1.5 py-1" style={{ backgroundColor: 'var(--bg-surface)' }}>
                  <div style={{ color: 'var(--text-muted)' }}>PolicyWave R</div>
                  <div
                    className="font-semibold"
                    style={{
                      color:
                        reveal.ground_truth.policy_wave_net_r > 0
                          ? 'var(--candle-bull)'
                          : reveal.ground_truth.policy_wave_net_r < 0
                            ? 'var(--candle-bear)'
                            : 'var(--text-primary)',
                    }}
                  >
                    {reveal.ground_truth.policy_wave_net_r >= 0 ? '+' : ''}
                    {reveal.ground_truth.policy_wave_net_r.toFixed(2)}R
                  </div>
                </div>
                <div className="rounded px-1.5 py-1" style={{ backgroundColor: 'var(--bg-surface)' }}>
                  <div style={{ color: 'var(--text-muted)' }}>Max Realizable R</div>
                  <div className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {reveal.ground_truth.max_realizable_r >= 0 ? '+' : ''}
                    {reveal.ground_truth.max_realizable_r.toFixed(2)}R
                  </div>
                </div>
              </div>

              {/* Collapsed Secondary Diagnostics */}
              <details
                className="rounded-lg border px-2.5 py-1.5 text-[10px]"
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
              >
                <summary
                  className="cursor-pointer select-none font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('train.detailsToggle')}
                  {reveal.ground_truth.doctrine_failures?.length > 0
                    ? ` (${reveal.ground_truth.doctrine_failures.length})`
                    : ''}
                </summary>
                <div className="mt-2 space-y-1.5 border-t pt-2" style={{ borderColor: 'var(--border-hairline)' }}>
                  <div className="flex items-center justify-between font-mono tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                    <span>MFE: {reveal.ground_truth.mfe_pct.toFixed(2)}%</span>
                    <span>MAE: {reveal.ground_truth.mae_pct.toFixed(2)}%</span>
                    <span>{reveal.ground_truth.bucket}</span>
                  </div>
                  {reveal.process_score.pass_note ? (
                    <div style={{ color: 'var(--accent-info)' }}>{reveal.process_score.pass_note}</div>
                  ) : null}
                  {reveal.toxic_violation_ci ? (
                    <div className="font-mono tabular-nums" style={{ color: 'var(--state-warn)' }}>
                      History EV (n={reveal.toxic_violation_ci.n}): {reveal.toxic_violation_ci.mean.toFixed(2)}R [
                      {reveal.toxic_violation_ci.ci95_low.toFixed(2)}, {reveal.toxic_violation_ci.ci95_high.toFixed(2)}]
                    </div>
                  ) : null}
                  <div style={{ color: 'var(--text-muted)' }}>
                    Cycle Align: {reveal.ground_truth.symbol_cycle.alignment} · LegacyClimate:{' '}
                    {reveal.ground_truth.legacy_climate}
                  </div>
                  {reveal.ground_truth.doctrine_failures?.length > 0 ? (
                    <div style={{ color: 'var(--pnl-neg)' }}>
                      Doctrine Fails: {reveal.ground_truth.doctrine_failures.join(', ')}
                    </div>
                  ) : null}
                  {reveal.ground_truth.data_missing_failures?.length > 0 ? (
                    <div style={{ color: 'var(--text-muted)' }}>
                      Data Missing: {reveal.ground_truth.data_missing_failures.join(', ')}
                    </div>
                  ) : null}
                  {reveal.ground_truth.machine_false_negative ? (
                    <div style={{ color: 'var(--accent-info)' }}>
                      Machine False-Negative (Grade D, PolicyWave ≥ +1.5R)
                    </div>
                  ) : null}
                  {reveal.hide_single_net_r ? (
                    <div style={{ color: 'var(--text-muted)' }}>
                      {isZh
                        ? `单题净 R 隐藏至每 ${reveal.block_size} 题 Block 结算`
                        : `Single NetR masked until ${reveal.block_size}-drill settlement`}
                    </div>
                  ) : null}
                </div>
              </details>

              <div className="space-y-1.5">
                {reveal.block_ready ? (
                  <button
                    type="button"
                    onClick={() => void handleOpenBlockSummary()}
                    className="kairos-press flex w-full items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold"
                    style={{ backgroundColor: 'var(--accent-info)', color: 'var(--bg-canvas)' }}
                  >
                    <Award className="h-3.5 w-3.5" />
                    <span>{t('train.viewBlockSummary')}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleNextDrill()}
                  className="kairos-press flex w-full items-center justify-center gap-1.5 rounded-lg py-2.5 text-xs font-semibold"
                  style={{ backgroundColor: 'var(--accent-brand)', color: 'var(--bg-canvas)' }}
                >
                  <SkipForward className="h-3.5 w-3.5" />
                  <span>{t('train.nextDrill')}</span>
                </button>
              </div>
            </div>
          ) : null}
        </aside>
      </div>

      {/* Block Settlement Modal */}
      {showBlockModal && blockSummary ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: 'rgba(12, 12, 14, 0.72)' }}
        >
          <div
            className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-xl border p-5 space-y-4"
            style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-hairline)' }}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <CheckCircle2 className="h-4 w-4" style={{ color: 'var(--accent-brand)' }} />
                <span>{t('train.blockSummaryTitle')}</span>
              </div>
              <button
                type="button"
                onClick={() => setShowBlockModal(false)}
                className="rounded border px-2.5 py-1 text-xs"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                {t('train.backToDrill')}
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 font-mono tabular-nums">
              <div className="rounded-lg border p-2.5" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}>
                <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>Mean Process</div>
                <div className="text-base font-bold">{blockSummary.mean_process_score.toFixed(1)}</div>
              </div>
              <div className="rounded-lg border p-2.5" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}>
                <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>Effective NetR</div>
                <div
                  className="text-base font-bold"
                  style={{ color: blockSummary.effective_net_r >= 0 ? 'var(--candle-bull)' : 'var(--pnl-neg)' }}
                >
                  {blockSummary.effective_net_r >= 0 ? '+' : ''}
                  {blockSummary.effective_net_r.toFixed(2)}R
                </div>
              </div>
              <div className="rounded-lg border p-2.5" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}>
                <div className="text-[10px]" style={{ color: 'var(--state-warn)' }}>Frozen ToxicR</div>
                <div className="text-base font-bold" style={{ color: 'var(--state-warn)' }}>
                  {blockSummary.frozen_toxic_net_r.toFixed(2)}R
                </div>
              </div>
              <div className="rounded-lg border p-2.5" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}>
                <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>Pass Correct / ECE</div>
                <div className="text-base font-bold">
                  {(blockSummary.pass_correct_rate * 100).toFixed(0)}% / {blockSummary.calibration_ece.toFixed(2)}
                </div>
              </div>
            </div>

            {/* 4-Way Orthogonal Attribution (Residual === 0.000R) */}
            <div
              className="rounded-lg border p-3 space-y-1.5 font-mono text-xs tabular-nums"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
            >
              <div className="text-[11px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
                4-Way Orthogonal Alpha Attribution (Residual = {blockSummary.attribution.residual.toFixed(3)}R)
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 text-[11px]">
                <span>PoolMech: {blockSummary.attribution.pool_mean_mech.toFixed(3)}R</span>
                <span>Selection: {blockSummary.attribution.selection_alpha.toFixed(3)}R</span>
                <span>Timing: {blockSummary.attribution.timing_alpha.toFixed(3)}R</span>
                <span>Mgmt: {blockSummary.attribution.management_alpha.toFixed(3)}R</span>
              </div>
            </div>

            {/* Quadrants & Pass Counterfactual */}
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="rounded-lg border p-2.5 space-y-1 font-mono text-[11px] tabular-nums" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}>
                <div style={{ color: 'var(--text-secondary)' }}>Quadrants</div>
                <div>CLEAN_WIN: {blockSummary.quadrants.CLEAN_WIN ?? 0}</div>
                <div>RIGHTEOUS_LOSS: {blockSummary.quadrants.RIGHTEOUS_LOSS ?? 0}</div>
                <div style={{ color: 'var(--state-warn)' }}>TOXIC_WIN: {blockSummary.quadrants.TOXIC_WIN ?? 0}</div>
                <div style={{ color: 'var(--pnl-neg)' }}>FATAL_LOSS: {blockSummary.quadrants.FATAL_LOSS ?? 0}</div>
              </div>
              <div className="rounded-lg border p-2.5 space-y-1 font-mono text-[11px] tabular-nums" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}>
                <div style={{ color: 'var(--text-secondary)' }}>Pass & Machine Diagnostics</div>
                <div>FearIndex: {(blockSummary.fear_index * 100).toFixed(1)}%</div>
                <div>AversionBias: {blockSummary.aversion_bias.toFixed(3)}R</div>
                <div>Machine FN Rate: {(blockSummary.machine_false_negative_rate * 100).toFixed(1)}%</div>
                <div>Contaminated: {blockSummary.contaminated_count}</div>
              </div>
            </div>

            {/* Block Equity Curve Sparkline */}
            {blockSummary.equity_curve.length > 0 ? (
              <div className="rounded-lg border p-3" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}>
                <div className="mb-2 text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  Block Cumulative NetR Curve
                </div>
                <div className="flex items-end gap-1.5 h-20">
                  {blockSummary.equity_curve.map((pt) => {
                    const h = Math.max(8, Math.min(64, Math.abs(pt.net_r) * 24 + 12));
                    return (
                      <div
                        key={pt.attempt_id}
                        title={`#${pt.seq_no} ${pt.decision} ${pt.quadrant} ${pt.net_r.toFixed(2)}R (Process ${pt.process_score})`}
                        className="flex-1 rounded-t"
                        style={{
                          height: h,
                          backgroundColor: pt.reward_frozen
                            ? 'var(--state-warn)'
                            : pt.net_r > 0
                              ? 'var(--candle-bull)'
                              : pt.net_r < 0
                                ? 'var(--candle-bear)'
                                : 'var(--accent-info)',
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
};
