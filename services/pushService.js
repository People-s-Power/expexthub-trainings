// Phone push notifications (Web Push with VAPID) for the installed Trainings app.
//
// Every notification that lands in the bell is also pushed to the recipient's
// installed app(s). Contract: plans/2026-12-23-push-contract.md.
//
// Env: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (default
// mailto:support@experthubllc.com), PUSH_NOTIFICATIONS ('on' = everyone),
// PUSH_BETA_USER_IDS (comma-separated user ids that get it while the flag is off).
// Missing/invalid VAPID keys make everything a silent no-op.
//
// Nothing here ever throws into the caller: creating a notification must never
// fail or slow down because of push.

const webpush = require('web-push');
const PushSubscription = require('../models/pushSubscription.js');

const ORIGIN = 'trainings';
const APP_NAME = 'ExpertHub Trainings';
const DEFAULT_URL = '/';
const ICON = '/pwa/icon-192.png';
const BADGE = '/pwa/mark-128.png';
const BODY_MAX = 160;
const MAX_FAILS = 5;
const ENDPOINT_MAX = 1000;
const KEY_MAX = 512;
const UA_MAX = 500;
const SEND_OPTIONS = { TTL: 86400, urgency: 'high' };
const DEFAULT_SUBJECT = 'mailto:support@experthubllc.com';

function log(message) {
  // One line, never the endpoint or keys.
  console.warn(`[push] ${message}`);
}

// ---------------------------------------------------------------------------
// Enabled / keys

function betaUserIds() {
  return String(process.env.PUSH_BETA_USER_IDS || '')
    .split(',')
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean);
}

/** PUSH_NOTIFICATIONS === 'on' OR the user is in PUSH_BETA_USER_IDS. */
function isEnabledFor(userId) {
  if (String(process.env.PUSH_NOTIFICATIONS || '').trim() === 'on') return true;
  const id = String(userId || '').trim().toLowerCase();
  return !!id && betaUserIds().includes(id);
}

let vapidCacheKey = null;
let vapidOk = false;

