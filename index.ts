import 'dotenv/config';
import { logger } from './utils';
import { getDb, db } from './database';
import { MarketScanner } from './market';
import { createBot } from './bot';
import { executeSignal, restoreTradeMonitors } from './trade';
import { formatSignalMessage, TradingSignal } from './strategy';
import { validateEnv } from './config';

async function main(): Promise<void> {
  logger.info('=============================================');
  logger.info(' Binance Futures AI Trading Bot v1.1');
  logger.info(' Scan interval: 60 seconds');
  logger.info('=============================================');

  validateEnv();
  getDb();
  logger.info('[Boot] Database ready');

  const scanner = new MarketScanner(false, 85);
  const bot = createBot(scanner);

  // ── Signal broadcast + auto-trade ─────────────────────────────────────────
  scanner.on('signal', async (signal: TradingSignal) => {
    logger.info(`[Signal] ${signal.symbol} ${signal.direction} conf=${signal.confidence}%`);
    const users = db.getAllUsers().filter(u => u.is_active);

    for (const user of users) {
      try {
        await bot.telegram.sendMessage(
          user.telegram_id,
          `📡 *New Signal*\n\n${formatSignalMessage(signal)}`,
          { parse_mode: 'Markdown' }
        );
        if (user.auto_trade && user.api_key_enc && signal.confidence >= user.confidence_threshold) {
          await executeSignal(signal, user, bot);
        }
      } catch {}
      await new Promise(r => setTimeout(r, 50));
    }

    // Admin copy
    try {
      await bot.telegram.sendMessage(
        process.env.ADMIN_CHAT_ID!,
        `📡 *[ADMIN] Signal*: ${signal.symbol} ${signal.direction} conf=${signal.confidence}% RR=${signal.riskReward}`,
        { parse_mode: 'Markdown' }
      );
    } catch {}
  });

  // ── Telegram command list ──────────────────────────────────────────────────
  await bot.telegram.setMyCommands([
    { command: 'start', description: 'Start the bot' },
    { command: 'connect', description: 'Connect Binance API keys' },
    { command: 'disconnect', description: 'Remove API keys' },
    { command: 'account', description: 'Account balance & positions' },
    { command: 'pnl', description: '📊 Live PnL — daily / weekly / monthly' },
    { command: 'autotrade', description: 'Toggle auto-trading on/off' },
    { command: 'trades', description: 'Open trades' },
    { command: 'history', description: 'Closed trade history' },
    { command: 'signals', description: 'Recent signals' },
    { command: 'scan', description: 'Top market opportunities' },
    { command: 'analyse', description: 'Analyse a pair (e.g. BTCUSDT)' },
    { command: 'settings', description: 'View / change settings' },
    { command: 'leverage', description: 'Set leverage (1-125)' },
    { command: 'risk', description: 'Set risk per trade %' },
    { command: 'status', description: 'Bot & scanner status' },
    { command: 'help', description: 'Full command list' }
  ]);

  logger.info('[Boot] Starting Telegram bot...');
  bot.launch({ dropPendingUpdates: true });

  restoreTradeMonitors(bot);
  logger.info('[Boot] Trade monitors restored');

  await scanner.start();

  // Startup message to admin
  try {
    await bot.telegram.sendMessage(
      process.env.ADMIN_CHAT_ID!,
      `✅ *Bot Started*\n\n` +
      `🕐 ${new Date().toUTCString()}\n` +
      `👁 Scanning ${scanner.getPairCount()} pairs\n` +
      `⏱ Scan interval: *60 seconds*\n\n` +
      `Use /admin for admin panel.`,
      { parse_mode: 'Markdown' }
    );
  } catch {}

  // ── Graceful shutdown ──────────────────────────────────────────────────────
  process.once('SIGINT', () => { scanner.stop(); bot.stop('SIGINT'); });
  process.once('SIGTERM', () => { scanner.stop(); bot.stop('SIGTERM'); });

  process.on('unhandledRejection', (reason) => {
    logger.error(`[Boot] Unhandled rejection: ${reason}`);
    db.dbLog('error', 'SYSTEM', `Unhandled rejection: ${String(reason)}`);
  });

  process.on('uncaughtException', (err) => {
    logger.error(`[Boot] Uncaught exception: ${err.message}`);
    db.dbLog('error', 'SYSTEM', `Uncaught exception: ${err.message}`);
  });

  logger.info('[Boot] ✅ Bot running. Ctrl+C to stop.');
}

main().catch(err => {
  logger.error(`[Boot] Fatal: ${err.message}`);
  process.exit(1);
});
