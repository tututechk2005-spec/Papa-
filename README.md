# Binance Futures AI Trading Bot v1.1

AI-powered Telegram bot for automated Binance Futures trading.

## Features

- 🤖 AI-driven multi-timeframe technical analysis
- 📡 60-second market scan interval
- 💰 Live PnL — daily, weekly, monthly from Binance directly
- ⚡ Auto-trading with risk management
- 🔐 AES-256 encrypted API key storage
- 📊 SQLite database (auto-created on startup)

## Quick Start

```bash
npm install
cp .env.example .env
# Edit .env — set BOT_TOKEN and ADMIN_CHAT_ID
npm run build
npm start
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `BOT_TOKEN` | ✅ | Telegram bot token from @BotFather |
| `ADMIN_CHAT_ID` | ✅ | Your Telegram user ID (get from @userinfobot) |
| `ENCRYPTION_KEY` | ❌ | AES-256 key (auto-derived from BOT_TOKEN if not set) |
| `DB_PATH` | ❌ | SQLite path (default: `./database.db`) |
| `LOG_LEVEL` | ❌ | Log level (default: `info`) |

## Deploy on Railway

1. Push project to GitHub
2. Create new Railway project → connect GitHub repo
3. Add env vars: `BOT_TOKEN`, `ADMIN_CHAT_ID`
4. Railway auto-runs: `npm install && npm run build` → `npm start`

## Commands

| Command | Description |
|---------|-------------|
| `/start` | Start the bot |
| `/connect` | Connect Binance API keys (AES-256 encrypted) |
| `/disconnect` | Remove API keys |
| `/account` | Live balance, unrealized PnL, open positions |
| `/pnl` | 📊 Live PnL — today / week / 30 days from Binance |
| `/autotrade` | Toggle auto-trading on/off |
| `/trades` | Open trades |
| `/history` | Closed trade history |
| `/signals` | Recent signals |
| `/scan` | Top ranked pairs (updated every 60s) |
| `/analyse BTCUSDT` | Deep multi-timeframe analysis |
| `/settings` | View all settings |
| `/leverage <1-125>` | Set leverage |
| `/risk <0.1-5>` | Set risk per trade % |
| `/threshold <50-99>` | Signal confidence threshold |
| `/status` | Bot & scanner status |
| `/help` | Full command list |

## Admin Commands

| Command | Description |
|---------|-------------|
| `/admin` | Admin panel |
| `/users` | All users |
| `/allTrades` | All open trades |
| `/tradeHistory` | Recent closed trades |
| `/liveSignals` | Recent signals |
| `/logs` | System logs |
| `/health` | System health |
| `/broadcast <msg>` | Broadcast to all users |
| `/banUser <id>` | Deactivate user |
| `/unbanUser <id>` | Activate user |
| `/wsstatus` | WebSocket connection status |

## Project Structure

```
index.ts      — Entry point, bot startup & signal broadcast
bot.ts        — Telegraf bot factory
admin.ts      — Admin commands
user.ts       — User commands
market.ts     — MarketScanner (60s scan, WebSocket feeds)
strategy.ts   — Signal generation & scoring
ai.ts         — Multi-timeframe technical analysis
trade.ts      — Auto-trader & risk management
telegram.ts   — Auth middleware
binance.ts    — Binance REST & WebSocket clients
database.ts   — SQLite database & all DB helpers
buttons.ts    — Keyboard button helpers
config.ts     — Encryption, env validation
utils.ts      — Logger & all technical indicators
```
