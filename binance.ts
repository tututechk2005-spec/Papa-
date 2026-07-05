import axios, { AxiosInstance } from 'axios';
import crypto from 'crypto';
import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { logger, Kline } from './utils';

// ── Constants ─────────────────────────────────────────────────────────────────

const MAINNET_BASE = 'https://fapi.binance.com';
const TESTNET_BASE = 'https://testnet.binancefuture.com';
const WS_BASE = 'wss://fstream.binance.com/stream?streams=';
const WS_TESTNET = 'wss://stream.binancefuture.com/stream?streams=';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface FuturesPosition {
  symbol: string;
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  unrealizedProfit: number;
  liquidationPrice: number;
  leverage: number;
  marginType: string;
  positionSide: string;
}

export interface AccountInfo {
  totalWalletBalance: number;
  totalUnrealizedProfit: number;
  availableBalance: number;
  totalMarginBalance: number;
}

export interface IncomePnL {
  symbol: string;
  incomeType: string;
  income: number;
  asset: string;
  time: number;
  tradeId: string;
}

export interface KlineWsData {
  symbol: string;
  interval: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  isClosed: boolean;
  openTime: number;
  closeTime: number;
}

// ── BinanceClient ─────────────────────────────────────────────────────────────

export class BinanceClient {
  private http: AxiosInstance;
  private apiKey: string;
  private apiSecret: string;
  private testnet: boolean;

  constructor(apiKey: string, apiSecret: string, testnet = false) {
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.testnet = testnet;
    this.http = axios.create({
      baseURL: testnet ? TESTNET_BASE : MAINNET_BASE,
      timeout: 10000,
      headers: { 'X-MBX-APIKEY': apiKey }
    });
  }

  private sign(params: Record<string, unknown>): Record<string, unknown> {
    const timestamp = Date.now();
    const query = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])), timestamp: String(timestamp) }).toString();
    const signature = crypto.createHmac('sha256', this.apiSecret).update(query).digest('hex');
    return { ...params, timestamp, signature };
  }

  async ping(): Promise<boolean> {
    try { await this.http.get('/fapi/v1/ping'); return true; } catch { return false; }
  }

  async getAccountInfo(): Promise<AccountInfo> {
    const res = await this.http.get('/fapi/v2/account', { params: this.sign({}) });
    return {
      totalWalletBalance: parseFloat(res.data.totalWalletBalance),
      totalUnrealizedProfit: parseFloat(res.data.totalUnrealizedProfit),
      availableBalance: parseFloat(res.data.availableBalance),
      totalMarginBalance: parseFloat(res.data.totalMarginBalance)
    };
  }

  async getOpenPositions(): Promise<FuturesPosition[]> {
    const res = await this.http.get('/fapi/v2/positionRisk', { params: this.sign({}) });
    return (res.data as any[])
      .filter((p: any) => parseFloat(p.positionAmt) !== 0)
      .map((p: any) => ({
        symbol: p.symbol,
        positionAmt: parseFloat(p.positionAmt),
        entryPrice: parseFloat(p.entryPrice),
        markPrice: parseFloat(p.markPrice),
        unrealizedProfit: parseFloat(p.unRealizedProfit),
        liquidationPrice: parseFloat(p.liquidationPrice),
        leverage: parseInt(p.leverage),
        marginType: p.marginType,
        positionSide: p.positionSide
      }));
  }

  async getIncomePnL(startTime: number, endTime?: number, limit = 1000): Promise<IncomePnL[]> {
    const params: Record<string, unknown> = { incomeType: 'REALIZED_PNL', limit, startTime };
    if (endTime) params.endTime = endTime;
    const res = await this.http.get('/fapi/v1/income', { params: this.sign(params) });
    return (res.data as any[]).map((r: any) => ({
      symbol: r.symbol, incomeType: r.incomeType, income: parseFloat(r.income),
      asset: r.asset, time: r.time, tradeId: r.tradeId
    }));
  }

  async getCommissionPnL(startTime: number, endTime?: number): Promise<IncomePnL[]> {
    const params: Record<string, unknown> = { incomeType: 'COMMISSION', limit: 1000, startTime };
    if (endTime) params.endTime = endTime;
    const res = await this.http.get('/fapi/v1/income', { params: this.sign(params) });
    return (res.data as any[]).map((r: any) => ({
      symbol: r.symbol, incomeType: r.incomeType, income: parseFloat(r.income),
      asset: r.asset, time: r.time, tradeId: r.tradeId
    }));
  }

  async setLeverage(symbol: string, leverage: number): Promise<void> {
    await this.http.post('/fapi/v1/leverage', null, { params: this.sign({ symbol, leverage }) });
  }

  async setMarginType(symbol: string, marginType: 'ISOLATED' | 'CROSSED'): Promise<void> {
    try {
      await this.http.post('/fapi/v1/marginType', null, { params: this.sign({ symbol, marginType }) });
    } catch (e: any) {
      if (e?.response?.data?.code !== -4046) throw e; // ignore "already set"
    }
  }

  async placeMarketOrder(symbol: string, side: 'BUY' | 'SELL', quantity: number, reduceOnly = false): Promise<any> {
    const params: Record<string, unknown> = { symbol, side, type: 'MARKET', quantity: quantity.toFixed(8) };
    if (reduceOnly) params.reduceOnly = 'true';
    const res = await this.http.post('/fapi/v1/order', null, { params: this.sign(params) });
    return res.data;
  }

  async placeStopOrder(symbol: string, side: 'BUY' | 'SELL', quantity: number, stopPrice: number, type: 'STOP_MARKET' | 'TAKE_PROFIT_MARKET'): Promise<any> {
    const res = await this.http.post('/fapi/v1/order', null, {
      params: this.sign({
        symbol, side, type, stopPrice: stopPrice.toFixed(8), quantity: quantity.toFixed(8),
        reduceOnly: 'true', timeInForce: 'GTE_GTC', workingType: 'MARK_PRICE'
      })
    });
    return res.data;
  }

  async cancelAllOrders(symbol: string): Promise<void> {
    await this.http.delete('/fapi/v1/allOpenOrders', { params: this.sign({ symbol }) });
  }

  async closePosition(symbol: string, positionAmt: number): Promise<any> {
    const side = positionAmt > 0 ? 'SELL' : 'BUY';
    return this.placeMarketOrder(symbol, side, Math.abs(positionAmt), true);
  }

  static async getKlines(symbol: string, interval: string, limit = 200, testnet = false): Promise<Kline[]> {
    const res = await axios.get(`${testnet ? TESTNET_BASE : MAINNET_BASE}/fapi/v1/klines`, {
      params: { symbol, interval, limit }, timeout: 10000
    });
    return (res.data as any[][]).map(k => ({
      openTime: k[0], open: parseFloat(k[1]), high: parseFloat(k[2]),
      low: parseFloat(k[3]), close: parseFloat(k[4]), volume: parseFloat(k[5]),
      closeTime: k[6], quoteVolume: parseFloat(k[7]), trades: k[8]
    }));
  }

  static async getAllUsdtFuturesPairs(testnet = false): Promise<string[]> {
    const res = await axios.get(`${testnet ? TESTNET_BASE : MAINNET_BASE}/fapi/v1/exchangeInfo`, { timeout: 10000 });
    return (res.data.symbols as any[])
      .filter((s: any) => s.quoteAsset === 'USDT' && s.status === 'TRADING' && s.contractType === 'PERPETUAL')
      .map((s: any) => s.symbol);
  }

  static async getTicker24h(symbol?: string, testnet = false): Promise<any> {
    const res = await axios.get(`${testnet ? TESTNET_BASE : MAINNET_BASE}/fapi/v1/ticker/24hr`, {
      params: symbol ? { symbol } : {}, timeout: 10000
    });
    return res.data;
  }

  static async getMarkPrice(symbol: string, testnet = false): Promise<number> {
    const res = await axios.get(`${testnet ? TESTNET_BASE : MAINNET_BASE}/fapi/v1/premiumIndex`, {
      params: { symbol }, timeout: 5000
    });
    return parseFloat(res.data.markPrice);
  }
}

