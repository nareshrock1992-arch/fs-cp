import crypto from 'node:crypto';
import { config } from '../config/index.js';

// ─────────────────────────────────────────────────────────────────────────────
// M4c — guard for the internal API (/internal/v1) that fs-enrs calls.
// Header X-Internal-Key must equal FSCC_INTERNAL_API_KEY (compared timing-safe on
// SHA-256 digests, so the length of the key is not leaked either).
//   key not configured → 503 { error: 'INTERNAL_API_DISABLED' }
//   missing / wrong    → 401 { error: 'UNAUTHORIZED' }
// The key is never logged or echoed.
// ─────────────────────────────────────────────────────────────────────────────

const digest = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest();

export function keyMatches(given, expected) {
  if (typeof given !== 'string' || given === '' || !expected) return false;
  return crypto.timingSafeEqual(digest(given), digest(expected));
}

export function requireInternalKey(req, res, next) {
  const expected = config.internalApi?.key;
  if (!expected) return res.status(503).json({ error: 'INTERNAL_API_DISABLED' });
  if (!keyMatches(req.get?.('X-Internal-Key') ?? req.headers?.['x-internal-key'], expected)) {
    return res.status(401).json({ error: 'UNAUTHORIZED' });
  }
  return next();
}
