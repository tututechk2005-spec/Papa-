import { BinanceClient } from './binance';
import {
  calcEMA, calcRSI, calcMACD, calcBollinger, calcATR, calcADX,
  calcVWAP, calcSupertrend, calcOBV,
  detectOrderBlocks, detectFVG, detectLiquiditySweep,
  detectSupportResistance, last, Kline
} from './utils';
import { logger } from './utils';

// ── Types ─────────────────────────────────────────────────────────────────────

export type Timeframe = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';

export interface TimeframeAnalysis {
  timeframe: Timeframe;
  trend: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  strength: number;
  ema20: number; ema50: number; ema100: number; ema200: number;
  rsi: number; macdHistogram: number; adx: number;
  supertrend: 'BULLISH' | 'BEARISH'; supertrendValue: number;
  atr: number; vwap: number;
  bbUpper: number; bbMiddle: number; bbLower: number; bbBandwidth: number;
  obvTrend: 'UP' | 'DOWN' | 'FLAT';
  currentClose: number;
}

export interface MarketStructure {
  orderBlocks: { bullish: number[]; bearish: number[] };
  fvg: { bullishFVG: number[]; bearishFVG: number[] };
  liquiditySweep: { type: 'bullish' | 'bearish' | 'none'; level: number };
  supports: number[]; resistances: number[];
}

export interface FullAnalysis {
  symbol: string; analysedAt: Date;
  timeframes: Partial<Record<Timeframe, TimeframeAnalysis>>;
  marketStructure: MarketStructure;
  primaryTrend: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  primaryStrength: number; entryTimeframe: Timeframe;
  currentPrice: number; atr1h: number;
  volume24hRank: number; liquidityScore: number;
}

// ── Internal helpers ──────────────────────────────────────────────────────────