// ── BinanceWebSocketManager ───────────────────────────────────────────────────

export class BinanceWebSocketManager extends EventEmitter {
  private connections: Map<string, WebSocket> = new Map();
  private reconnectTimers: Map<string, NodeJS.Timeout> = new Map();
  private testnet: boolean;
  private isShuttingDown = false;

  constructor(testnet = false) {
    super();
    this.testnet = testnet;
  }

  subscribeKlines(symbols: string[], interval: string, key: string): void {
    const streams = symbols.map(s => `${s.toLowerCase()}@kline_${interval}`);
    this.connect(key, streams, (data: any) => {
      if (data.e === 'kline') {
        const k = data.k;
        this.emit('kline', {
          symbol: data.s, interval: k.i,
          open: parseFloat(k.o), high: parseFloat(k.h),
          low: parseFloat(k.l), close: parseFloat(k.c),
          volume: parseFloat(k.v), isClosed: k.x,
          openTime: k.t, closeTime: k.T
        } as KlineWsData);
      }
    });
  }

  subscribeMarkPrice(symbols: string[], key: string): void {
    const streams = symbols.map(s => `${s.toLowerCase()}@markPrice`);
    this.connect(key, streams, (data: any) => {
      this.emit('markPrice', {
        symbol: data.s, markPrice: parseFloat(data.p),
        indexPrice: parseFloat(data.i), fundingRate: parseFloat(data.r)
      });
    });
  }

  private connect(key: string, streams: string[], handler: (data: any) => void): void {
    if (this.connections.has(key)) this.connections.get(key)!.close();
    const base = this.testnet ? WS_TESTNET : WS_BASE;
    const ws = new WebSocket(base + streams.join('/'));

    ws.on('open', () => {
      logger.info(`[WS] Connected: ${key} (${streams.length} streams)`);
      this.emit('connected', key);
    });

    ws.on('message', (raw: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(raw.toString());
        handler(msg.data || msg);
      } catch {}
    });

    ws.on('error', (err: Error) => logger.warn(`[WS] Error on ${key}: ${err.message}`));

    ws.on('close', (code: number) => {
      logger.warn(`[WS] Closed: ${key} (code=${code})`);
      this.connections.delete(key);
      if (!this.isShuttingDown) {
        const timer = setTimeout(() => this.connect(key, streams, handler), 5000 + Math.random() * 3000);
        this.reconnectTimers.set(key, timer);
      }
    });

    this.connections.set(key, ws);
  }

  closeAll(): void {
    this.isShuttingDown = true;
    this.reconnectTimers.forEach(t => clearTimeout(t));
    this.reconnectTimers.clear();
    this.connections.forEach(ws => ws.close());
    this.connections.clear();
  }

  getStatus(): Record<string, string> {
    const states: Record<number, string> = { 0: 'CONNECTING', 1: 'OPEN', 2: 'CLOSING', 3: 'CLOSED' };
    const result: Record<string, string> = {};
    this.connections.forEach((ws, key) => { result[key] = states[ws.readyState] ?? 'UNKNOWN'; });
    return result;
  }
}
