import { Telegraf } from 'telegraf';
import { BinanceClient } from './binance';
import { encrypt, decrypt, maskKey } from './config';
import { db, User } from './database';
import { analyseSymbol } from './ai';
import { generateSignal, formatSignalMessage } from './strategy';
import { MarketScanner } from './market';
import { logger } from './utils';

const pendingApiInput = new Map<string, { step: 'apiKey' | 'apiSecret'; apiKey?: string }>();
const p = (n: number) => n < 1 ? n.toFixed(6) : n < 100 ? n.toFixed(4) : n.toFixed(2);

// ─── PnL helpers ──────────────────────────────────────────────────────────────

function buildPnLBar(pnl: number, maxAbsPnl: number, width = 10): string {
  if (maxAbsPnl === 0) return '▱'.repeat(width);
  const filled = Math.round((Math.abs(pnl) / maxAbsPnl) * width);
  const bar = (pnl >= 0 ? '█' : '▒').repeat(Math.min(filled, width));
  return bar.padEnd(width, '▱');
}

async function getLivePnLFromBinance(user: User): Promise<{
  unrealizedPnl: number; openPositions: number; balance: number; available: number;
} | null> {
  if (!user.api_key_enc || !user.api_secret_enc) return null;
  try {
    const client = new BinanceClient(decrypt(user.api_key_enc), decrypt(user.api_secret_enc), user.testnet === 1);
    const account = await client.getAccountInfo();
    const positions = await client.getOpenPositions();
    return {
      unrealizedPnl: account.totalUnrealizedProfit,
      openPositions: positions.length,
      balance: account.totalWalletBalance,
      available: account.availableBalance
    };
  } catch { return null; }
}

async function getHistoricalPnLFromBinance(user: User, startMs: number): Promise<{
  realizedPnl: number; commission: number; netPnl: number; tradeCount: number;
  bySymbol: { symbol: string; pnl: number }[];
} | null> {
  if (!user.api_key_enc || !user.api_secret_enc) return null;
  try {
    const client = new BinanceClient(decrypt(user.api_key_enc), decrypt(user.api_secret_enc), user.testnet === 1);
    const income = await client.getIncomePnL(startMs, undefined, 1000);
    const commissions = await client.getCommissionPnL(startMs);
    const realizedPnl = income.reduce((a, b) => a + b.income, 0);
    const commission = commissions.reduce((a, b) => a + b.income, 0);
    const bySymbolMap = new Map<string, number>();
    for (const i of income) {
      bySymbolMap.set(i.symbol, (bySymbolMap.get(i.symbol) ?? 0) + i.income);
    }
    const bySymbol = Array.from(bySymbolMap.entries())
      .map(([symbol, pnl]) => ({ symbol, pnl }))
      .sort((a, b) => Math.abs(b.pnl) - Math.abs(a.pnl))
      .slice(0, 5);
    return { realizedPnl, commission, netPnl: realizedPnl + commission, tradeCount: income.length, bySymbol };
  } catch { return null; }
}

// ─── Command registration ─────────────────────────────────────────────────────

