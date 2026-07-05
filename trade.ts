import { Telegraf } from 'telegraf';
import { BinanceClient } from './binance';
import { decrypt } from './config';
import { db, User } from './database';
import { TradingSignal } from './strategy';
import { analyseSymbol } from './ai';
import { calcATR } from './utils';
import { logger } from './utils';

// ── Risk management helpers ───────────────────────────────────────────────────

export function calcPositionSize(
  balance: number, riskPct: number, entryPrice: number, stopLoss: number, leverage: number
): { quantity: number; riskAmount: number; notional: number } {
  const riskAmount = (balance * riskPct) / 100;
  const slDistance = Math.abs(entryPrice - stopLoss);
  const quantity = (riskAmount / slDistance) * leverage;
  return { quantity, riskAmount, notional: quantity * entryPrice / leverage };
}

export async function canOpenTrade(
  user: User, balance: number
): Promise<{ allowed: boolean; reason?: string }> {
  const openTrades = db.getOpenTrades(user.telegram_id);
  if (openTrades.length >= user.max_open_trades)
    return { allowed: false, reason: `Max open trades (${user.max_open_trades}) reached` };
  const todayLoss = db.getTodayLoss(user.id);
  const pct = (Math.abs(todayLoss) / balance) * 100;
  if (pct >= user.daily_loss_limit)
    return { allowed: false, reason: `Daily loss limit (${user.daily_loss_limit}%) reached — ${pct.toFixed(2)}% lost today` };
  return { allowed: true };
}

export function calcTrailingStop(
  dir: 'LONG' | 'SHORT', entry: number, current: number, originalSL: number, atr: number, mult = 1.5
): number {
  const trail = atr * mult;
  if (dir === 'LONG') {
    if (current < entry * 1.005) return originalSL;
    return Math.max(originalSL, current - trail);
  } else {
    if (current > entry * 0.995) return originalSL;
    return Math.min(originalSL, current + trail);
  }
}

export function shouldClose(
  dir: 'LONG' | 'SHORT', current: number, sl: number, tp: number, reversalScore: number
): { close: boolean; reason: string } {
  const isLong = dir === 'LONG';
  if (isLong && current <= sl) return { close: true, reason: 'Stop loss hit' };
  if (!isLong && current >= sl) return { close: true, reason: 'Stop loss hit' };
  if (isLong && current >= tp) return { close: true, reason: 'Take profit hit' };
  if (!isLong && current <= tp) return { close: true, reason: 'Take profit hit' };
  if (reversalScore > 75) return { close: true, reason: 'High reversal probability' };
  return { close: false, reason: '' };
}

export function calcReversalScore(
  dir: 'LONG' | 'SHORT', current: number, entry: number, rsi: number, macdHist: number
): number {
  let score = 0;
  const isLong = dir === 'LONG';
  if (isLong) {
    if (rsi > 75) score += 30; else if (rsi > 70) score += 15;
    if (macdHist < 0) score += 25;
  } else {
    if (rsi < 25) score += 30; else if (rsi < 30) score += 15;
    if (macdHist > 0) score += 25;
  }
  const pnlPct = isLong ? ((current - entry) / entry) * 100 : ((entry - current) / entry) * 100;
  if (pnlPct < -1) score += 20;
  return Math.min(100, score);
}

export function calcPnL(
  dir: 'LONG' | 'SHORT', entry: number, current: number, qty: number
): { pnl: number; pnlPct: number } {
  const isLong = dir === 'LONG';
  const pnl = isLong ? (current - entry) * qty : (entry - current) * qty;
  const pnlPct = isLong ? ((current - entry) / entry) * 100 : ((entry - current) / entry) * 100;
  return { pnl, pnlPct };
}

// ── Auto trader ───────────────────────────────────────────────────────────────

const activeMonitors = new Map<number, NodeJS.Timeout>();
const p = (n: number) => n < 1 ? n.toFixed(6) : n < 100 ? n.toFixed(4) : n.toFixed(2);

