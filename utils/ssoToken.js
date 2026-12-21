/**
 * Shared-sign-in token helpers (unified login, phase 2: token compatibility).
 *
 * CRM, Trainings and Workspace share one users collection and one JWT secret.
 * These helpers let this API:
 *  - issue session tokens in the common shape ({sub, id, email, role, fullName, ...})
 *    with a lifetime from env SSO_JWT_TTL (default 24h, as before);
 *  - accept tokens that carry `sub` instead of `id` (CRM tokens);
 *  - fill a missing role from this app's own user record, never from another
 *    platform's token (roles are read per app, as today);
 *  - find the account behind a token for login-with-token, and refuse blocked,
 *    deleted or deactivated accounts.
 */
const jwt = require('jsonwebtoken');

const DEFAULT_TTL = '24h';
// Tokens minted by these apps carry roles that mean something else here (CRM
// derives its role from accountType), so their `role` claim is never trusted.
const FOREIGN_ROLE_APPS = new Set(['crm']);
const OBJECT_ID = /^[a-f0-9]{24}$/i;
const TTL_PATTERN = /^\d+(\.\d+)?\s*(ms|msecs?|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?|y|yrs?|years?)?$/i;

const CACHE_TTL_MS = 60 * 1000;
const CACHE_MAX = 5000;
const claimsCache = new Map();

function sessionTtl() {
  const raw = String(process.env.SSO_JWT_TTL || '').trim();
  if (!raw || !TTL_PATTERN.test(raw)) return DEFAULT_TTL;
  // A bare number means seconds (jsonwebtoken would read a numeric string as ms).
  return /^\d+$/.test(raw) ? Number(raw) : raw;
}

function signSession(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: sessionTtl() });
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tokenUserId(decoded) {
  const id = decoded && (decoded.id || decoded.sub);
  return id ? String(id) : '';
}

/**
 * The account a verified token belongs to: by id/sub when the token has one,
 * otherwise by email (exact lower-case first, then case-insensitive).
 */
async function findUserForToken(User, decoded) {
  const id = tokenUserId(decoded);
  if (id) return OBJECT_ID.test(id) ? User.findById(id) : null;

  const email = typeof decoded?.email === 'string' ? decoded.email.trim().toLowerCase() : '';
  if (!email) return null;
  const exact = await User.findOne({ email });
  if (exact) return exact;
  return User.findOne({ email: { $regex: `^${escapeRegex(email)}$`, $options: 'i' } });
}

function isAccountRefused(user) {
  return Boolean(user && (user.blocked === true || user.isDeleted === true || user.isActive === false));
}

async function defaultClaimsLookup(claims) {
  const mongoose = require('mongoose');
  if (mongoose.connection.readyState !== 1) return undefined; // no DB: keep claims as they are
  const User = require('../models/user.js');
  return findUserForToken(User, claims);
}

let claimsLookup = defaultClaimsLookup;

/**
 * Normalises decoded claims in place, synchronously. Returns true when the role
 * still has to be read from the database.
 */
function normalizeClaims(claims) {
  if (!claims || typeof claims !== 'object') return false;
  if (!claims.id && claims.sub) claims.id = String(claims.sub);
  if (claims.app && FOREIGN_ROLE_APPS.has(claims.app)) {
    delete claims.role;
    return true;
  }
  return !claims.role;
}

function remember(key, value) {
  if (claimsCache.size >= CACHE_MAX) claimsCache.clear();
  claimsCache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
}

/**
 * Fills id/role from this app's user record when the token lacks a role (e.g.
 * an older CRM token). One lookup per user per 60s. Never throws: on any
 * problem the claims are returned as decoded.
 */
async function resolveClaims(claims) {
  if (!normalizeClaims(claims)) return claims;
  try {
    const key = claims.id
      ? `id:${claims.id}`
      : (typeof claims.email === 'string' && claims.email ? `email:${claims.email.trim().toLowerCase()}` : '');
    if (!key) return claims;

    let entry = claimsCache.get(key);
    if (!entry || entry.expires <= Date.now()) {
      const user = await claimsLookup(claims);
      if (user === undefined) return claims;
      remember(key, user ? { id: String(user._id), role: user.role || undefined } : null);
      entry = claimsCache.get(key);
    }
    const found = entry.value;
    if (found) {
      if (!claims.id) claims.id = found.id;
      if (found.role) claims.role = found.role;
    }
  } catch (error) {
    console.warn('Token role lookup failed; continuing with token claims:', error && error.message);
  }
  return claims;
}

// Test hooks.
function setClaimsLookup(fn) {
  claimsLookup = typeof fn === 'function' ? fn : defaultClaimsLookup;
  claimsCache.clear();
}

module.exports = {
  sessionTtl,
  signSession,
  escapeRegex,
  findUserForToken,
  isAccountRefused,
  normalizeClaims,
  resolveClaims,
  setClaimsLookup,
};
