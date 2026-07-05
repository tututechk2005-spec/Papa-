import { Telegraf } from 'telegraf';
import { db } from './database';
import { MarketScanner } from './market';
import { logger } from './utils';

export function registerAdminCommands(bot: Telegraf, scanner: MarketScanner): void {

  bot.command('admin', async (ctx) => {
    if ((ctx as any).dbUser?.role !== 'admin') return ctx.reply('⛔ Admin only.');
    await ctx.reply(
      `👑 *Admin Panel*\n\n` +
      `/users — All users\n/allTrades — All open trades\n/tradeHistory — Closed trades\n` +
      `/liveSignals — Recent signals\n/logs — System logs\n/health — System health\n` +
      `/broadcast <msg> — Broadcast\n/banUser <id> — Deactivate user\n/unbanUser <id> — Activate user\n/wsstatus — WebSocket status`,
      { parse_mode: 'Markdown' }
    );
  });

  bot.command('users', async (ctx) => {
    if ((ctx as any).dbUser?.role !== 'admin') return ctx.reply('⛔ Admin only.');
    const users = db.getAllUsers();
    let msg = `👥 *Users (${users.length}):*\n\n`;
    for (const u of users) {
      msg += `${u.is_active ? '✅' : '🚫'} \`${u.telegram_id}\` — ${u.username || u.first_name || 'Unknown'}\n`;
      msg += `   ${u.api_key_enc ? '🔑 API' : '❌ No API'} | ${u.auto_trade ? '🤖 Auto' : '⏸'} | ${u.role === 'admin' ? '👑' : '👤'}\n\n`;
    }
    if (msg.length > 4000) msg = msg.slice(0, 3990) + '\n...';
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  bot.command('allTrades', async (ctx) => {
    if ((ctx as any).dbUser?.role !== 'admin') return ctx.reply('⛔ Admin only.');
    const trades = db.getOpenTrades();
    if (!trades.length) return ctx.reply('📭 No open trades.');
    let msg = `📊 *Open Trades (${trades.length}):*\n\n`;
    for (const t of trades) {
      const pnlSign = (t.pnl ?? 0) >= 0 ? '+' : '';
      msg += `${t.direction === 'LONG' ? '🟢' : '🔴'} \`${t.symbol}\` | ${t.telegram_id}\n`;
      msg += `  PnL: \`${pnlSign}$${(t.pnl ?? 0).toFixed(2)}\` | ${t.opened_at}\n\n`;
    }
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  bot.command('tradeHistory', async (ctx) => {
    if ((ctx as any).dbUser?.role !== 'admin') return ctx.reply('⛔ Admin only.');
    const trades = db.getAllTrades(30);
    let msg = `📜 *Recent Trades (${trades.length}):*\n\n`;
    for (const t of trades) {
      const sign = (t.pnl ?? 0) >= 0 ? '✅ +' : '❌ ';
      msg += `${t.direction === 'LONG' ? '🟢' : '🔴'} \`${t.symbol}\` | ${t.telegram_id} | ${t.status}\n`;
      msg += `  ${sign}$${(t.pnl ?? 0).toFixed(2)} | ${t.close_reason || ''}\n\n`;
    }
    if (msg.length > 4000) msg = msg.slice(0, 3990) + '...';
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  bot.command('liveSignals', async (ctx) => {
    if ((ctx as any).dbUser?.role !== 'admin') return ctx.reply('⛔ Admin only.');
    const signals = db.getRecentSignals(20);
    if (!signals.length) return ctx.reply('📭 No signals yet.');
    let msg = `📡 *Recent Signals (${signals.length}):*\n\n`;
    for (const s of signals) {
      msg += `${s.direction === 'LONG' ? '🟢' : '🔴'} \`${s.symbol}\` ${s.direction} | ${s.confidence}% | RR:${s.risk_reward}\n`;
      msg += `  ${new Date(s.created_at).toUTCString()}\n\n`;
    }
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  bot.command('logs', async (ctx) => {
    if ((ctx as any).dbUser?.role !== 'admin') return ctx.reply('⛔ Admin only.');
    const logs = db.getRecentDbLogs(50);
    let msg = `📋 *System Logs:*\n\n\`\`\`\n`;
    for (const l of logs.slice(0, 30)) {
      msg += `[${l.created_at}] [${l.level.toUpperCase()}] [${l.category}] ${l.message}\n`;
    }
    msg += '```';
    if (msg.length > 4000) msg = msg.slice(0, 3980) + '\n```';
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  bot.command('health', async (ctx) => {
    if ((ctx as any).dbUser?.role !== 'admin') return ctx.reply('⛔ Admin only.');
    const wsStatus = scanner.getWsStatus();
    const wsOpen = Object.values(wsStatus).filter(s => s === 'OPEN').length;
    const mem = process.memoryUsage();
    const users = db.getAllUsers();
    await ctx.reply(
      `🏥 *System Health:*\n\n` +
      `⏰ Uptime: \`${Math.floor(process.uptime() / 60)} min\`\n` +
      `🔗 WebSocket: \`${wsOpen}/${Object.keys(wsStatus).length} live\`\n` +
      `👁 Scanning: \`${scanner.getPairCount()} pairs @ 60s\`\n` +
      `👥 Users: \`${users.length}\` (${users.filter(u => u.auto_trade).length} auto-trading)\n` +
      `📊 Open Trades: \`${db.getOpenTrades().length}\`\n` +
      `🧠 Heap: \`${Math.round(mem.heapUsed / 1024 / 1024)}MB / ${Math.round(mem.heapTotal / 1024 / 1024)}MB\`\n` +
      `🕐 \`${new Date().toUTCString()}\``,
      { parse_mode: 'Markdown' }
    );
  });

  bot.command('broadcast', async (ctx) => {
    if ((ctx as any).dbUser?.role !== 'admin') return ctx.reply('⛔ Admin only.');
    const text = ctx.message.text.replace('/broadcast', '').trim();
    if (!text) return ctx.reply('Usage: /broadcast <message>');
    const users = db.getAllUsers().filter(u => u.is_active);
    let sent = 0, failed = 0;
    for (const u of users) {
      try { await bot.telegram.sendMessage(u.telegram_id, `📢 *Admin:*\n\n${text}`, { parse_mode: 'Markdown' }); sent++; }
      catch { failed++; }
      await new Promise(r => setTimeout(r, 50));
    }
    await ctx.reply(`✅ Broadcast: ${sent} sent, ${failed} failed.`);
  });

  bot.command('banUser', async (ctx) => {
    if ((ctx as any).dbUser?.role !== 'admin') return ctx.reply('⛔ Admin only.');
    const id = ctx.message.text.split(' ')[1];
    if (!id) return ctx.reply('Usage: /banUser <telegram_id>');
    db.upsertUser(id, { is_active: 0 } as any);
    await ctx.reply(`✅ User ${id} deactivated.`);
  });

  bot.command('unbanUser', async (ctx) => {
    if ((ctx as any).dbUser?.role !== 'admin') return ctx.reply('⛔ Admin only.');
    const id = ctx.message.text.split(' ')[1];
    if (!id) return ctx.reply('Usage: /unbanUser <telegram_id>');
    db.upsertUser(id, { is_active: 1 } as any);
    await ctx.reply(`✅ User ${id} activated.`);
  });

  bot.command('wsstatus', async (ctx) => {
    if ((ctx as any).dbUser?.role !== 'admin') return ctx.reply('⛔ Admin only.');
    const wsStatus = scanner.getWsStatus();
    let msg = `📡 *WebSocket Status:*\n\n\`\`\`\n`;
    for (const [key, state] of Object.entries(wsStatus)) {
      msg += `${state === 'OPEN' ? '✅' : '❌'} ${key}: ${state}\n`;
    }
    msg += '```';
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  logger.debug('[Bot] Admin commands registered');
}