/** Applies the VAPID details from env (once per distinct value). False when missing/invalid. */
function vapidConfigured() {
  const publicKey = String(process.env.VAPID_PUBLIC_KEY || '').trim();
  const privateKey = String(process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject = String(process.env.VAPID_SUBJECT || '').trim() || DEFAULT_SUBJECT;
  if (!publicKey || !privateKey) return false;
  const key = `${publicKey}\n${privateKey}\n${subject}`;
  if (key === vapidCacheKey) return vapidOk;
  vapidCacheKey = key;
  try {
    webpush.setVapidDetails(subject, publicKey, privateKey);
    vapidOk = true;
  } catch (error) {
    vapidOk = false;
    log(`VAPID keys rejected (${(error && error.name) || 'error'}); push disabled`);
  }
  return vapidOk;
}

/** For GET push/config. */
function configFor(userId) {
  const enabled = isEnabledFor(userId) && vapidConfigured();
  return {
    enabled,
    publicKey: enabled ? String(process.env.VAPID_PUBLIC_KEY).trim() : null,
  };
}

// ---------------------------------------------------------------------------
// Payload

function toPlainText(value) {
  return String(value == null ? '' : value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Plain text, at most `max` characters (an ellipsis counts as one). */
function trimText(value, max = BODY_MAX) {
  const chars = Array.from(toPlainText(value));
  if (chars.length <= max) return chars.join('');
  return chars.slice(0, max - 1).join('').trimEnd() + '…';
}

/** Only same-site paths ("/x"); anything else (absolute, protocol-relative) falls back. */
function safePath(url, fallback = DEFAULT_URL) {
  const value = typeof url === 'string' ? url.trim() : '';
  if (!value || value.length > 1000) return fallback;
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return fallback;
  if (/[\u0000-\u001f\s]/.test(value)) return fallback;
  return value;
}

function buildPayload({ title, actorName, body, url, tag } = {}) {
  const actor = trimText(actorName, 60);
  return {
    title: actor || trimText(title, 60) || APP_NAME,
    body: trimText(body, BODY_MAX),
    url: safePath(url),
    tag: tag == null ? undefined : String(tag),
    icon: ICON,
    badge: BADGE,
  };
}

// Same routing the bell's "View" link uses (frontend src/lib/utils.ts
// notificationHref), so the push opens the same page. Unknown titles open the
// reader's dashboard, where the bell is.
function roleToDashboardPath(role) {
  switch (role) {
    case 'admin': return '/admin';
    case 'tutor':
    case 'provider':
    case 'team_member': return '/tutor';
    case 'affiliate':
    case 'partner': return '/affiliate';
    default: return '/applicant';
  }
}

function roleToCalendarPath(role) {
  switch (roleToDashboardPath(role)) {
    case '/admin': return '/admin/calender';
    case '/tutor': return '/tutor/calender';
    case '/affiliate': return '/affiliate/calendar';
    default: return '/applicant/calender';
  }
}

const SESSION_REMINDER_TITLE = /^(Class|Event|Appointment) (in \d|starting now)/;
const TEAM_MEMBER_TITLES = new Set(['Team Invitation', 'Team Member Removal']);
const TEAM_OWNER_TITLES = new Set(['Team Invitation Accepted', 'Team Invitation Rejected', 'Team Member Left']);
const OBJECT_ID = /^[a-f0-9]{24}$/i;

function notificationUrl(doc, role) {
  const prefix = roleToDashboardPath(role);
  const title = String((doc && doc.title) || '').trim();
  const contentId = doc && doc.contentId != null ? String(doc.contentId) : '';
  const q = (value) => encodeURIComponent(value);

  if (title === 'Appointment Booked' || title === 'Appointment Updated') {
    return prefix === '/affiliate' ? '/affiliate/calendar' : `${prefix}/appointment`;
  }
  if (title === 'Message') return prefix === '/affiliate' ? '/affiliate' : `${prefix}/message`;
  if (SESSION_REMINDER_TITLE.test(title)) return roleToCalendarPath(role);
  if (TEAM_MEMBER_TITLES.has(title) || TEAM_OWNER_TITLES.has(title)) {
    if (prefix === '/tutor') return '/tutor/team';
    if (title === 'Team Invitation' && prefix !== '/affiliate') {
      return `/team/invitation${contentId ? `?ownerId=${q(contentId)}` : ''}`;
    }
    if (prefix === '/affiliate') return TEAM_MEMBER_TITLES.has(title) ? '/affiliate/team' : '/affiliate';
    return prefix;
  }
  if (prefix === '/affiliate') {
    switch (title) {
      case 'Commission earned':
      case 'Commission available':
      case 'Commission reversed':
        return '/affiliate/wallet?tab=earnings' + (contentId ? `&highlight=${q(contentId)}` : '');
      case 'Affiliate account update':
      case 'Affiliate application update':
        return '/affiliate/profile?highlight=status';
      default:
        return '/affiliate/notifications';
    }
  }
  if (prefix === '/applicant' && /^Assessment/i.test(title) && OBJECT_ID.test(contentId)) {
    return `/applicant/test/${contentId}`;
  }
  return prefix;
}

function payloadForNotification(doc, role) {
  return buildPayload({
    // The schema has no actor/author field, so the title is the app name.
    title: APP_NAME,
    body: toPlainText(doc && doc.content) || toPlainText(doc && doc.title),
    url: notificationUrl(doc, role),
    tag: doc && doc._id,
  });
}

// Overridable in tests.
const deps = {
  async roleOf(userId) {
    const User = require('../models/user.js');
    const user = await User.findById(userId).select('role').lean();
    return user ? user.role : undefined;
  },
};

// ---------------------------------------------------------------------------
// Sending

async function deliver(sub, body) {
  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.keys && sub.keys.p256dh, auth: sub.keys && sub.keys.auth } },
      body,
      SEND_OPTIONS
    );
    try {
      await PushSubscription.updateOne({ _id: sub._id }, { $set: { lastOkAt: new Date(), failCount: 0 } });
    } catch (_) { /* bookkeeping only */ }
    return true;
  } catch (error) {
    const status = error && error.statusCode;
    try {
      if (status === 404 || status === 410) {
        await PushSubscription.deleteOne({ _id: sub._id });
      } else {
        const row = await PushSubscription.findOneAndUpdate(
          { _id: sub._id },
          { $inc: { failCount: 1 } },
          { new: true }
        ).lean();
        if (row && row.failCount >= MAX_FAILS) await PushSubscription.deleteOne({ _id: sub._id });
      }
    } catch (_) { /* bookkeeping only */ }
    log(`send failed (${status || (error && error.name) || 'error'}) for user ${sub.userId}`);
    return false;
  }
}

/**
 * Push to every subscription of `userId` for this origin. `payload` is an object
 * or a (possibly async) function returning one, only called when there is
 * somewhere to send. Resolves to the number delivered; never rejects.
 */
async function sendToUser(userId, payload) {
  try {
    const id = String(userId || '').trim();
    if (!id || !isEnabledFor(id) || !vapidConfigured()) return 0;
    const subs = await PushSubscription.find({ userId: id, origin: ORIGIN }).lean();
    if (!subs || !subs.length) return 0;
    const data = typeof payload === 'function' ? await payload() : payload;
    if (!data) return 0;
    const body = JSON.stringify(data);
    const results = await Promise.all(subs.map((sub) => deliver(sub, body)));
    return results.filter(Boolean).length;
  } catch (error) {
    log(`send skipped (${(error && error.name) || 'error'})`);
    return 0;
  }
}

