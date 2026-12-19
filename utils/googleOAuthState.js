/**
 * Google OAuth state and redirect safety.
 *
 * The OAuth `state` used to be plain base64 JSON, and `link=<userId>` came straight
 * from the query string. Anyone who knew an account id could therefore start (or
 * hand-craft) a Google sign-in with `link` set to someone else's id, and the
 * callback attached THEIR Google account to the victim's record. From then on
 * "Sign in with Google" logged the attacker in as the victim.
 *
 * Now:
 *  - linking needs a `linkToken`, a short-lived JWT the API only issues to a
 *    signed-in user for their own account (POST /auth/google/link-intent);
 *  - the state is a signed JWT, so it can't be forged or edited in transit;
 *  - absolute redirect targets are limited to ExpertHub's own sites, because the
 *    callback appends a token to the redirect URL.
 */
const jwt = require('jsonwebtoken');

const STATE_PURPOSE = 'google-oauth-state';
const LINK_PURPOSE = 'google-link';
const STATE_TTL = '15m';
const LINK_TTL = '10m';

function secret() {
  if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is not configured');
  return process.env.JWT_SECRET;
}

/** A link token for the signed-in user's own account. */
function issueLinkToken(userId) {
  return jwt.sign({ id: String(userId), purpose: LINK_PURPOSE }, secret(), { expiresIn: LINK_TTL });
}

/** The account id a link token was issued for, or null if it is missing, expired or forged. */
function readLinkToken(token) {
  if (!token) return null;
  try {
    const t = jwt.verify(String(token), secret());
    return t && t.purpose === LINK_PURPOSE && t.id ? String(t.id) : null;
  } catch {
    return null;
  }
}

function signState(obj) {
  return jwt.sign({ ...obj, purpose: STATE_PURPOSE }, secret(), { expiresIn: STATE_TTL });
}

/** The verified state, or {} if missing, expired or not signed by us. An unsigned state never links. */
function readState(raw) {
  if (!raw) return {};
  try {
    const s = jwt.verify(String(raw), secret());
    return s && s.purpose === STATE_PURPOSE ? s : {};
  } catch {
    return {};
  }
}

function allowedHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1') return true;
  if (h === 'experthubllc.com' || h.endsWith('.experthubllc.com')) return true;
  if (h.endsWith('.vercel.app') && h.startsWith('experthub-institute')) return true; // preview deploys
  try {
    const training = new URL(process.env.TRAINING_URL || '').hostname.toLowerCase();
    if (training && h === training) return true;
  } catch { /* TRAINING_URL unset or relative */ }
  return false;
}

/**
 * A redirect target that is safe to append a session token to: relative paths
 * pass through, and absolute URLs only when they point at an ExpertHub site.
 * Anything else falls back to the site root.
 */
function safeRedirectTarget(url) {
  const raw = String(url || '/').trim();
  if (/^https?:\/\//i.test(raw)) {
    try {
      return allowedHost(new URL(raw).hostname) ? raw : '/';
    } catch {
      return '/';
    }
  }
  if (raw.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return '/';
  return raw || '/';
}

module.exports = { issueLinkToken, readLinkToken, signState, readState, safeRedirectTarget, allowedHost };
