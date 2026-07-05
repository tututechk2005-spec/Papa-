// Telegram keyboard button helpers

export const MAIN_KEYBOARD = {
  reply_markup: {
    keyboard: [
      [{ text: '📊 Account' }, { text: '💰 PnL' }],
      [{ text: '📈 Trades' }, { text: '📜 History' }],
      [{ text: '🔍 Scan' }, { text: '📡 Signals' }],
      [{ text: '⚙️ Settings' }, { text: '❓ Help' }]
    ],
    resize_keyboard: true,
    one_time_keyboard: false
  }
};

export const REMOVE_KEYBOARD = {
  reply_markup: { remove_keyboard: true as const }
};

export function buildInlineKeyboard(rows: Array<Array<{ text: string; callback_data: string }>>) {
  return {
    reply_markup: {
      inline_keyboard: rows
    }
  };
}