export function registerUserCommands(bot: Telegraf, scanner: MarketScanner): void {

  bot.command('start', async (ctx) => {
    const user = (ctx as any).dbUser as User;
    await ctx.reply(
      `🤖 *Binance Futures AI Trading Bot*${user.role === 'admin' ? ' 👑' : ''}\n\n` +
      `Welcome, ${ctx.from?.first_name ?? 'trader'}!\n\n` +
      `*Commands:*\n` +
      `/connect — Connect Binance API keys\n` +
      `/account — Account balance & positions\n` +
      `/pnl — 📊 Live PnL (daily / weekly / monthly)\n` +
      `/trades — Open trades\n` +
      `/history — Trade history\n` +
      `/signals — Latest signals\n` +
      `/scan — Top market opportunities\n` +
      `/analyse <PAIR> — Deep pair analysis\n` +
      `/autotrade — Toggle auto-trading\n` +
      `/settings — View all settings\n` +
      `/status — Bot & scanner status\n` +
      `/help — Full command list`,
      { parse_mode: 'Markdown' }
    );
  });

  bot.command('help', async (ctx) => {
    await ctx.reply(
      `📖 *Full Command List:*\n\n` +
      `*Account*\n/connect — Add Binance API keys\n/disconnect — Remove API keys\n/account — Balance & positions\n/pnl — Live PnL\n\n` +
      `*Trading*\n/autotrade — Toggle auto-trading\n/trades — Open trades\n/history — Closed trades\n\n` +
      `*Analysis*\n/signals — Recent signals\n/scan — Top opportunities\n/analyse <PAIR> — Deep analysis\n\n` +
      `*Settings*\n/settings — View settings\n/leverage <1-125> — Set leverage\n/risk <0.1-5> — Set risk %\n/threshold <50-99> — Signal confidence\n\n` +
      `*Info*\n/status — Bot status`,
      { parse_mode: 'Markdown' }
    );
  });

  bot.command('connect', async (ctx) => {
    const telegramId = String(ctx.from!.id);
    pendingApiInput.set(telegramId, { step: 'apiKey' });
    await ctx.reply(
      `🔑 *Connect Binance API*\n\n*Step 1/2:* Send your API Key\n\n⚠️ Enable Futures trading permission.\nNever share these keys.\nYour keys are AES-256 encrypted.`,
      { parse_mode: 'Markdown' }
    );
  });

  bot.command('disconnect', async (ctx) => {
    const telegramId = String(ctx.from!.id);
    db.clearUserApiKeys(telegramId);
    await ctx.reply('✅ API keys removed. Auto-trading disabled.');
  });

  bot.command('account', async (ctx) => {
    const user = (ctx as any).dbUser as User;
    if (!user.api_key_enc) return ctx.reply('❌ No API keys. Use /connect first.');
    await ctx.reply('⏳ Fetching account data...');
    try {
      const client = new BinanceClient(decrypt(user.api_key_enc), decrypt(user.api_secret_enc!), user.testnet === 1);
      const [account, positions] = await Promise.all([client.getAccountInfo(), client.getOpenPositions()]);
      const pnlSign = account.totalUnrealizedProfit >= 0 ? '+' : '';
      let msg = `💰 *Account Summary*\n\n` +
        `💵 Balance: \`$${account.totalWalletBalance.toFixed(2)}\`\n` +
        `📊 Margin: \`$${account.totalMarginBalance.toFixed(2)}\`\n` +
        `🆓 Available: \`$${account.availableBalance.toFixed(2)}\`\n` +
        `📈 Unrealized PnL: \`${pnlSign}$${account.totalUnrealizedProfit.toFixed(2)}\`\n\n`;
      if (positions.length) {
        msg += `*Open Positions (${positions.length}):*\n`;
        for (const pos of positions.slice(0, 10)) {
          const sign = pos.unrealizedProfit >= 0 ? '+' : '';
          msg += `${pos.unrealizedProfit >= 0 ? '🟢' : '🔴'} \`${pos.symbol}\` ${pos.leverage}x | \`${sign}$${pos.unrealizedProfit.toFixed(2)}\`\n`;
        }
      } else {
        msg += `_No open positions._`;
      }
      await ctx.reply(msg, { parse_mode: 'Markdown' });
    } catch (e) {
      await ctx.reply(`❌ Error: ${(e as Error).message}`);
    }
  });

  bot.command('pnl', async (ctx) => {
    const user = (ctx as any).dbUser as User;
    if (!user.api_key_enc) return ctx.reply('❌ No API keys. Use /connect first.');
    await ctx.reply('📊 *Fetching PnL from Binance...*', { parse_mode: 'Markdown' });
    try {
      const now = Date.now();
      const dayStart = now - 24 * 60 * 60 * 1000;
      const weekStart = now - 7 * 24 * 60 * 60 * 1000;
      const monthStart = now - 30 * 24 * 60 * 60 * 1000;
      const [live, daily, weekly, monthly] = await Promise.all([
        getLivePnLFromBinance(user),
        getHistoricalPnLFromBinance(user, dayStart),
        getHistoricalPnLFromBinance(user, weekStart),
        getHistoricalPnLFromBinance(user, monthStart)
      ]);
      const sign = (n: number) => n >= 0 ? '+' : '';
      let msg = `📊 *Live PnL Dashboard*\n\n`;
      if (live) {
        msg += `💵 Balance: \`$${live.balance.toFixed(2)}\`\n`;
        msg += `📈 Unrealized: \`${sign(live.unrealizedPnl)}$${live.unrealizedPnl.toFixed(2)}\`\n`;
        msg += `🔓 Available: \`$${live.available.toFixed(2)}\`\n`;
        msg += `📂 Positions: \`${live.openPositions}\`\n\n`;
      }
      const row = (label: string, d: typeof daily) =>
        d ? `${label}: \`${sign(d.netPnl)}$${d.netPnl.toFixed(2)}\` (${d.tradeCount} trades)\n` : `${label}: _N/A_\n`;
      msg += `*Realized PnL:*\n`;
      msg += row('📅 Today', daily);
      msg += row('📆 Week', weekly);
      msg += row('🗓 Month', monthly);
      if (monthly?.bySymbol.length) {
        msg += `\n*Top Symbols (30d):*\n`;
        const maxAbs = Math.max(...monthly.bySymbol.map(s => Math.abs(s.pnl)));
        for (const s of monthly.bySymbol) {
          const bar = buildPnLBar(s.pnl, maxAbs, 8);
          msg += `\`${s.symbol.padEnd(10)}\` ${bar} \`${sign(s.pnl)}$${s.pnl.toFixed(2)}\`\n`;
        }
      }
      await ctx.reply(msg, { parse_mode: 'Markdown' });
    } catch (e) {
      await ctx.reply(`❌ Error fetching PnL: ${(e as Error).message}`);
    }
  });

  bot.command('autotrade', async (ctx) => {
    const user = (ctx as any).dbUser as User;
    if (!user.api_key_enc) return ctx.reply('❌ Connect API keys first with /connect.');
    const newVal = user.auto_trade ? 0 : 1;
    db.updateUserSettings(String(ctx.from!.id), { auto_trade: newVal });
    await ctx.reply(newVal ? '🤖 Auto-trading *ENABLED*.' : '⏸ Auto-trading *DISABLED*.', { parse_mode: 'Markdown' });
  });

  bot.command('trades', async (ctx) => {
    const user = (ctx as any).dbUser as User;
    const trades = db.getOpenTrades(String(ctx.from!.id));
    if (!trades.length) return ctx.reply('📭 No open trades.');
    let msg = `📊 *Open Trades (${trades.length}):*\n\n`;
    for (const t of trades) {
      const pnlSign = (t.pnl ?? 0) >= 0 ? '+' : '';
      msg += `${t.direction === 'LONG' ? '🟢' : '🔴'} \`${t.symbol}\` ${t.leverage}x\n`;
      msg += `  Entry: \`${p(t.entry_price ?? 0)}\` | Price: \`${p(t.current_price ?? 0)}\`\n`;
      msg += `  PnL: \`${pnlSign}$${(t.pnl ?? 0).toFixed(2)} (${(t.pnl_pct ?? 0).toFixed(2)}%)\`\n`;
      msg += `  SL: \`${p(t.stop_loss ?? 0)}\` | TP: \`${p(t.take_profit ?? 0)}\`\n\n`;
    }
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  bot.command('history', async (ctx) => {
    const trades = db.getClosedTrades(String(ctx.from!.id), 20);
    if (!trades.length) return ctx.reply('📭 No trade history.');
    const stats = db.getPnLStats(String(ctx.from!.id));
    let msg = `📜 *Trade History*\n\n`;
    msg += `📊 Total: \`${stats.tradeCount}\` | Win rate: \`${stats.winRate.toFixed(1)}%\`\n`;
    msg += `💰 Total PnL: \`${stats.totalPnl >= 0 ? '+' : ''}$${stats.totalPnl.toFixed(2)}\`\n\n`;
    for (const t of trades.slice(0, 15)) {
      const sign = (t.pnl ?? 0) >= 0 ? '✅ +' : '❌ ';
      msg += `${t.direction === 'LONG' ? '🟢' : '🔴'} \`${t.symbol}\` — ${sign}$${(t.pnl ?? 0).toFixed(2)}\n`;
    }
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  bot.command('signals', async (ctx) => {
    const signals = db.getRecentSignals(10);
    if (!signals.length) return ctx.reply('📭 No signals yet. Scanner is running.');
    let msg = `📡 *Recent Signals (${signals.length}):*\n\n`;
    for (const s of signals) {
      msg += `${s.direction === 'LONG' ? '🟢' : '🔴'} \`${s.symbol}\` *${s.direction}* | ${s.confidence}% conf | RR:${s.risk_reward}:1\n`;
      msg += `  Entry: \`${p(s.entry_price)}\` | SL: \`${p(s.stop_loss)}\` | TP: \`${p(s.take_profit)}\`\n`;
      msg += `  _${new Date(s.created_at).toUTCString()}_\n\n`;
    }
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  bot.command('scan', async (ctx) => {
    const top = scanner.getTopOpportunities(10);
    if (!top.length) return ctx.reply('🔍 No scan results yet. Scanner is warming up...');
    let msg = `🔍 *Top Opportunities:*\n\n`;
    for (const { symbol, analysis } of top) {
      const emoji = analysis.primaryTrend === 'BULLISH' ? '🟢' : analysis.primaryTrend === 'BEARISH' ? '🔴' : '⚪';
      const h1 = analysis.timeframes['1h'];
      msg += `${emoji} \`${symbol}\` — ${analysis.primaryTrend} (${analysis.primaryStrength}%)\n`;
      msg += `  RSI: \`${h1?.rsi.toFixed(1) ?? '?'}\` | Liq: \`${analysis.liquidityScore.toFixed(0)}\`\n\n`;
    }
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  bot.command('analyse', async (ctx) => {
    const args = ctx.message.text.split(' ');
    const symbol = (args[1] ?? '').toUpperCase().trim();
    if (!symbol) return ctx.reply('Usage: /analyse BTCUSDT');
    await ctx.reply(`🔍 Analysing \`${symbol}\`...`, { parse_mode: 'Markdown' });
    try {
      const analysis = await analyseSymbol(symbol, false);
      if (!analysis) return ctx.reply(`❌ Could not analyse \`${symbol}\`. Check the symbol name.`, { parse_mode: 'Markdown' });
      const signal = generateSignal(analysis, 70);
      const h4 = analysis.timeframes['4h'], h1 = analysis.timeframes['1h'];
      let msg = `🔬 *Analysis: ${symbol}*\n\n`;
      msg += `📊 Trend: \`${analysis.primaryTrend}\` (${analysis.primaryStrength}%)\n`;
      msg += `💵 Price: \`${p(analysis.currentPrice)}\`\n\n`;
      if (h4) msg += `*4H:* ${h4.trend} | RSI: \`${h4.rsi.toFixed(1)}\` | ADX: \`${h4.adx.toFixed(1)}\`\n`;
      if (h1) msg += `*1H:* ${h1.trend} | RSI: \`${h1.rsi.toFixed(1)}\` | ADX: \`${h1.adx.toFixed(1)}\`\n`;
      msg += `\n📊 Liquidity: \`${analysis.liquidityScore.toFixed(0)}/100\`\n`;
      if (signal) {
        msg += `\n📡 *Signal Detected:*\n${formatSignalMessage(signal)}`;
      } else {
        msg += `\n⏸ *No signal at current confidence threshold.*`;
      }
      await ctx.reply(msg, { parse_mode: 'Markdown' });
    } catch (e) {
      await ctx.reply(`❌ Analysis failed: ${(e as Error).message}`);
    }
  });

  bot.command('settings', async (ctx) => {
    const user = (ctx as any).dbUser as User;
    await ctx.reply(
      `⚙️ *Your Settings:*\n\n` +
      `🔑 API: \`${user.api_key_enc ? '✅ Connected' : '❌ Not set'}\`\n` +
      `🤖 Auto-trade: \`${user.auto_trade ? 'ON' : 'OFF'}\`\n` +
      `⚡ Leverage: \`${user.leverage}x\`\n` +
      `💰 Risk/trade: \`${user.risk_per_trade}%\`\n` +
      `📊 Max trades: \`${user.max_open_trades}\`\n` +
      `📉 Daily loss limit: \`${user.daily_loss_limit}%\`\n` +
      `🎯 Confidence: \`${user.confidence_threshold}%\`\n` +
      `🔬 Testnet: \`${user.testnet ? 'ON' : 'OFF'}\`\n\n` +
      `Change with: /leverage /risk /threshold`,
      { parse_mode: 'Markdown' }
    );
  });

  bot.command('leverage', async (ctx) => {
    const val = parseInt(ctx.message.text.split(' ')[1]);
    if (!val || val < 1 || val > 125) return ctx.reply('Usage: /leverage <1-125>');
    db.updateUserSettings(String(ctx.from!.id), { leverage: val });
    await ctx.reply(`✅ Leverage set to ${val}x`);
  });

  bot.command('risk', async (ctx) => {
    const val = parseFloat(ctx.message.text.split(' ')[1]);
    if (!val || val < 0.1 || val > 5) return ctx.reply('Usage: /risk <0.1-5>');
    db.updateUserSettings(String(ctx.from!.id), { risk_per_trade: val });
    await ctx.reply(`✅ Risk per trade: ${val}%`);
  });

  bot.command('threshold', async (ctx) => {
    const val = parseInt(ctx.message.text.split(' ')[1]);
    if (!val || val < 50 || val > 99) return ctx.reply('Usage: /threshold <50-99>');
    db.updateUserSettings(String(ctx.from!.id), { confidence_threshold: val });
    await ctx.reply(`✅ Confidence threshold: ${val}%`);
  });

  bot.command('status', async (ctx) => {
    const wsStatus = scanner.getWsStatus();
    const wsOpen = Object.values(wsStatus).filter(s => s === 'OPEN').length;
    await ctx.reply(
      `📡 *Bot Status:*\n\n` +
      `🔗 WebSocket:  \`${wsOpen}/${Object.keys(wsStatus).length} connected\`\n` +
      `👁 Watching:  \`${scanner.getPairCount()} pairs\`\n` +
      `⏱ Scan:       \`Every 60 seconds\`\n` +
      `📊 Open Trades:\`${db.getOpenTrades().length}\`\n` +
      `🕐 Time: \`${new Date().toUTCString()}\``,
      { parse_mode: 'Markdown' }
    );
  });

  // ─── Text handler (API key flow) ───────────────────────────────────────────

  bot.on('text', async (ctx) => {
    const telegramId = String(ctx.from!.id);
    const pending = pendingApiInput.get(telegramId);
    if (!pending) return;
    const text = ctx.message.text.trim();
    if (pending.step === 'apiKey') {
      pendingApiInput.set(telegramId, { step: 'apiSecret', apiKey: text });
      try { await ctx.deleteMessage(); } catch {}
      await ctx.reply(`✅ API Key received.\n\n*Step 2/2:* Send your API Secret`, { parse_mode: 'Markdown' });
    } else if (pending.step === 'apiSecret') {
      const apiKey = pending.apiKey!;
      pendingApiInput.delete(telegramId);
      try { await ctx.deleteMessage(); } catch {}
      try {
        await ctx.reply('🔐 Verifying...');
        const ok = await new BinanceClient(apiKey, text, false).ping();
        if (!ok) throw new Error('Ping failed — check API key and Futures permission');
        db.setUserApiKeys(telegramId, encrypt(apiKey), encrypt(text));
        logger.info(`[Auth] ${telegramId} connected API (${maskKey(apiKey)})`);
        await ctx.reply(
          `✅ *Binance API Connected!*\n\n🔑 Key: \`${maskKey(apiKey)}\`\n🔐 AES-256 encrypted\n\nUse /autotrade to enable auto-trading.`,
          { parse_mode: 'Markdown' }
        );
      } catch (e) {
        await ctx.reply(`❌ Connection failed: ${(e as Error).message}\n\nTry /connect again.`);
      }
    }
  });
}
