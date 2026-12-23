import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const newHandle = () => randomBytes(32).toString('base64url');

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(sha256(a)), y = Buffer.from(sha256(b));   // hash first: equal lengths
  return timingSafeEqual(x, y);
}

// #region hmac
/**
 * Verify "ElevenLabs-Signature: t=<unix>,v0=<hex>", HMAC-SHA256 over `${t}.${rawBody}`.
 * rawBody must be the exact bytes received, before any JSON parsing.
 */
export function verifyWebhook(rawBody: string, header: string | undefined, secret: string, now = Date.now()): boolean {
  const parts = Object.fromEntries((header ?? '').split(',').map(p => p.trim().split('=', 2) as [string, string]));
  const t = Number(parts.t);
  if (!parts.v0 || !Number.isFinite(t)) return false;
  const ageMs = now - t * 1000;
  if (ageMs > 30 * 60_000 || ageMs < -5 * 60_000) return false;    // 30 min matches the official SDK
  const expected = createHmac('sha256', secret).update(`${parts.t}.${rawBody}`).digest('hex');
  return safeEqual(expected, parts.v0);
}
// #endregion hmac
