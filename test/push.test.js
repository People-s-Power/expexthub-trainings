// Phone push notifications (plans/2026-12-23-push-contract.md). No database:
// the PushSubscription statics, the bell model's collection and web-push are
// mocked. Run: /usr/bin/node --test test/
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const webpush = require('web-push');

const PushSubscription = require('../models/pushSubscription.js');
const push = require('../services/pushService.js');
const { createPushRouter } = require('../routes/push.js');
const realRouter = require('../routes/push.js');

// ---- repo specifics -------------------------------------------------------
const ORIGIN = 'trainings';
const APP_NAME = 'ExpertHub Trainings';
const BellModel = require('../models/notifications.js');
// ---------------------------------------------------------------------------

const USER = '6788fad41ab3dfc1580e9399';
const OTHER = '6788fad41ab3dfc1580e9400';
const VAPID = webpush.generateVAPIDKeys();
const ENV_KEYS = ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT', 'PUSH_NOTIFICATIONS', 'PUSH_BETA_USER_IDS'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

function setEnv(values) {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, values);
}
const withKeys = (extra = {}) => setEnv({ VAPID_PUBLIC_KEY: VAPID.publicKey, VAPID_PRIVATE_KEY: VAPID.privateKey, ...extra });

test.after(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

// A mongoose-style query result: awaitable and `.lean()`-able.
const q = (value) => Object.assign(Promise.resolve(value), { lean: async () => value });

function subRow(n, userId = USER) {
  return {
    _id: new mongoose.Types.ObjectId(),
    userId,
    origin: ORIGIN,
    endpoint: `https://push.example.com/send/${n}`,
    keys: { p256dh: `p${n}`, auth: `a${n}` },
    failCount: 0,
  };
}

/** In-memory PushSubscription + web-push mock. */
function fakeStore(context, { subs = [], sendError = null } = {}) {
  const rows = new Map(subs.map((s) => [String(s._id), { ...s }]));
  const calls = { send: [], deleted: [], ok: [], upserts: [], finds: [] };
  const byId = (filter) => rows.get(String(filter._id));
  context.mock.method(PushSubscription, 'find', (filter) => {
    calls.finds.push(filter);
    return q([...rows.values()].filter((r) => r.userId === filter.userId && r.origin === filter.origin));
  });
  context.mock.method(PushSubscription, 'updateOne', (filter, update) => {
    const row = byId(filter);
    if (row) { Object.assign(row, update.$set); calls.ok.push(String(row._id)); }
    return q({ modifiedCount: row ? 1 : 0 });
  });
  context.mock.method(PushSubscription, 'deleteOne', (filter) => {
    let hit = null;
    if (filter._id) hit = byId(filter);
    else hit = [...rows.values()].find((r) => r.endpoint === filter.endpoint && r.userId === filter.userId && r.origin === filter.origin);
    if (hit) { rows.delete(String(hit._id)); calls.deleted.push(filter); }
    return q({ deletedCount: hit ? 1 : 0 });
  });
  context.mock.method(PushSubscription, 'findOneAndUpdate', (filter, update, options) => {
    if (filter._id) {
      const row = byId(filter);
      if (row && update.$inc) row.failCount += update.$inc.failCount;
      return q(row ? { ...row } : null);
    }
    calls.upserts.push({ filter, update, options });
    return q({ ...update.$set, endpoint: filter.endpoint });
  });
  context.mock.method(webpush, 'sendNotification', async (sub, body, options) => {
    calls.send.push({ sub, body: JSON.parse(body), options });
    const err = typeof sendError === 'function' ? sendError(sub) : sendError;
    if (err) throw err;
    return { statusCode: 201 };
  });
  return { rows, calls };
}

const statusError = (statusCode) => Object.assign(new Error(`status ${statusCode}`), { statusCode, name: 'WebPushError' });
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

// ---------------------------------------------------------------------------
// Enabled logic

test('enabled: flag on = everyone; otherwise only beta ids', () => {
  setEnv({ PUSH_NOTIFICATIONS: 'on' });
  assert.equal(push.isEnabledFor(USER), true);
  assert.equal(push.isEnabledFor(OTHER), true);
  setEnv({ PUSH_NOTIFICATIONS: 'off', PUSH_BETA_USER_IDS: ` x, ${USER} ,y` });
  assert.equal(push.isEnabledFor(USER), true);
  assert.equal(push.isEnabledFor(OTHER), false);
  assert.equal(push.isEnabledFor(''), false);
  setEnv({ PUSH_NOTIFICATIONS: 'yes' });
  assert.equal(push.isEnabledFor(USER), false);
  setEnv({});
  assert.equal(push.isEnabledFor(USER), false);
});

test('config: publicKey only when enabled and the VAPID keys are set', () => {
  setEnv({ PUSH_NOTIFICATIONS: 'on' });
  assert.deepEqual(push.configFor(USER), { enabled: false, publicKey: null });
  withKeys({ PUSH_BETA_USER_IDS: USER });
  assert.deepEqual(push.configFor(OTHER), { enabled: false, publicKey: null });
  assert.deepEqual(push.configFor(USER), { enabled: true, publicKey: VAPID.publicKey });
  setEnv({ PUSH_NOTIFICATIONS: 'on', VAPID_PUBLIC_KEY: 'not-a-key', VAPID_PRIVATE_KEY: 'nope' });
  assert.deepEqual(push.configFor(USER), { enabled: false, publicKey: null });
});

test('no VAPID keys: silent no-op, nothing queried or sent', async (context) => {
  setEnv({ PUSH_NOTIFICATIONS: 'on' });
  const { calls } = fakeStore(context, { subs: [subRow(1)] });
  assert.equal(await push.sendToUser(USER, { body: 'x' }), 0);
  assert.equal(calls.finds.length, 0);
  assert.equal(calls.send.length, 0);
});

// ---------------------------------------------------------------------------
// Payload

test('payload: app name, plain-text body trimmed to 160, same-site url, tag, icons', () => {
  const long = '<b>Hello</b>&nbsp;' + 'x'.repeat(400);
  const p = push.payloadForNotification({ _id: 'n1', title: 'Course live', content: long, userId: USER }, 'student');
  assert.equal(p.title, APP_NAME);
  assert.equal(Array.from(p.body).length, 160);
  assert.ok(p.body.startsWith('Hello x'));
  assert.ok(p.body.endsWith('…'));
  assert.ok(!p.body.includes('<'));
  assert.equal(p.tag, 'n1');
  assert.equal(p.icon, '/pwa/icon-192.png');
  assert.equal(p.badge, '/pwa/mark-128.png');
  assert.ok(p.url.startsWith('/') && !p.url.startsWith('//'));
  assert.equal(push.trimText('short'), 'short');
  assert.equal(push.buildPayload({ actorName: 'Ada Lovelace', body: 'hi' }).title, 'Ada Lovelace');
});

test('payload url is never foreign', () => {
  for (const bad of ['https://evil.example', '//evil.example/x', '/\\evil', 'javascript:alert(1)', '', null, '/a b']) {
    assert.equal(push.safePath(bad, '/fallback'), '/fallback', String(bad));
  }
  assert.equal(push.safePath('/ok?x=1'), '/ok?x=1');
});

test('payload url follows the bell link for known titles', () => {
  const url = (title, role, contentId = '6788fad41ab3dfc1580e9401') => push.notificationUrl({ title, contentId }, role);
  assert.equal(url('Message', 'student'), '/applicant/message');
  assert.equal(url('Message', 'provider'), '/tutor/message');
  assert.equal(url('Appointment Booked', 'tutor'), '/tutor/appointment');
  assert.equal(url('Class in 15 minutes', 'student'), '/applicant/calender');
  assert.equal(url('Team Invitation', 'student'), '/team/invitation?ownerId=6788fad41ab3dfc1580e9401');
  assert.equal(url('Commission earned', 'affiliate'), '/affiliate/wallet?tab=earnings&highlight=6788fad41ab3dfc1580e9401');
  assert.equal(url('Anything', 'affiliate'), '/affiliate/notifications');
  assert.equal(url('Assessment assigned', 'student'), '/applicant/test/6788fad41ab3dfc1580e9401');
  assert.equal(url('Course live', 'admin'), '/admin');
  assert.equal(url('Something', undefined), '/applicant');
});

// ---------------------------------------------------------------------------
// Sending

test('send: success marks lastOkAt/failCount; options per contract; only this origin', async (context) => {
  withKeys({ PUSH_NOTIFICATIONS: 'on' });
  const mine = subRow(1);
  const other = { ...subRow(2), origin: 'www' };
  const { rows, calls } = fakeStore(context, { subs: [mine, other] });
  const sent = await push.sendToUser(USER, push.buildPayload({ title: APP_NAME, body: 'Hi', url: '/x', tag: 't' }));
  assert.equal(sent, 1);
  assert.equal(calls.send.length, 1);
  assert.deepEqual(calls.send[0].options, { TTL: 86400, urgency: 'high' });
  assert.equal(calls.send[0].sub.endpoint, mine.endpoint);
  assert.deepEqual(calls.send[0].sub.keys, mine.keys);
  assert.equal(calls.send[0].body.body, 'Hi');
  assert.deepEqual(calls.finds[0], { userId: USER, origin: ORIGIN });
  const row = rows.get(String(mine._id));
  assert.equal(row.failCount, 0);
  assert.ok(row.lastOkAt instanceof Date);
});

test('send: 404 and 410 delete the row', async (context) => {
  withKeys({ PUSH_NOTIFICATIONS: 'on' });
  const a = subRow(1); const b = subRow(2); const c = subRow(3);
  const codes = { [a.endpoint]: 404, [b.endpoint]: 410 };
  const { rows } = fakeStore(context, { subs: [a, b, c], sendError: (sub) => (codes[sub.endpoint] ? statusError(codes[sub.endpoint]) : null) });
  context.mock.method(console, 'warn', () => {});
  assert.equal(await push.sendToUser(USER, { body: 'x' }), 1);
  assert.equal(rows.has(String(a._id)), false);
  assert.equal(rows.has(String(b._id)), false);
  assert.equal(rows.has(String(c._id)), true);
});

test('send: other errors bump failCount, delete at 5; log line has no endpoint', async (context) => {
  withKeys({ PUSH_NOTIFICATIONS: 'on' });
  const a = { ...subRow(1), failCount: 3 };
  const { rows } = fakeStore(context, { subs: [a], sendError: statusError(500) });
  const warn = context.mock.method(console, 'warn', () => {});
  assert.equal(await push.sendToUser(USER, { body: 'x' }), 0);
  assert.equal(rows.get(String(a._id)).failCount, 4);
  assert.equal(await push.sendToUser(USER, { body: 'x' }), 0);
  assert.equal(rows.has(String(a._id)), false);
  for (const call of warn.mock.calls) assert.ok(!String(call.arguments.join(' ')).includes('push.example.com'));
});

test('never throws: DB, web-push and payload failures all resolve to 0', async (context) => {
  withKeys({ PUSH_NOTIFICATIONS: 'on' });
  context.mock.method(console, 'warn', () => {});
  fakeStore(context, { subs: [subRow(1)], sendError: new Error('network down') });
  context.mock.method(PushSubscription, 'findOneAndUpdate', () => { throw new Error('db down'); });
  assert.equal(await push.sendToUser(USER, { body: 'x' }), 0);
  context.mock.method(PushSubscription, 'find', () => { throw new Error('db down'); });
  assert.equal(await push.sendToUser(USER, { body: 'x' }), 0);
  assert.equal(await push.sendToUser(USER, () => { throw new Error('bad payload'); }), 0);
  assert.equal(await push.pushNotificationDoc(null), 0);
  assert.equal(await push.pushNotificationDoc({ _id: 'n' }), 0);
  assert.doesNotThrow(() => push.notifyCreated(undefined));
  await tick();
});

test('disabled user: nothing is queried or sent', async (context) => {
  withKeys({ PUSH_NOTIFICATIONS: 'off', PUSH_BETA_USER_IDS: OTHER });
  const { calls } = fakeStore(context, { subs: [subRow(1)] });
  assert.equal(await push.pushNotificationDoc({ _id: 'n', userId: USER, content: 'x' }), 0);
  assert.equal(calls.finds.length, 0);
  assert.equal(calls.send.length, 0);
});

// ---------------------------------------------------------------------------
// Bell model hooks

test('hook: a new bell notification is pushed once; updating it is not', async (context) => {
  withKeys({ PUSH_NOTIFICATIONS: 'on' });
  const { calls } = fakeStore(context, { subs: [subRow(1)] });
  context.mock.method(push.deps, 'roleOf', async () => 'student');
  context.mock.method(BellModel.collection, 'insertOne', async () => ({ acknowledged: true }));
  context.mock.method(BellModel.collection, 'updateOne', async () => ({ acknowledged: true, modifiedCount: 1, matchedCount: 1 }));
  const doc = await BellModel.create({ title: 'Message', content: 'Ada just sent you a message', userId: USER, read: false });
  await tick();
  assert.equal(calls.send.length, 1);
  const body = calls.send[0].body;
  assert.equal(body.tag, String(doc._id));
  assert.equal(body.body, 'Ada just sent you a message');
  assert.equal(body.title, APP_NAME);
  assert.ok(body.url.startsWith('/'));
  doc.read = true;
  await doc.save();
  await tick();
  assert.equal(calls.send.length, 1);
});

test('hook: insertMany pushes each new notification', async (context) => {
  withKeys({ PUSH_NOTIFICATIONS: 'on' });
  const { calls } = fakeStore(context, { subs: [subRow(1), subRow(2, OTHER)] });
  context.mock.method(push.deps, 'roleOf', async () => 'student');
  context.mock.method(BellModel.collection, 'insertMany', async (docs) => ({ acknowledged: true, insertedCount: docs.length }));
  await BellModel.insertMany([
    { title: 'Assessment assigned', content: 'one', userId: USER, read: false },
    { title: 'Assessment assigned', content: 'two', userId: OTHER, read: false },
  ]);
  await tick();
  assert.deepEqual(calls.send.map((c) => c.body.body).sort(), ['one', 'two']);
});

test('hook: updateOne upsert pushes only when a row was inserted', async (context) => {
  withKeys({ PUSH_NOTIFICATIONS: 'on' });
  const { calls } = fakeStore(context, { subs: [subRow(1)] });
  context.mock.method(push.deps, 'roleOf', async () => 'student');
  const newId = new mongoose.Types.ObjectId();
  let upserted = true;
  context.mock.method(BellModel.collection, 'updateOne', async () => (upserted
    ? { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: newId }
    : { acknowledged: true, matchedCount: 1, modifiedCount: 0, upsertedCount: 0, upsertedId: null }));
  context.mock.method(BellModel, 'findById', (id) => q({ _id: id, title: 'Reminder', content: 'Starts soon', userId: USER }));
  await BellModel.updateOne({ contentId: 'k1' }, { $setOnInsert: { title: 'Reminder', content: 'Starts soon', userId: USER } }, { upsert: true });
  await tick();
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].body.tag, String(newId));
  upserted = false;
  await BellModel.updateOne({ contentId: 'k1' }, { $setOnInsert: { title: 'Reminder' } }, { upsert: true });
  await tick();
  assert.equal(calls.send.length, 1);
});

