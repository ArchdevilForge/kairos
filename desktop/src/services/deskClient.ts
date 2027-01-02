import { t } from '../i18n';
import {
  resolveEnvironmentEndpoints,
  validateLoopbackHttpUrl,
  validateLoopbackWsUrl,
} from '../utils/deskUrl';
import type {
  AccountSyncResponse,
  Bar,
  BootstrapPayload,
  ChartDrawingItem,
  CreateDrawingRequest,
  CycleMap,
  ImportPersonalTradesRequest,
  ImportPersonalTradesResponse,
  ImportTraderRequest,
  ImportTraderResponse,
  MarketBarsResponse,
  ReplayStateResponse,
  ScreenerResponse,
  StatsPayload,
  Timeframe,
  TradeJournalEntry,
  TradeJournalSubjectKind,
  TraderListResponse,
  TraderRecordsResponse,
  TraderSource,
  TrainBlockSummary,
  TrainCommitRequest,
  TrainDecision,
  TrainDrillPayload,
  TrainPackManifest,
  TrainRevealResult,
  TrainRiskPreview,
  TrainSessionConfig,
  TrainSessionSummary,
  TrainStage1Submission,
  TrainStage2Submission,
  UpdateDrawingRequest,
  UpdateSettingsRequest,
  UpsertTradeJournalRequest,
  WatchlistItem,
  WatchlistUpsertRequest,
  WsEvent,
} from '../types/kairos';

export class DeskApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'DeskApiError';
    this.status = status;
    this.code = code;
  }
}

export interface DeskClientOptions {
  baseUrl?: string;
  wsUrl?: string;
  token?: string;
}

export interface CachedBarsEntry {
  bars: Bar[];
  marketCycle: CycleMap | null;
  symbolCycle: CycleMap | null;
  updatedAt: number;
  fullLoaded?: boolean;
}

interface BarWindowCacheEntry {
  response: MarketBarsResponse;
  cachedAt: number;
}

