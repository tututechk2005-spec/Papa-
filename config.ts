import 'dotenv/config';
import crypto from 'crypto';
import CryptoJS from 'crypto-js';

// ── Derive encryption key ─────────────────────────────────────────────────────
// If ENCRYPTION_KEY is explicitly set, use it (recommended for production).
// Otherwise derive a stable 64-hex-char key from BOT_TOKEN via HMAC-SHA256.
// WARNING: if BOT_TOKEN changes, previously encrypted API keys become
//          unreadable. Set ENCRYPTION_KEY explicitly to avoid this.
function resolveEncryptionKey(): string {
  const explicit = process.env.ENCRYPTION_KEY;
  if (explicit && explicit.length >= 32) return explicit;

  const token = process.env.BOT_TOKEN;
  if (!token) {
    throw new Error(
      'Cannot derive encryption key: BOT_TOKEN is not set. ' +
      'Set BOT_TOKEN or provide an explicit ENCRYPTION_KEY.'
    );
  }
  return crypto.createHmac('sha256', 'tg-bot-enc-v1').update(token).digest('hex');
}

// Computed once at module load — BOT_TOKEN must be present by this point.
let _encKey: string | null = null;
function getEncKey(): string {
  if (!_encKey) _encKey = resolveEncryptionKey();
  return _encKey;
}

export function encrypt(plaintext: string): string {
  return CryptoJS.AES.encrypt(plaintext, getEncKey()).toString();
}

export function decrypt(ciphertext: string): string {
  const bytes = CryptoJS.AES.decrypt(ciphertext, getEncKey());
  const result = bytes.toString(CryptoJS.enc.Utf8);
  if (!result) throw new Error('Decryption failed — wrong key or corrupted data');
  return result;
}

export function maskKey(apiKey: string): string {
  if (apiKey.length < 8) return '****';
  return apiKey.slice(0, 4) + '****' + apiKey.slice(-4);
}

export function validateEnv(): void {
  for (const key of ['BOT_TOKEN', 'ADMIN_CHAT_ID']) {
    if (!process.env[key]) throw new Error(`Missing required env var: ${key}`);
  }
  // Pre-warm the key now so any derivation errors surface at startup
  getEncKey();
}
