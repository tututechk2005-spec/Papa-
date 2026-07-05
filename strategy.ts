import { v4 as uuidv4 } from 'uuid';
import { FullAnalysis } from './ai';
import { db } from './database';
import { logger } from './utils';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface TradingSignal {
  uuid: string; symbol: string; direction: 'LONG' | 'SHORT';
  entryPrice: number; stopLoss: number; takeProfit: number;
  riskReward: number; confidence: number; probability: number;
  trendSummary: string; volumeConfirmation: string; marketStructureSummary: string;
  timeframe: string; atr: number; expiresAt: Date;
}

// ── Scoring ───────────────────────────────────────────────────────────────────

function score(analysis: FullAnalysis, direction: 'LONG' | 'SHORT'): number {
  const isLong = direction === 'LONG';
  let s = 0, max = 0;
  const h4 = analysis.timeframes['4h'], h1 = analysis.timeframes['1h'], m15 = analysis.timeframes['15m'];

  if (analysis.primaryTrend === (isLong ? 'BULLISH' : 'BEARISH')) s += 20; max += 20;
  if (h4) {
    if (h4.trend === (isLong ? 'BULLISH' : 'BEARISH')) s += 15;
    if (h4.adx > 25) s += 10;
    if ((isLong ? h4.macdHistogram > 0 : h4.macdHistogram < 0)) s += 8;
    if ((isLong ? (h4.rsi > 50 && h4.rsi < 70) : (h4.rsi < 50 && h4.rsi > 30))) s += 7;
    if (h4.supertrend === (isLong ? 'BULLISH' : 'BEARISH')) s += 8; max += 48;
  }
  if (h1) {
    if (h1.trend === (isLong ? 'BULLISH' : 'BEARISH')) s += 10;
    if ((isLong ? (h1.rsi >= 45 && h1.rsi <= 65) : (h1.rsi <= 55 && h1.rsi >= 35))) s += 5;
    if ((isLong ? h1.macdHistogram > 0 : h1.macdHistogram < 0)) s += 5;
    if (h1.supertrend === (isLong ? 'BULLISH' : 'BEARISH')) s += 5;
    if (h1.obvTrend === (isLong ? 'UP' : 'DOWN')) s += 5; max += 30;
  }
  if (m15) {
    if (m15.trend === (isLong ? 'BULLISH' : 'BEARISH')) s += 8;
    if ((isLong ? m15.rsi > 50 : m15.rsi < 50)) s += 4;
    if (m15.adx > 20) s += 3; max += 15;
  }

  const ms = analysis.marketStructure, cp = analysis.currentPrice;
  if (isLong) {
    if (ms.orderBlocks.bullish.some(ob => ob > cp * 0.98 && ob < cp * 1.02)) s += 5;
    if (ms.fvg.bullishFVG.some(fvg => fvg > cp * 0.98 && fvg < cp)) s += 4;
    if (ms.liquiditySweep.type === 'bullish') s += 6;
    if (ms.supports.some(su => su > cp * 0.97 && su < cp * 1.01)) s += 4;
  } else {
    if (ms.orderBlocks.bearish.some(ob => ob < cp * 1.02 && ob > cp * 0.98)) s += 5;
    if (ms.fvg.bearishFVG.some(fvg => fvg < cp * 1.02 && fvg > cp)) s += 4;
    if (ms.liquiditySweep.type === 'bearish') s += 6;
    if (ms.resistances.some(r => r < cp * 1.03 && r > cp * 0.99)) s += 4;
  }
  max += 19;
  if (analysis.liquidityScore > 60) { s += 5; max += 5; }

  return Math.min(100, Math.round(max > 0 ? (s / max) * 100 : 0));
}

// ── Signal generation ─────────────────────────────────────────────────────────