const BAR_WINDOW_CACHE_MAX = 192;
const BAR_WINDOW_CACHE_TTL_MS = 5 * 60_000;

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException('Aborted', 'AbortError'),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException('Aborted', 'AbortError'),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export class DeskClient {
  private baseUrl: string;
  private wsUrl: string;
  private token: string;

  private ws: WebSocket | null = null;
  private wsConnecting = false;
  private wsConnectSeq = 0;
  private wsListeners = new Set<(evt: WsEvent) => void>();
  private connListeners = new Set<(connected: boolean) => void>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private closedByCaller = false;
  private wsConnected = false;
  private activeSubs: Array<{ symbol: string; tfs: Timeframe[] }> = [];
  private barCache = new Map<string, CachedBarsEntry>();
  private barWindowCache = new Map<string, BarWindowCacheEntry>();
  private inFlightBars = new Map<string, Promise<MarketBarsResponse>>();

  constructor(opts: DeskClientOptions = {}) {
    this.baseUrl = opts.baseUrl ? (validateLoopbackHttpUrl(opts.baseUrl) ?? '') : '';
    this.token = opts.token ?? '';
    this.wsUrl = opts.wsUrl ? (validateLoopbackWsUrl(opts.wsUrl) ?? '') : '';
  }

  static async createFromEnvironment(): Promise<DeskClient> {
    const envCfg =
      typeof window !== 'undefined'
        ? resolveEnvironmentEndpoints(window)
        : { baseUrl: '', wsUrl: '', token: '' };

    if (typeof window !== 'undefined' && window.kairosDesktop) {
      const cfg = await window.kairosDesktop.getConfig();
      if (cfg && cfg.url) {
        return new DeskClient({
          baseUrl: validateLoopbackHttpUrl(cfg.url) ?? '',
          wsUrl: validateLoopbackWsUrl(cfg.wsUrl) ?? '',
          token: cfg.token ?? '',
        });
      }
    }

    return new DeskClient(envCfg);
  }

  updateCredentials(opts: DeskClientOptions): void {
    if (opts.baseUrl !== undefined) {
      const trimmed = opts.baseUrl.trim();
      if (!trimmed) {
        this.baseUrl = '';
      } else {
        const validated = validateLoopbackHttpUrl(trimmed);
        if (!validated) {
          throw new Error(
            'Invalid daemon URL: only loopback hosts (127.0.0.1, localhost, [::1]) are allowed',
          );
        }
        this.baseUrl = validated;
      }
    }
    if (opts.wsUrl !== undefined) {
      const trimmed = opts.wsUrl.trim();
      if (!trimmed) {
        this.wsUrl = '';
      } else {
        const validated = validateLoopbackWsUrl(trimmed);
        if (!validated) {
          throw new Error(
            'Invalid WebSocket URL: only loopback hosts (127.0.0.1, localhost, [::1]) are allowed',
          );
        }
        this.wsUrl = validated;
      }
    }
    if (opts.token !== undefined) {
      this.token = opts.token;
    }
  }

  getToken(): string {
    return this.token;
  }

  isWsConnected(): boolean {
    return this.wsConnected;
  }

  private buildHttpUrl(
    path: string,
    params?: Record<string, string | number | boolean | undefined | null>,
  ): string {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const full = `${this.baseUrl}${cleanPath}`;
    if (!params) return full;

    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      qs.set(k, String(v));
    }
    const query = qs.toString();
    return query ? `${full}?${query}` : full;
  }

  private resolveWsUrl(): string {
    let target = this.wsUrl;
    if (!target) {
      if (this.baseUrl) {
        target = `${this.baseUrl.replace(/^http/i, 'ws')}/api/v1/ws`;
      } else if (typeof window !== 'undefined') {
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        target = `${proto}//${window.location.host}/api/v1/ws`;
      }
    }
    return target;
  }

  private async request<T>(
    path: string,
    init: RequestInit & {
      params?: Record<string, string | number | boolean | undefined | null>;
      skipAuth?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const {
      params,
      skipAuth,
      timeoutMs = 20_000,
      headers: initHeaders,
      ...rest
    } = init;
    const headers = new Headers(initHeaders);
    if (!skipAuth && this.token) {
      headers.set('Authorization', `Bearer ${this.token}`);
    }
    if (rest.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const callerSignal = rest.signal;
    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort(callerSignal.reason);
      } else {
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }
    try {
      const res = await fetch(this.buildHttpUrl(path, params), {
        ...rest,
        headers,
        signal: controller.signal,
      });
      if (!res.ok) {
        let message = `HTTP ${res.status}`;
        let code: string | undefined;
        try {
          const body = (await res.json()) as {
            error?: string;
            detail?: string;
            message?: string;
            code?: string;
          };
          message = body.error || body.detail || body.message || message;
          code = body.code;
        } catch {
          // Response was not JSON; keep HTTP status fallback.
        }
        throw new DeskApiError(message, res.status, code);
      }
      if (res.status === 204) {
        return undefined as T;
      }
      const text = await res.text();
      if (!text) {
        return undefined as T;
      }
      return JSON.parse(text) as T;
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        if (callerSignal?.aborted) {
          throw err;
        }
        throw new DeskApiError(t('app.err.timeout'), 408, 'REQUEST_TIMEOUT');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  async health(): Promise<{ ok: boolean; ts: number }> {
    return this.request<{ ok: boolean; ts: number }>('/api/v1/health');
  }

  async bootstrap(): Promise<BootstrapPayload> {
    const data = await this.request<BootstrapPayload>('/api/v1/bootstrap');
    return {
      ...data,
      status: {
        ...data.status,
        symbols: data.status?.symbols ?? [],
        available_symbols: data.status?.available_symbols ?? data.status?.symbols ?? [],
        symbol_catalog: data.status?.symbol_catalog ?? [],
        gate_health: {
          locked_24h_symbols: data.status?.gate_health?.locked_24h_symbols ?? [],
          active_cooldowns: data.status?.gate_health?.active_cooldowns ?? [],
          consecutive_stops_24h:
            data.status?.gate_health?.consecutive_stops_24h ?? 0,
        },
      },
      tickets: (data.tickets ?? []).map((b) => ({
        ...b,
        annotations: b.annotations ?? [],
        fills: b.fills ?? [],
        ticket: {
          ...b.ticket,
          reasons: b.ticket?.reasons ?? [],
          warnings: b.ticket?.warnings ?? [],
          invalidations: b.ticket?.invalidations ?? [],
        },
      })),
      unplanned_trades: data.unplanned_trades ?? [],
      open_positions: data.open_positions ?? [],
      notices: data.notices ?? [],
      anomalies: data.anomalies ?? [],
    };
  }

  private barCacheKey(symbol: string, tf: Timeframe): string {
    return `${symbol.trim().toUpperCase()}|${tf}`;
  }

  getCachedBars(symbol: string, tf: Timeframe): CachedBarsEntry | undefined {
    const key = this.barCacheKey(symbol, tf);
    const existing = this.barCache.get(key);
    if (!existing) return undefined;
    // Promote hit for true LRU eviction ordering.
    this.barCache.delete(key);
    this.barCache.set(key, existing);
    return existing;
  }

  setCachedBars(
    symbol: string,
    tf: Timeframe,
    entry: Omit<CachedBarsEntry, 'updatedAt'> & { updatedAt?: number },
  ): void {
    const key = this.barCacheKey(symbol, tf);
    const next: CachedBarsEntry = {
      ...entry,
      updatedAt: entry.updatedAt ?? Date.now(),
    };
    if (this.barCache.has(key)) {
      this.barCache.delete(key);
    }
    this.barCache.set(key, next);
    while (this.barCache.size > 200) {
      const oldest = this.barCache.keys().next().value;
      if (oldest === undefined) break;
      this.barCache.delete(oldest);
    }
  }

  clearBarCache(): void {
    this.barCache.clear();
    this.barWindowCache.clear();
  }

  private barWindowCacheKey(params: {
    symbol: string;
    tf: Timeframe;
    limit?: number;
    beforeTs?: number;
    includeCycle?: boolean;
    exchange?: string;
  }): string {
    const includeCycleFlag = params.includeCycle === false ? 0 : 1;
    const ex = params.exchange?.trim().toLowerCase() ?? '';
    return `${ex}|${this.barCacheKey(params.symbol, params.tf)}|${params.limit ?? ''}|${params.beforeTs ?? ''}|${includeCycleFlag}`;
  }

  private readBarWindowCache(key: string): MarketBarsResponse | undefined {
    const entry = this.barWindowCache.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.cachedAt >= BAR_WINDOW_CACHE_TTL_MS) {
      this.barWindowCache.delete(key);
      return undefined;
    }
    this.barWindowCache.delete(key);
    this.barWindowCache.set(key, entry);
    return entry.response;
  }

  private writeBarWindowCache(key: string, response: MarketBarsResponse): void {
    if (response.bars.length === 0 || response.stale) return;
    if (this.barWindowCache.has(key)) {
      this.barWindowCache.delete(key);
    }
    this.barWindowCache.set(key, { response, cachedAt: Date.now() });
    while (this.barWindowCache.size > BAR_WINDOW_CACHE_MAX) {
      const oldest = this.barWindowCache.keys().next().value;
      if (oldest === undefined) break;
      this.barWindowCache.delete(oldest);
    }
  }

  hasFreshBarWindow(params: {
    symbol: string;
    tf: Timeframe;
    limit?: number;
    beforeTs?: number;
    includeCycle?: boolean;
    exchange?: string;
  }): boolean {
    const key = this.barWindowCacheKey(params);
    const entry = this.barWindowCache.get(key);
    if (!entry) return false;
    if (Date.now() - entry.cachedAt >= BAR_WINDOW_CACHE_TTL_MS) {
      this.barWindowCache.delete(key);
      return false;
    }
    return true;
  }

  getBarWindowCacheSize(): number {
    return this.barWindowCache.size;
  }

  async getMarketBars(params: {
    symbol: string;
    tf: Timeframe;
    limit?: number;
    beforeTs?: number;
    includeCycle?: boolean;
    exchange?: string;
    useWindowCache?: boolean;
    signal?: AbortSignal;
  }): Promise<MarketBarsResponse> {
    if (params.signal?.aborted) {
      throw params.signal.reason instanceof Error
        ? params.signal.reason
        : new DOMException('Aborted', 'AbortError');
    }
    const dedupKey = this.barWindowCacheKey(params);
    if (params.useWindowCache) {
      const cached = this.readBarWindowCache(dedupKey);
      if (cached) return cached;
    }
    let shared = this.inFlightBars.get(dedupKey);
    if (!shared) {
      shared = this.request<MarketBarsResponse>('/api/v1/market/bars', {
        params: {
          symbol: params.symbol,
          tf: params.tf,
          limit: params.limit,
          before_ts: params.beforeTs,
          include_cycle: params.includeCycle === false ? 0 : undefined,
          exchange: params.exchange || undefined,
        },
      })
        .then((res) => {
          const normalized: MarketBarsResponse = {
            ...res,
            bars: res.bars ?? [],
            metrics: res.metrics ?? [],
          };
          if (params.useWindowCache) {
            this.writeBarWindowCache(dedupKey, normalized);
          }
          return normalized;
        })
        .finally(() => {
          if (this.inFlightBars.get(dedupKey) === shared) {
            this.inFlightBars.delete(dedupKey);
          }
        });
      this.inFlightBars.set(dedupKey, shared);
    } else if (params.useWindowCache) {
      shared = shared.then((res) => {
        this.writeBarWindowCache(dedupKey, res);
        return res;
      });
    }
    return raceWithAbort(shared, params.signal);
  }

  async getPublicTraders(params?: {
    source?: TraderSource | 'all';
    sort?: 'roi' | 'pnl' | 'winrate' | 'aum';
    q?: string;
    page?: number;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<TraderListResponse> {
    const res = await this.request<TraderListResponse>('/api/v1/traders', {
      params: {
        source: params?.source ?? 'all',
        sort: params?.sort ?? 'roi',
        q: params?.q?.trim() || undefined,
        page: params?.page,
        limit: params?.limit,
      },
      signal: params?.signal,
    });
    return {
      ...res,
      traders: res.traders ?? [],
      warnings: res.warnings ?? [],
    };
  }

  async getPublicTraderRecords(params: {
    source: TraderSource;
    id: string;
    name?: string;
    symbol?: string;
    limit?: number;
    force?: boolean;
    signal?: AbortSignal;
  }): Promise<TraderRecordsResponse> {
    const res = await this.request<TraderRecordsResponse>('/api/v1/traders/records', {
      params: {
        source: params.source,
        id: params.id,
        name: params.name,
        symbol: params.symbol || undefined,
        limit: params.limit,
        force: params.force ? 1 : undefined,
      },
      signal: params.signal,
    });
    return {
      ...res,
      deliveries: res.deliveries ?? [],
      positions: res.positions ?? [],
    };
  }

  async importTraderDeliveries(
    payload: ImportTraderRequest,
  ): Promise<ImportTraderResponse> {
    const res = await this.request<ImportTraderResponse>('/api/v1/traders/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return {
      ...res,
      warnings: res.warnings ?? [],
    };
  }

  async deleteImportedTrader(id: string): Promise<{ ok: boolean; id: string }> {
    return this.request<{ ok: boolean; id: string }>(
      `/api/v1/traders/import/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
  }

  async importPersonalTrades(
    payload: ImportPersonalTradesRequest,
  ): Promise<ImportPersonalTradesResponse> {
    const res = await this.request<ImportPersonalTradesResponse>('/api/v1/account/import-csv', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return {
      ...res,
      warnings: res.warnings ?? [],
    };
  }

  async listJournalEntries(params?: {
    subjectKind?: TradeJournalSubjectKind;
    subjectId?: string;
    signal?: AbortSignal;
  }): Promise<TradeJournalEntry[]> {
    const res = await this.request<{ entries?: TradeJournalEntry[] }>('/api/v1/journal', {
      params: {
        subject_kind: params?.subjectKind,
        subject_id: params?.subjectId,
      },
      signal: params?.signal,
    });
    return Array.isArray(res?.entries) ? res.entries : [];
  }

  async upsertJournalEntry(req: UpsertTradeJournalRequest): Promise<TradeJournalEntry> {
    const res = await this.request<{ entry: TradeJournalEntry }>('/api/v1/journal', {
      method: 'PUT',
      body: JSON.stringify(req),
    });
    return res.entry;
  }

  async deleteJournalEntry(
    subjectKind: TradeJournalSubjectKind,
    subjectId: string,
  ): Promise<{ ok: boolean; deleted: boolean }> {
    return this.request<{ ok: boolean; deleted: boolean }>('/api/v1/journal', {
      method: 'DELETE',
      params: {
        subject_kind: subjectKind,
        subject_id: subjectId,
      },
    });
  }

  async exportJournal(
    format: 'json' | 'csv',
    subjectKind?: TradeJournalSubjectKind,
  ): Promise<{ content: string; filename: string; mimeType: string }> {
    const url = this.buildHttpUrl('/api/v1/journal/export', {
      format,
      subject_kind: subjectKind,
    });
    const headers = new Headers();
    if (this.token) {
      headers.set('Authorization', `Bearer ${this.token}`);
    }
    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw new DeskApiError(`HTTP ${res.status}`, res.status);
    }
    const content = await res.text();
    return {
      content,
      filename: format === 'csv' ? 'kairos-trade-journal.csv' : 'kairos-trade-journal.json',
      mimeType: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8',
    };
  }

  async getReplayState(params: {
    symbol: string;
    cursorTs: number;
    tfs?: Timeframe[];
    limit?: number;
  }): Promise<ReplayStateResponse> {
    const res = await this.request<ReplayStateResponse>('/api/v1/replay/state', {
      params: {
        symbol: params.symbol,
        cursor_ts: params.cursorTs,
        tfs: params.tfs?.join(','),
        limit: params.limit,
      },
    });
    return {
      ...res,
      bars_by_tf: res.bars_by_tf ?? {},
      drawings: res.drawings ?? [],
      anomalies: res.anomalies ?? [],
      notices: res.notices ?? [],
      tickets: res.tickets ?? [],
      fills: res.fills ?? [],
    };
  }

  async getDrawings(symbol: string, signal?: AbortSignal): Promise<ChartDrawingItem[]> {
    const res = await this.request<
      | ChartDrawingItem[]
      | { drawings?: ChartDrawingItem[]; data?: ChartDrawingItem[] }
    >('/api/v1/drawings', { params: { symbol }, signal });
    if (Array.isArray(res)) return res;
    if (Array.isArray(res.drawings)) return res.drawings;
    if (Array.isArray(res.data)) return res.data;
    return [];
  }

  async createDrawing(req: CreateDrawingRequest): Promise<ChartDrawingItem> {
    return this.request<ChartDrawingItem>('/api/v1/drawings', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  async updateDrawing(id: number, req: UpdateDrawingRequest): Promise<ChartDrawingItem> {
    return this.request<ChartDrawingItem>(`/api/v1/drawings/${id}`, {
      method: 'PUT',
      body: JSON.stringify(req),
    });
  }

  async deleteDrawing(id: number): Promise<void> {
    await this.request<void>(`/api/v1/drawings/${id}`, {
      method: 'DELETE',
    });
  }

  async deleteDrawingsForSymbol(symbol: string): Promise<void> {
    await this.request<void>('/api/v1/drawings', {
      method: 'DELETE',
      params: { symbol },
    });
  }

  async listWatchlist(signal?: AbortSignal): Promise<WatchlistItem[]> {
    const res = await this.request<{ items?: WatchlistItem[] }>('/api/v1/watchlist', {
      signal,
    });
    return Array.isArray(res?.items) ? res.items : [];
  }

  async upsertWatchlistItem(req: WatchlistUpsertRequest): Promise<WatchlistItem> {
    const res = await this.request<{ item: WatchlistItem }>('/api/v1/watchlist', {
      method: 'PUT',
      body: JSON.stringify(req),
    });
    return res.item;
  }

  async deleteWatchlistItem(symbol: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('/api/v1/watchlist', {
      method: 'DELETE',
      params: { symbol },
    });
  }

  async getScreener(refresh = false, signal?: AbortSignal): Promise<ScreenerResponse> {
    const res = await this.request<ScreenerResponse>('/api/v1/screener', {
      params: { refresh: refresh ? 1 : 0 },
      signal,
      timeoutMs: refresh ? 30_000 : 20_000,
    });
    return {
      ...res,
      options: Array.isArray(res?.options) ? res.options : [],
      items: Array.isArray(res?.items) ? res.items : [],
    };
  }

  async syncAccount(opts?: { ifStaleSec?: number }): Promise<AccountSyncResponse> {
    return this.request<AccountSyncResponse>('/api/v1/account/sync', {
      method: 'POST',
      params:
        opts?.ifStaleSec && opts.ifStaleSec > 0
          ? { if_stale_sec: Math.round(opts.ifStaleSec) }
          : undefined,
      timeoutMs: 45_000,
    });
  }

  async getStats(signal?: AbortSignal, source?: string): Promise<StatsPayload> {
    const res = await this.request<StatsPayload>('/api/v1/stats', {
      params: source && source !== 'all' ? { source } : { source: 'all' },
      signal,
    });
    return {
      ...res,
      equity_curve: res.equity_curve ?? [],
      r_distribution: {
        ...res.r_distribution,
        buckets: res.r_distribution?.buckets ?? [],
      },
      gate_compliance: {
        ...res.gate_compliance,
        rejections_by_code: res.gate_compliance?.rejections_by_code ?? {},
      },
      hourly_utc8: res.hourly_utc8 ?? [],
      tag_breakdown: {
        setup_tags: res.tag_breakdown?.setup_tags ?? [],
        error_tags: res.tag_breakdown?.error_tags ?? [],
        grades: res.tag_breakdown?.grades ?? [],
        emotions: res.tag_breakdown?.emotions ?? [],
      },
      by_symbol: res.by_symbol ?? [],
    };
  }

  async updateSettings(
    req: UpdateSettingsRequest,
  ): Promise<{ ok: boolean }> {
    const res = await this.request<{ ok: boolean }>('/api/v1/settings', {
      method: 'PUT',
      body: JSON.stringify(req),
    });
    if (req.market_exchange !== undefined || req.proxy_url !== undefined) {
      this.clearBarCache();
    }
    return res;
  }

  async wake(): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('/api/v1/system/wake', {
      method: 'POST',
      timeoutMs: 45_000,
    });
  }

  // ---------------------------------------------------------------------------
  // Double-Blind K-Line Trainer API
  // ---------------------------------------------------------------------------

  async listTrainPacks(): Promise<TrainPackManifest[]> {
    const res = await this.request<TrainPackManifest[]>('/api/v1/train/packs');
    return Array.isArray(res) ? res : [];
  }

  async bootstrapTrainPack(req?: { pack_id?: string; source?: string }): Promise<TrainPackManifest> {
    return this.request<TrainPackManifest>('/api/v1/train/packs/bootstrap', {
      method: 'POST',
      body: JSON.stringify(req ?? {}),
      timeoutMs: 60_000,
    });
  }

  async createTrainSession(cfg: TrainSessionConfig): Promise<TrainSessionSummary> {
    return this.request<TrainSessionSummary>('/api/v1/train/session', {
      method: 'POST',
      body: JSON.stringify(cfg),
    });
  }

  async getTrainSession(sessionId: string): Promise<TrainSessionSummary> {
    return this.request<TrainSessionSummary>(`/api/v1/train/session/${encodeURIComponent(sessionId)}`);
  }

  async nextTrainDrill(sessionId: string): Promise<TrainDrillPayload> {
    return this.request<TrainDrillPayload>('/api/v1/train/next', {
      method: 'POST',
      body: JSON.stringify({ session_id: sessionId }),
    });
  }

  async submitTrainStage1(attemptId: string, stage1: TrainStage1Submission): Promise<TrainDrillPayload> {
    return this.request<TrainDrillPayload>('/api/v1/train/stage', {
      method: 'POST',
      body: JSON.stringify({ attempt_id: attemptId, stage: 'context', stage1 }),
    });
  }

  async submitTrainStage2(attemptId: string, stage2: TrainStage2Submission): Promise<TrainDrillPayload> {
    return this.request<TrainDrillPayload>('/api/v1/train/stage', {
      method: 'POST',
      body: JSON.stringify({ attempt_id: attemptId, stage: 'setup', stage2 }),
    });
  }

  async previewTrainRisk(req: {
    attempt_id: string;
    decision: TrainDecision;
    stop_price_blind: number;
    target_price_blind: number;
    risk_usd: number;
  }): Promise<TrainRiskPreview> {
    return this.request<TrainRiskPreview>('/api/v1/train/risk-preview', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  async commitTrainDrill(req: TrainCommitRequest): Promise<TrainDrillPayload> {
    return this.request<TrainDrillPayload>('/api/v1/train/commit', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  async revealTrainDrill(attemptId: string): Promise<TrainRevealResult> {
    return this.request<TrainRevealResult>('/api/v1/train/reveal', {
      method: 'POST',
      body: JSON.stringify({ attempt_id: attemptId }),
    });
  }

  async flagTrainContaminated(attemptId: string, contaminated: boolean): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('/api/v1/train/flag', {
      method: 'POST',
      body: JSON.stringify({ attempt_id: attemptId, contaminated }),
    });
  }

  async getTrainBlockSummary(sessionId: string): Promise<TrainBlockSummary> {
    return this.request<TrainBlockSummary>('/api/v1/train/block/summary', {
      params: { session_id: sessionId },
    });
  }

  connectWs(): void {
    this.closedByCaller = false;
    if (
      this.wsConnecting ||
      (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING))
    ) {
      return;
    }
    const url = this.resolveWsUrl();
    if (!url || typeof WebSocket === 'undefined') return;

    const seq = ++this.wsConnectSeq;
    this.wsConnecting = true;
    void this.openAuthenticatedWs(url, seq);
  }

  private async openAuthenticatedWs(url: string, seq: number): Promise<void> {
    let ticket = '';
    try {
      const res = await this.request<{ ticket: string }>('/api/v1/ws/ticket', {
        method: 'POST',
        timeoutMs: 10_000,
      });
      ticket = typeof res?.ticket === 'string' ? res.ticket.trim() : '';
    } catch {
      this.wsConnecting = false;
      if (this.closedByCaller || seq !== this.wsConnectSeq) return;
      this.setConnected(false);
      this.scheduleReconnect();
      return;
    }

    this.wsConnecting = false;
    if (this.closedByCaller || seq !== this.wsConnectSeq) return;
    if (!ticket) {
      this.setConnected(false);
      this.scheduleReconnect();
      return;
    }

    try {
      const socket = new WebSocket(url, ['kairos-desk.v1', `kairos-ticket.${ticket}`]);
      this.ws = socket;

      socket.onopen = () => {
        if (this.ws !== socket) {
          socket.close();
          return;
        }
        this.reconnectAttempt = 0;
        this.setConnected(true);
        if (this.activeSubs.length > 0) {
          this.sendSubscribeMany(this.activeSubs);
        }
      };

      socket.onmessage = (msg) => {
        if (typeof msg.data !== 'string') return;
        try {
          const parsed = JSON.parse(msg.data) as WsEvent;
          for (const cb of this.wsListeners) {
            cb(parsed);
          }
        } catch {
          // Ignore malformed frame.
        }
      };

      socket.onclose = () => {
        if (this.ws === socket) {
          this.ws = null;
        }
        this.setConnected(false);
        if (!this.closedByCaller && seq === this.wsConnectSeq) {
          this.scheduleReconnect();
        }
      };

      socket.onerror = () => {
        socket.close();
      };
    } catch {
      this.setConnected(false);
      if (!this.closedByCaller && seq === this.wsConnectSeq) {
        this.scheduleReconnect();
      }
    }
  }

  disconnectWs(): void {
    this.closedByCaller = true;
    this.wsConnecting = false;
    this.wsConnectSeq += 1;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.setConnected(false);
  }

  subscribe(symbol: string, tfs: Timeframe[]): void {
    this.subscribeMany([{ symbol, tfs }]);
  }

  subscribeMany(subs: Array<{ symbol: string; tfs: Timeframe[] }>): void {
    this.activeSubs = subs.map((s) => ({ symbol: s.symbol, tfs: [...s.tfs] }));
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendSubscribeMany(this.activeSubs);
    } else if (!this.closedByCaller && !this.ws) {
      this.connectWs();
    }
  }

  onWsEvent(listener: (evt: WsEvent) => void): () => void {
    this.wsListeners.add(listener);
    return () => {
      this.wsListeners.delete(listener);
    };
  }

  onConnectionChange(listener: (connected: boolean) => void): () => void {
    this.connListeners.add(listener);
    listener(this.wsConnected);
    return () => {
      this.connListeners.delete(listener);
    };
  }

  private setConnected(next: boolean): void {
    if (this.wsConnected === next) return;
    this.wsConnected = next;
    for (const cb of this.connListeners) {
      cb(next);
    }
  }

  private sendSubscribeMany(subs: Array<{ symbol: string; tfs: Timeframe[] }>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        type: 'subscribe',
        subs,
      }),
    );
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    const delayMs = Math.min(10_000, 1_000 * Math.pow(2, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedByCaller) {
        this.connectWs();
      }
    }, delayMs);
  }
}
