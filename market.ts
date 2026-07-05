import { EventEmitter } from 'events';
import { BinanceClient, BinanceWebSocketManager } from './binance';
import { analyseSymbol, FullAnalysis } from './ai';
import { generateSignal, TradingSignal } from './strategy';
import { logger } from './utils';
import { db } from './database';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ScanResult {
  symbol: string;
  analysis: FullAnalysis;
  signal: TradingSignal | null;
  rank: number;
}

// ── MarketScanner ─────────────────────────────────────────────────────────────

export class MarketScanner extends EventEmitter {
  private pairs: string[] = [];
  private wsManager: BinanceWebSocketManager;
  private scanInterval: NodeJS.Timeout | null = null;
  private analysisCache = new Map<string, { analysis: FullAnalysis; ts: number }>();
  private testnet: boolean;
  private isRunning = false;
  private confidenceThreshold: number;
  private scanInProgress = false;

  private readonly SCAN_INTERVAL_MS = 60_000;
  private readonly CACHE_TTL = 55_000;
  private readonly WS_BATCH_SIZE = 50;

  constructor(testnet = false, confidenceThreshold = 85) {
    super();
    this.testnet = testnet;
    this.confidenceThreshold = confidenceThreshold;
    this.wsManager = new BinanceWebSocketManager(testnet);
    this.wsManager.on('kline', this.onKline.bind(this));
  }

  private onKline(data: { symbol: string; isClosed: boolean; close: number }): void {
    if (data.isClosed) this.scheduleAnalysis(data.symbol);
    const cached = this.analysisCache.get(data.symbol);
    if (cached) cached.analysis.currentPrice = data.close;
  }

  private scheduleAnalysis(symbol: string): void {
    setTimeout(async () => {
      try { await this.analyseOne(symbol); } catch {}
    }, 500 + Math.random() * 2000);
  }

  async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    logger.info('[Scanner] Starting — scan interval: 60s');

    try {
      this.pairs = await BinanceClient.getAllUsdtFuturesPairs(this.testnet);
      logger.info(`[Scanner] ${this.pairs.length} USDT Futures pairs loaded`);
      db.dbLog('info', 'SCANNER', `Scanner started — ${this.pairs.length} pairs, 60s interval`);
    } catch {
      this.pairs = ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT', 'ADAUSDT', 'DOGEUSDT'];
    }

    this.startWebSocketFeeds();
    await this.runFullScan();

    this.scanInterval = setInterval(async () => {
      if (this.isRunning && !this.scanInProgress) await this.runFullScan();
    }, this.SCAN_INTERVAL_MS);
  }

  private startWebSocketFeeds(): void {
    for (let i = 0; i < this.pairs.length; i += this.WS_BATCH_SIZE) {
      const batch = this.pairs.slice(i, i + this.WS_BATCH_SIZE);
      const idx = Math.floor(i / this.WS_BATCH_SIZE);
      setTimeout(() => {
        this.wsManager.subscribeKlines(batch, '1m', `klines_1m_batch${idx}`);
        this.wsManager.subscribeMarkPrice(batch, `markPrice_batch${idx}`);
      }, idx * 300);
    }
    logger.info(`[Scanner] WS feeds started for ${this.pairs.length} pairs`);
  }

  private async analyseOne(symbol: string): Promise<ScanResult | null> {
    const cached = this.analysisCache.get(symbol);
    if (cached && Date.now() - cached.ts < this.CACHE_TTL) {
      return { symbol, analysis: cached.analysis, signal: null, rank: 0 };
    }
    const analysis = await analyseSymbol(symbol, this.testnet);
    if (!analysis) return null;
    this.analysisCache.set(symbol, { analysis, ts: Date.now() });
    const signal = generateSignal(analysis, this.confidenceThreshold);
    if (signal) {
      logger.info(`[Scanner] 🎯 Signal: ${signal.symbol} ${signal.direction} ${signal.confidence}%`);
      db.dbLog('info', 'SCANNER', `Signal: ${signal.symbol} ${signal.direction}`, { confidence: signal.confidence });
      this.emit('signal', signal);
    }
    return { symbol, analysis, signal, rank: analysis.primaryStrength + analysis.liquidityScore };
  }

  private async runFullScan(): Promise<void> {
    this.scanInProgress = true;
    const start = Date.now();
    logger.info(`[Scanner] 🔍 Full scan — ${this.pairs.length} pairs`);

    const BATCH = 8;
    const results: ScanResult[] = [];

    for (let i = 0; i < this.pairs.length; i += BATCH) {
      if (!this.isRunning) break;
      const batch = this.pairs.slice(i, i + BATCH);
      const settled = await Promise.allSettled(batch.map(s => this.analyseOne(s)));
      for (const r of settled) {
        if (r.status === 'fulfilled' && r.value) results.push(r.value);
      }
      await new Promise(res => setTimeout(res, 150));
    }

    results.sort((a, b) => b.rank - a.rank);
    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    logger.info(`[Scanner] ✅ Scan complete — ${results.length} pairs in ${elapsed}s`);
    db.dbLog('info', 'SCANNER', `Scan complete in ${elapsed}s`, { analyzed: results.length });
    this.emit('scanComplete', results.slice(0, 20));
    this.scanInProgress = false;
  }

  getTopOpportunities(n = 10): Array<{ symbol: string; analysis: FullAnalysis }> {
    return Array.from(this.analysisCache.entries())
      .filter(([, v]) => Date.now() - v.ts < this.CACHE_TTL * 3)
      .map(([symbol, v]) => ({ symbol, analysis: v.analysis }))
      .sort((a, b) =>
        (b.analysis.primaryStrength + b.analysis.liquidityScore) -
        (a.analysis.primaryStrength + a.analysis.liquidityScore)
      )
      .slice(0, n);
  }

  getWsStatus(): Record<string, string> { return this.wsManager.getStatus(); }
  getPairCount(): number { return this.pairs.length; }
  setConfidenceThreshold(val: number): void { this.confidenceThreshold = val; }

  stop(): void {
    this.isRunning = false;
    if (this.scanInterval) clearInterval(this.scanInterval);
    this.wsManager.closeAll();
    logger.info('[Scanner] Stopped');
  }
}