function makeClient(user: User): BinanceClient | null {
  if (!user.api_key_enc || !user.api_secret_enc) return null;
  try {
    return new BinanceClient(decrypt(user.api_key_enc), decrypt(user.api_secret_enc), user.testnet === 1);
  } catch { return null; }
}

export async function executeSignal(signal: TradingSignal, user: User, bot: Telegraf): Promise<void> {
  const client = makeClient(user);
  if (!client) return;
  try {
    const account = await client.getAccountInfo();
    const check = await canOpenTrade(user, account.availableBalance);
    if (!check.allowed) {
      await bot.telegram.sendMessage(user.telegram_id, `⛔ Cannot open trade: ${check.reason}`);
      return;
    }
    await client.setMarginType(signal.symbol, 'ISOLATED');
    await client.setLeverage(signal.symbol, user.leverage);
    const pos = calcPositionSize(account.availableBalance, user.risk_per_trade, signal.entryPrice, signal.stopLoss, user.leverage);
    const side = signal.direction === 'LONG' ? 'BUY' : 'SELL';
    const order = await client.placeMarketOrder(signal.symbol, side, pos.quantity);
    const fillPrice = parseFloat(order.avgPrice || order.price || String(signal.entryPrice));

    const tradeId = db.insertTrade({
      user_id: user.id, telegram_id: user.telegram_id, order_id: String(order.orderId),
      client_order_id: order.clientOrderId, symbol: signal.symbol, direction: signal.direction,
      entry_price: fillPrice, current_price: fillPrice, quantity: pos.quantity, leverage: user.leverage,
      stop_loss: signal.stopLoss, take_profit: signal.takeProfit, status: 'OPEN',
      pnl: 0, pnl_pct: 0, risk_reward: signal.riskReward, confidence: signal.confidence,
      signal_id: signal.uuid, close_reason: null
    });

    try {
      const slSide = signal.direction === 'LONG' ? 'SELL' : 'BUY';
      await client.placeStopOrder(signal.symbol, slSide, pos.quantity, signal.stopLoss, 'STOP_MARKET');
      await client.placeStopOrder(signal.symbol, slSide, pos.quantity, signal.takeProfit, 'TAKE_PROFIT_MARKET');
    } catch (e) { logger.warn(`[AutoTrade] SL/TP orders failed: ${(e as Error).message}`); }

    db.dbLog('info', 'AUTO_TRADE', `Opened ${signal.symbol} ${signal.direction}`, { tradeId, qty: pos.quantity, fillPrice });

    await bot.telegram.sendMessage(user.telegram_id,
      `✅ *Trade Opened*\n\n` +
      `📊 ${signal.symbol} ${signal.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT'}\n` +
      `📍 Entry: \`${p(fillPrice)}\`\n🛑 SL: \`${p(signal.stopLoss)}\`\n🎯 TP: \`${p(signal.takeProfit)}\`\n` +
      `📦 Qty: \`${pos.quantity.toFixed(4)}\` | ⚡ ${user.leverage}x | 💵 Risk: \`$${pos.riskAmount.toFixed(2)}\`\n🆔 \`${tradeId}\``,
      { parse_mode: 'Markdown' }
    );

    startMonitor(tradeId, user, client, bot);
  } catch (e) {
    const msg = (e as Error).message;
    logger.error(`[AutoTrade] executeSignal failed: ${msg}`);
    await bot.telegram.sendMessage(user.telegram_id, `❌ Trade failed: ${msg}`).catch(() => {});
  }
}