test('hook: a failing push never breaks the create', async (context) => {
  withKeys({ PUSH_NOTIFICATIONS: 'on' });
  context.mock.method(console, 'warn', () => {});
  context.mock.method(PushSubscription, 'find', () => { throw new Error('db down'); });
  context.mock.method(BellModel.collection, 'insertOne', async () => ({ acknowledged: true }));
  const doc = await BellModel.create({ title: 'Message', content: 'x', userId: USER, read: false });
  assert.ok(doc._id);
  await tick();
});

// ---------------------------------------------------------------------------
// Routes

async function startApp(router) {
  const app = express();
  app.use(express.json());
  app.use('/push', router);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/push`;
  return {
    close: () => new Promise((resolve) => server.close(resolve)),
    async call(path, { method = 'GET', body, token } = {}) {
      const headers = { 'content-type': 'application/json' };
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let json; try { json = JSON.parse(text); } catch (_) { json = text; }
      return { status: res.status, body: json };
    },
  };
}

const stubAuth = (userId) => (req, res, next) => { req.user = { id: userId, role: 'student' }; next(); };
const goodSub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'pk', auth: 'ak' } };

test('routes: real authenticate guards every route', async () => {
  const app = await startApp(realRouter);
  try {
    for (const [path, method] of [['/config', 'GET'], ['/subscribe', 'POST'], ['/unsubscribe', 'POST'], ['/test', 'POST']]) {
      const res = await app.call(path, { method, body: method === 'POST' ? {} : undefined });
      assert.ok([401, 403].includes(res.status), `${method} ${path} -> ${res.status}`);
    }
    withKeys({ PUSH_BETA_USER_IDS: USER });
    const token = jwt.sign({ id: USER, role: 'student' }, process.env.JWT_SECRET);
    const res = await app.call('/config', { token });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { enabled: true, publicKey: VAPID.publicKey });
  } finally { await app.close(); }
});

test('routes: GET /config', async () => {
  const app = await startApp(createPushRouter({ auth: stubAuth(USER) }));
  try {
    setEnv({});
    assert.deepEqual((await app.call('/config')).body, { enabled: false, publicKey: null });
    withKeys({ PUSH_NOTIFICATIONS: 'on' });
    assert.deepEqual((await app.call('/config')).body, { enabled: true, publicKey: VAPID.publicKey });
  } finally { await app.close(); }
});

test('routes: POST /subscribe validates and upserts by endpoint for the signed-in person', async (context) => {
  withKeys({ PUSH_NOTIFICATIONS: 'on' });
  const { calls } = fakeStore(context);
  const app = await startApp(createPushRouter({ auth: stubAuth(USER) }));
  try {
    const bad = [
      {},
      { subscription: { keys: goodSub.keys } },
      { subscription: { ...goodSub, endpoint: 'http://insecure.example/x' } },
      { subscription: { ...goodSub, endpoint: 'not a url' } },
      { subscription: { ...goodSub, endpoint: 'https://x.example/' + 'a'.repeat(1000) } },
      { subscription: { endpoint: goodSub.endpoint, keys: { p256dh: 'pk' } } },
      { subscription: { endpoint: goodSub.endpoint } },
    ];
    for (const body of bad) assert.equal((await app.call('/subscribe', { method: 'POST', body })).status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(calls.upserts.length, 0);
    const ok = await app.call('/subscribe', { method: 'POST', body: { subscription: goodSub, ua: 'Pixel', origin: 'www', userId: OTHER } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { ok: true });
    assert.equal(calls.upserts.length, 1);
    const { filter, update, options } = calls.upserts[0];
    assert.deepEqual(filter, { endpoint: goodSub.endpoint });
    assert.equal(update.$set.userId, USER);
    assert.equal(update.$set.origin, ORIGIN);
    assert.deepEqual(update.$set.keys, goodSub.keys);
    assert.equal(update.$set.ua, 'Pixel');
    assert.equal(options.upsert, true);
  } finally { await app.close(); }
});

test('routes: POST /unsubscribe only deletes the caller\'s own row', async (context) => {
  withKeys({ PUSH_NOTIFICATIONS: 'on' });
  const mine = subRow(1); const theirs = subRow(2, OTHER);
  const { rows } = fakeStore(context, { subs: [mine, theirs] });
  const app = await startApp(createPushRouter({ auth: stubAuth(USER) }));
  try {
    assert.equal((await app.call('/unsubscribe', { method: 'POST', body: {} })).status, 400);
    const res = await app.call('/unsubscribe', { method: 'POST', body: { endpoint: theirs.endpoint } });
    assert.deepEqual(res.body, { ok: true });
    assert.equal(rows.has(String(theirs._id)), true);
    await app.call('/unsubscribe', { method: 'POST', body: { endpoint: mine.endpoint } });
    assert.equal(rows.has(String(mine._id)), false);
  } finally { await app.close(); }
});

test('routes: POST /test sends to own subscriptions only when enabled', async (context) => {
  const { calls } = fakeStore(context, { subs: [subRow(1), subRow(2), subRow(3, OTHER)] });
  const app = await startApp(createPushRouter({ auth: stubAuth(USER) }));
  try {
    withKeys({ PUSH_BETA_USER_IDS: OTHER });
    assert.equal((await app.call('/test', { method: 'POST' })).status, 403);
    assert.equal(calls.send.length, 0);
    withKeys({ PUSH_BETA_USER_IDS: USER });
    const res = await app.call('/test', { method: 'POST' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { sent: 2 });
    assert.equal(calls.send[0].body.body, 'Notifications are on');
    assert.equal(calls.send[0].body.title, APP_NAME);
  } finally { await app.close(); }
});