export function generateSignal(analysis: FullAnalysis, confidenceThreshold = 85): TradingSignal | null {
  if (analysis.liquidityScore < 30) return null;
  const longScore = score(analysis, 'LONG');
  const shortScore = score(analysis, 'SHORT');
  const direction: 'LONG' | 'SHORT' = longScore > shortScore ? 'LONG' : 'SHORT';
  const confidence = Math.max(longScore, shortScore);
  if (confidence < confidenceThreshold || Math.abs(longScore - shortScore) < 10) return null;

  const cp = analysis.currentPrice, atr = analysis.atr1h;
  if (!atr) return null;

  const isLong = direction === 'LONG';
  const slDist = atr * 1.5;
  const stopLoss = isLong ? cp - slDist : cp + slDist;
  const tpMult = (analysis.timeframes['4h']?.strength ?? 50) > 70 ? 3.5 : 2.5;
  let takeProfit = isLong ? cp + slDist * tpMult : cp - slDist * tpMult;

  const ms = analysis.marketStructure;
  if (isLong && ms.resistances.length) {
    const near = ms.resistances.filter(r => r > cp && r < takeProfit);
    if (near.length) takeProfit = Math.min(...near) * 0.998;
  } else if (!isLong && ms.supports.length) {
    const near = ms.supports.filter(s => s < cp && s > takeProfit);
    if (near.length) takeProfit = Math.max(...near) * 1.002;
  }

  const rr = Math.abs(takeProfit - cp) / Math.abs(stopLoss - cp);
  if (rr < 1.5) return null;

  const h4 = analysis.timeframes['4h'], h1 = analysis.timeframes['1h'];
  const trendSummary = `${analysis.primaryTrend} (${analysis.primaryStrength}%) | 4H:${h4?.trend ?? '?'} 1H:${h1?.trend ?? '?'}`;
  const volumeConfirmation = analysis.liquidityScore > 70 ? 'High volume' : analysis.liquidityScore > 40 ? 'Moderate volume' : 'Low volume';
  const ms_str = ms.liquiditySweep.type !== 'none' ? `Liquidity sweep (${ms.liquiditySweep.type})` : 'No sweep';

  const signal: TradingSignal = {
    uuid: uuidv4(), symbol: analysis.symbol, direction,
    entryPrice: cp, stopLoss, takeProfit,
    riskReward: Math.round(rr * 100) / 100,
    confidence, probability: Math.round(confidence * 0.85),
    trendSummary, volumeConfirmation,
    marketStructureSummary: ms_str,
    timeframe: analysis.entryTimeframe,
    atr, expiresAt: new Date(Date.now() + 4 * 60 * 60 * 1000)
  };

  try {
    db.insertSignal({
      signal_uuid: signal.uuid, symbol: signal.symbol, direction: signal.direction,
      entry_price: signal.entryPrice, stop_loss: signal.stopLoss, take_profit: signal.takeProfit,
      risk_reward: signal.riskReward, confidence: signal.confidence, probability: signal.probability,
      trend_summary: signal.trendSummary, volume_confirmation: signal.volumeConfirmation,
      market_structure: signal.marketStructureSummary, timeframe: signal.timeframe,
      status: 'PENDING', expires_at: signal.expiresAt.toISOString()
    });
  } catch (e) {
    logger.warn(`[Signal] Failed to save signal: ${(e as Error).message}`);
  }

  return signal;
}

// ── Formatting ────────────────────────────────────────────────────────────────

const p = (n: number) => n < 1 ? n.toFixed(6) : n < 100 ? n.toFixed(4) : n.toFixed(2);

export function formatSignalMessage(signal: TradingSignal): string {
  const dir = signal.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
  return (
    `*${signal.symbol}* — ${dir}\n\n` +
    `📍 Entry:  \`${p(signal.entryPrice)}\`\n` +
    `🛑 SL:     \`${p(signal.stopLoss)}\`\n` +
    `🎯 TP:     \`${p(signal.takeProfit)}\`\n\n` +
    `📊 RR:     \`${signal.riskReward}:1\`\n` +
    `🎯 Conf:   \`${signal.confidence}%\`\n` +
    `📈 Prob:   \`${signal.probability}%\`\n\n` +
    `🔍 Trend:  \`${signal.trendSummary}\`\n` +
    `💧 Vol:    \`${signal.volumeConfirmation}\`\n` +
    `🏗 Struct: \`${signal.marketStructureSummary}\`\n` +
    `⏱ TF:     \`${signal.timeframe}\`\n` +
    `🆔 \`${signal.uuid.slice(0, 8)}\``
  );
}