async function fetchAndAnalyse(symbol: string, tf: Timeframe, limit = 200, testnet = false): Promise<TimeframeAnalysis | null> {
  try {
    const klines: Kline[] = await BinanceClient.getKlines(symbol, tf, limit, testnet);
    if (klines.length < 60) return null;
    const closes = klines.map(k => k.close);

    const e20 = last(calcEMA(closes, 20)) ?? 0;
    const e50 = last(calcEMA(closes, 50)) ?? 0;
    const e100 = last(calcEMA(closes, 100)) ?? 0;
    const e200 = last(calcEMA(closes, 200)) ?? 0;
    const rsi = last(calcRSI(closes, 14)) ?? 50;
    const macdRes = calcMACD(closes);
    const macdHist = last(macdRes.histogram) ?? 0;
    const adxRes = calcADX(klines, 14);
    const adx = last(adxRes.adx) ?? 0;
    const pdi = last(adxRes.pdi) ?? 0;
    const mdi = last(adxRes.mdi) ?? 0;
    const atr = last(calcATR(klines, 14)) ?? 0;
    const vwap = last(calcVWAP(klines)) ?? 0;
    const bbRes = calcBollinger(closes);
    const bbUpper = last(bbRes.upper) ?? 0;
    const bbMiddle = last(bbRes.middle) ?? 0;
    const bbLower = last(bbRes.lower) ?? 0;
    const bbBw = last(bbRes.bandwidth) ?? 0;
    const stRes = calcSupertrend(klines, 10, 3);
    const stDir = last(stRes.direction) ?? 1;
    const stVal = last(stRes.trend) ?? 0;
    const obvVals = calcOBV(klines);
    const obvRecent = obvVals.slice(-10);
    const obvChange = obvRecent[obvRecent.length - 1] - obvRecent[0];
    const obvTrend: 'UP' | 'DOWN' | 'FLAT' = obvChange > 0 ? 'UP' : obvChange < 0 ? 'DOWN' : 'FLAT';
    const currentClose = last(closes) ?? 0;

    let bull = 0, bear = 0, total = 11;
    if (currentClose > e20) bull++; else bear++;
    if (currentClose > e50) bull++; else bear++;
    if (e20 > e50) bull++; else bear++;
    if (e50 > e100) bull++; else bear++;
    if (e100 > e200) bull++; else bear++;
    if (rsi > 50) bull++; else bear++;
    if (macdHist > 0) bull++; else bear++;
    if (pdi > mdi) bull++; else bear++;
    if (stDir === 1) bull++; else bear++;
    if (currentClose > vwap) bull++; else bear++;
    if (obvTrend === 'UP') bull++; else if (obvTrend === 'DOWN') bear++; else total--;

    const netBull = bull / total, netBear = bear / total;
    const trend: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = netBull > 0.6 ? 'BULLISH' : netBear > 0.6 ? 'BEARISH' : 'NEUTRAL';

    return {
      timeframe: tf, trend, strength: Math.round(Math.abs(netBull - netBear) * 100),
      ema20: e20, ema50: e50, ema100: e100, ema200: e200,
      rsi, macdHistogram: macdHist, adx, supertrend: stDir === 1 ? 'BULLISH' : 'BEARISH',
      supertrendValue: stVal, atr, vwap, bbUpper, bbMiddle, bbLower, bbBandwidth: bbBw,
      obvTrend, currentClose
    };
  } catch (e) {
    logger.debug(`[Analysis] Failed ${symbol} ${tf}: ${(e as Error).message}`);
    return null;
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function analyseSymbol(symbol: string, testnet = false): Promise<FullAnalysis | null> {
  try {
    const [d1, h4, h1, m15] = await Promise.all([
      fetchAndAnalyse(symbol, '1d', 200, testnet),
      fetchAndAnalyse(symbol, '4h', 200, testnet),
      fetchAndAnalyse(symbol, '1h', 200, testnet),
      fetchAndAnalyse(symbol, '15m', 200, testnet)
    ]);
    if (!d1 || !h4 || !h1) return null;

    const [m5, m1, klines1h, klines4h, vol24h] = await Promise.all([
      fetchAndAnalyse(symbol, '5m', 100, testnet),
      fetchAndAnalyse(symbol, '1m', 60, testnet),
      BinanceClient.getKlines(symbol, '1h', 100, testnet),
      BinanceClient.getKlines(symbol, '4h', 100, testnet),
      BinanceClient.getTicker24h(symbol, testnet).catch(() => null)
    ]);

    const atr1h = last(calcATR(klines1h, 14)) ?? 0;
    const ms4h = klines4h.length >= 10 ? {
      orderBlocks: detectOrderBlocks(klines4h),
      fvg: detectFVG(klines4h),
      liquiditySweep: detectLiquiditySweep(klines4h),
      ...detectSupportResistance(klines4h)
    } : {
      orderBlocks: { bullish: [], bearish: [] },
      fvg: { bullishFVG: [], bearishFVG: [] },
      liquiditySweep: { type: 'none' as const, level: 0 },
      supports: [], resistances: []
    };

    const higherTFs = [d1, h4, h1];
    let bullCount = 0, bearCount = 0;
    for (const tf of higherTFs) {
      if (tf.trend === 'BULLISH') bullCount++; else if (tf.trend === 'BEARISH') bearCount++;
    }
    const primaryTrend = bullCount > bearCount ? 'BULLISH' : bearCount > bullCount ? 'BEARISH' : 'NEUTRAL';
    const primaryStrength = Math.round((Math.max(bullCount, bearCount) / higherTFs.length) * 100);
    const quoteVol = vol24h ? parseFloat(vol24h.quoteVolume ?? '0') : 0;
    const liquidityScore = Math.min(100, Math.log10(quoteVol + 1) * 10);

    const timeframes: Partial<Record<Timeframe, TimeframeAnalysis>> = {};
    timeframes['1d'] = d1; timeframes['4h'] = h4; timeframes['1h'] = h1;
    if (m15) timeframes['15m'] = m15;
    if (m5) timeframes['5m'] = m5;
    if (m1) timeframes['1m'] = m1;

    return {
      symbol, analysedAt: new Date(), timeframes,
      marketStructure: {
        orderBlocks: ms4h.orderBlocks, fvg: ms4h.fvg,
        liquiditySweep: ms4h.liquiditySweep, supports: ms4h.supports, resistances: ms4h.resistances
      },
      primaryTrend, primaryStrength, entryTimeframe: m15 ? '15m' : '1h',
      currentPrice: h1.currentClose, atr1h, volume24hRank: liquidityScore, liquidityScore
    };
  } catch (e) {
    logger.error(`[Analysis] ${symbol}: ${(e as Error).message}`);
    return null;
  }
}
