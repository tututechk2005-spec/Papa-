import { Context, MiddlewareFn } from 'telegraf';
import { db } from './database';
import { logger } from './utils';

// ── Auth middleware ────────────────────────────────────────────────────────────

export function registerUser(): MiddlewareFn<Context> {
  return async (ctx, next) => {
    const from = ctx.from;
    if (!from) return next();
    const telegramId = String(from.id);
    let user = db.getUser(telegramId);
    if (!user) {
      const isAdmin = telegramId === process.env.ADMIN_CHAT_ID;
      db.upsertUser(telegramId, {
        username: from.username ?? null,
        first_name: from.first_name ?? null,
        role: isAdmin ? 'admin' : 'user'
      });
      user = db.getUser(telegramId)!;
      logger.info(`[Auth] New user: ${telegramId} (${from.username ?? 'no username'}) role=${user.role}`);
    }
    if (!user.is_active) {
      await ctx.reply('⛔ Your account has been deactivated. Contact admin.');
      return;
    }
    (ctx as any).dbUser = user;
    return next();
  };
}

export function requireAdmin(): MiddlewareFn<Context> {
  return async (ctx, next) => {
    const user = (ctx as any).dbUser;
    if (!user || user.role !== 'admin') {
      await ctx.reply('⛔ Admin access required.');
      return;
    }
    return next();
  };
}