function startMonitor(tradeId: number, user: User, client: BinanceClient, bot: Telegraf): void {
  if (activeMonitors.has(tradeId)) return;
  const interval = setInterval(async () => {
    try {
      const trade = db.getOpenTrades(user.telegram_id).find(t => t.id === tradeId);
      if (!trade) { clearInterval(interval); activeMonitors.delete(tradeId); return; }
      if (!trade.entry_price || !trade.stop_loss || !trade.take_profit || !trade.quantity) return;

      const positions = await client.getOpenPositions();
      const pos = positions.find(pos => pos.symbol === trade.symbol);

      if (!pos || Math.abs(pos.positionAmt) < 0.0001) {
        const currentPrice = await BinanceClient.getMarkPrice(trade.symbol, user.testnet === 1);
        const { pnl, pnlPct } = calcPnL(trade.direction, trade.entry_price, currentPrice, trade.quantity);
        db.closeTrade(tradeId, pnl, pnlPct, 'SL/TP hit or external close', currentPrice);
        if (pnl < 0) db.recordDailyLoss(user.id, Math.abs(pnl));
        await bot.telegram.sendMessage(user.telegram_id,
          `📋 *Trade Closed*\n📊 ${trade.symbol} ${trade.direction}\n` +
          `${pnl >= 0 ? '✅' : '❌'} PnL: \`${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)} (${pnlPct.toFixed(2)}%)\``,
          { parse_mode: 'Markdown' }
        );
        clearInterval(interval); activeMonitors.delete(tradeId); return;
      }

      const currentPrice = pos.markPrice;
      const { pnl, pnlPct } = calcPnL(trade.direction, trade.entry_price, currentPrice, trade.quantity);
      db.updateTradePrice(tradeId, currentPrice, pnl, pnlPct);

      const klines = await BinanceClient.getKlines(trade.symbol, '1h', 30, user.testnet === 1);
      const atr = klines.length > 14 ? (calcATR(klines, 14).slice(-1)[0] ?? 0) : 0;
      if (atr > 0) {
        const newSL = calcTrailingStop(trade.direction, trade.entry_price, currentPrice, trade.stop_loss, atr);
        if (newSL !== trade.stop_loss) db.updateTradeSL(tradeId, newSL);
      }

      const h1 = await analyseSymbol(trade.symbol, user.testnet === 1);
      const rsi = h1?.timeframes['1h']?.rsi ?? 50;
      const macdHist = h1?.timeframes['1h']?.macdHistogram ?? 0;
      const revScore = calcReversalScore(trade.direction, currentPrice, trade.entry_price, rsi, macdHist);
      const closeCheck = shouldClose(trade.direction, currentPrice, trade.stop_loss, trade.take_profit, revScore);

      if (closeCheck.close) {
        await client.cancelAllOrders(trade.symbol);
        await client.closePosition(trade.symbol, pos.positionAmt);
        db.closeTrade(tradeId, pnl, pnlPct, closeCheck.reason, currentPrice);
        if (pnl < 0) db.recordDailyLoss(user.id, Math.abs(pnl));
        await bot.telegram.sendMessage(user.telegram_id,
          `📋 *Trade Closed — ${closeCheck.reason}*\n📊 ${trade.symbol} ${trade.direction}\n` +
          `${pnl >= 0 ? '✅' : '❌'} PnL: \`${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)} (${pnlPct.toFixed(2)}%)\``,
          { parse_mode: 'Markdown' }
        );
        clearInterval(interval); activeMonitors.delete(tradeId);
      }
    } catch (e) { logger.error(`[Monitor] Trade ${tradeId}: ${(e as Error).message}`); }
  }, 30_000);
  activeMonitors.set(tradeId, interval);
}

export function restoreTradeMonitors(bot: Telegraf): void {
  const users = db.getAllUsers().filter(u => u.auto_trade === 1 && u.api_key_enc);
  for (const user of users) {
    const client = makeClient(user);
    if (!client) continue;
    for (const trade of db.getOpenTrades(user.telegram_id)) {
      logger.info(`[AutoTrade] Restoring monitor: trade ${trade.id} (${trade.symbol})`);
      startMonitor(trade.id, user, client, bot);
    }
  }
}