/** Push one bell notification document to its recipient (`userId`). Never rejects. */
async function pushNotificationDoc(doc) {
  try {
    if (!doc || !doc.userId) return 0;
    const userId = String(doc.userId._id || doc.userId);
    return await sendToUser(userId, async () => {
      let role;
      try { role = await deps.roleOf(userId); } catch (_) { role = undefined; }
      return payloadForNotification(doc, role);
    });
  } catch (error) {
    log(`notification push skipped (${(error && error.name) || 'error'})`);
    return 0;
  }
}

/** Fire-and-forget: returns immediately, never throws. */
function notifyCreated(doc) {
  try {
    setImmediate(() => { pushNotificationDoc(doc).catch(() => {}); });
  } catch (_) { /* never into the caller */ }
}

/**
 * Hooks a bell notification schema so every NEW document is pushed:
 * save()/create(), insertMany(), and updateOne(..., { upsert: true }) inserts.
 * Call before mongoose.model(...) compiles the schema.
 */
function attachNotificationHooks(schema) {
  schema.pre('save', function (next) {
    try { this.$locals.pushWasNew = this.isNew; } catch (_) { /* ignore */ }
    next();
  });
  schema.post('save', function (doc) {
    try { if (doc && doc.$locals && doc.$locals.pushWasNew) notifyCreated(doc); } catch (_) { /* ignore */ }
  });
  schema.post('insertMany', function (docs) {
    try { if (Array.isArray(docs)) docs.forEach((doc) => notifyCreated(doc)); } catch (_) { /* ignore */ }
  });
  schema.post('updateOne', function (result) {
    try {
      const upsertedId = result && result.upsertedId;
      if (!upsertedId || !this.model) return;
      const Model = this.model;
      setImmediate(() => {
        Promise.resolve()
          .then(() => Model.findById(upsertedId).lean())
          .then((doc) => pushNotificationDoc(doc))
          .catch(() => {});
      });
    } catch (_) { /* ignore */ }
  });
  return schema;
}

// ---------------------------------------------------------------------------
// Route helpers

/** Validates the POST push/subscribe body. Returns { error } or { endpoint, keys, ua }. */
function parseSubscription(body, userAgent) {
  const sub = body && body.subscription;
  const endpoint = sub && typeof sub.endpoint === 'string' ? sub.endpoint.trim() : '';
  if (!endpoint) return { error: 'subscription.endpoint is required' };
  if (endpoint.length > ENDPOINT_MAX) return { error: 'subscription.endpoint is too long' };
  let parsed;
  try { parsed = new URL(endpoint); } catch (_) { return { error: 'subscription.endpoint must be an https URL' }; }
  if (parsed.protocol !== 'https:') return { error: 'subscription.endpoint must be an https URL' };
  const keys = sub.keys || {};
  const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh.trim() : '';
  const auth = typeof keys.auth === 'string' ? keys.auth.trim() : '';
  if (!p256dh || !auth) return { error: 'subscription.keys.p256dh and subscription.keys.auth are required' };
  if (p256dh.length > KEY_MAX || auth.length > KEY_MAX) return { error: 'subscription.keys are too long' };
  const rawUa = typeof body.ua === 'string' && body.ua.trim() ? body.ua : (userAgent || '');
  return { endpoint, keys: { p256dh, auth }, ua: String(rawUa).slice(0, UA_MAX) };
}

/** Upsert by endpoint: a phone that switches account moves the row to the new user. */
async function saveSubscription(userId, { endpoint, keys, ua }) {
  const update = { $set: { userId: String(userId), origin: ORIGIN, keys, ua, failCount: 0 } };
  const options = { upsert: true, new: true, setDefaultsOnInsert: true };
  try {
    await PushSubscription.findOneAndUpdate({ endpoint }, update, options);
  } catch (error) {
    // Two concurrent first-time upserts of the same endpoint: retry once.
    if (error && error.code === 11000) await PushSubscription.findOneAndUpdate({ endpoint }, update, options);
    else throw error;
  }
}

async function removeSubscription(userId, endpoint) {
  await PushSubscription.deleteOne({ endpoint, userId: String(userId), origin: ORIGIN });
}

function sendTest(userId) {
  return sendToUser(userId, buildPayload({
    title: APP_NAME,
    body: 'Notifications are on',
    url: DEFAULT_URL,
    tag: 'push-test',
  }));
}

module.exports = {
  ORIGIN,
  APP_NAME,
  BODY_MAX,
  MAX_FAILS,
  isEnabledFor,
  vapidConfigured,
  configFor,
  toPlainText,
  trimText,
  safePath,
  buildPayload,
  notificationUrl,
  payloadForNotification,
  sendToUser,
  pushNotificationDoc,
  notifyCreated,
  attachNotificationHooks,
  parseSubscription,
  saveSubscription,
  removeSubscription,
  sendTest,
  deps,
};
