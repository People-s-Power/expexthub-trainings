// Unified login, phase 2 (token compatibility). No database: the User model's
// static finders and the claims lookup are stubbed. Run: node --test test/
process.env.JWT_SECRET = 'test-secret';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'cid';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'csec';
process.env.SERVER_URL = process.env.SERVER_URL || 'http://localhost:4999/';
delete process.env.SSO_JWT_TTL;

const test = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const User = require('../models/user.js');
const authenticate = require('../middlewares/auth.js');
const sso = require('../utils/ssoToken.js');
const authController = require('../controllers/authController.js');

const SECRET = 'test-secret';
const UID = '6788fad41ab3dfc1580e9399';

function fakeRes() {
  const res = { statusCode: 200, body: undefined };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; res.done(); return res; };
  res.sendStatus = (c) => { res.statusCode = c; res.done(); return res; };
  res.finished = new Promise((r) => { res.done = r; });
  return res;
}

function userDoc(extra = {}) {
  return { _id: UID, email: 'mixed@example.com', fullname: 'Ada Lovelace', role: 'tutor', isVerified: true, ...extra };
}

function stubFinders({ byId = null, byEmail = {} } = {}) {
  const calls = [];
  User.findById = async (id) => { calls.push(['findById', id]); return byId; };
  User.findOne = async (filter) => {
    calls.push(['findOne', filter]);
    const e = filter.email;
    if (typeof e === 'string') return byEmail.exact || null;
    if (e && e.$regex) return new RegExp(e.$regex, e.$options).test(byEmail.stored || '') ? byEmail.regex : null;
    return null;
  };
  return calls;
}

async function loginWithToken(accessToken) {
  const res = fakeRes();
  await authController.loginWithToken({ body: { accessToken } }, res);
  await res.finished;
  return res;
}

function runAuth(token) {
  return new Promise((resolve) => {
    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = fakeRes();
    res.finished.then(() => resolve({ req, res, nextCalled: false }));
    authenticate(req, res, () => resolve({ req, res, nextCalled: true }));
  });
}

test('login-with-token mints a fresh native token with the common claim shape (24h default)', async () => {
  stubFinders({ byId: userDoc() });
  const crmToken = jwt.sign({ email: 'mixed@example.com', sub: UID, creatorOrgIds: [] }, SECRET);
  const res = await loginWithToken(crmToken);
  assert.strictEqual(res.statusCode, 201);
  assert.notStrictEqual(res.body.accessToken, crmToken);
  const claims = jwt.verify(res.body.accessToken, SECRET);
  assert.strictEqual(claims.sub, UID);
  assert.strictEqual(String(claims.id), UID);
  assert.strictEqual(claims.email, 'mixed@example.com');
  assert.strictEqual(claims.role, 'tutor');
  assert.strictEqual(claims.fullName, 'Ada Lovelace');
  assert.strictEqual(claims.exp - claims.iat, 24 * 3600);
  // existing response shape kept
  assert.deepStrictEqual(Object.keys(res.body).sort(), ['accessToken', 'message', 'user']);
  assert.strictEqual(String(res.body.user.id), UID);
  assert.strictEqual(res.body.user.role, 'tutor');
});

test('SSO_JWT_TTL sets the lifetime of issued tokens', async () => {
  process.env.SSO_JWT_TTL = '7d';
  try {
    stubFinders({ byId: userDoc() });
    const res = await loginWithToken(jwt.sign({ id: UID, email: 'x@y.z' }, SECRET));
    const claims = jwt.verify(res.body.accessToken, SECRET);
    assert.strictEqual(claims.exp - claims.iat, 7 * 24 * 3600);
  } finally {
    delete process.env.SSO_JWT_TTL;
  }
  assert.strictEqual(sso.sessionTtl(), '24h');
});

test('password login issues sub alongside the existing claims', async () => {
  const doc = userDoc({ password: bcrypt.hashSync('pw-123', 4) });
  User.findOne = async () => doc;
  const res = fakeRes();
  await authController.login({ body: { email: 'Mixed@Example.com', password: 'pw-123' } }, res);
  await res.finished;
  assert.strictEqual(res.statusCode, 200);
  const claims = jwt.verify(res.body.accessToken, SECRET);
  assert.strictEqual(claims.sub, UID);
  assert.strictEqual(String(claims.id), UID);
  assert.strictEqual(claims.role, 'tutor');
  assert.strictEqual(claims.exp - claims.iat, 24 * 3600);
});

test('login-with-token finds the account by email case-insensitively, with the email escaped', async () => {
  const doc = userDoc({ email: 'Ada.B+x@Example.com' });
  const calls = stubFinders({ byEmail: { exact: null, stored: 'Ada.B+x@Example.com', regex: doc } });
  const res = await loginWithToken(jwt.sign({ email: 'ada.b+x@example.com' }, SECRET));
  assert.strictEqual(res.statusCode, 201);
  assert.deepStrictEqual(calls[0], ['findOne', { email: 'ada.b+x@example.com' }]);
  assert.strictEqual(calls[1][1].email.$regex, '^ada\\.b\\+x@example\\.com$');
  assert.strictEqual(calls[1][1].email.$options, 'i');
  // the dot is literal: a look-alike address does not match
  stubFinders({ byEmail: { exact: null, stored: 'adaXb+x@example.com', regex: doc } });
  assert.strictEqual((await loginWithToken(jwt.sign({ email: 'ada.b+x@example.com' }, SECRET))).statusCode, 403);
});

test('login-with-token prefers id/sub over email', async () => {
  const calls = stubFinders({ byId: userDoc() });
  await loginWithToken(jwt.sign({ sub: UID, email: 'other@example.com' }, SECRET));
  assert.deepStrictEqual(calls, [['findById', UID]]);
});

test('login-with-token refuses blocked, deleted and deactivated accounts', async () => {
  for (const flag of [{ blocked: true }, { isDeleted: true }, { isActive: false }]) {
    stubFinders({ byId: userDoc(flag) });
    const res = await loginWithToken(jwt.sign({ sub: UID, email: 'mixed@example.com' }, SECRET));
    assert.strictEqual(res.statusCode, 403, JSON.stringify(flag));
    assert.strictEqual(res.body.accessToken, undefined);
  }
});

test('login-with-token refuses a bad signature and an unknown account', async () => {
  stubFinders({ byId: userDoc() });
  assert.strictEqual((await loginWithToken(jwt.sign({ sub: UID }, 'wrong-secret'))).statusCode, 403);
  stubFinders({ byId: null });
  assert.strictEqual((await loginWithToken(jwt.sign({ sub: UID }, SECRET))).statusCode, 403);
});

test('authenticate accepts sub as the user id', async () => {
  let lookups = 0;
  sso.setClaimsLookup(async () => { lookups++; return null; });
  const { req, nextCalled } = await runAuth(jwt.sign({ sub: UID, email: 'a@b.c', role: 'student' }, SECRET));
  assert.ok(nextCalled);
  assert.strictEqual(req.user.id, UID);
  assert.strictEqual(req.user.role, 'student');
  assert.strictEqual(lookups, 0);
});

test('authenticate leaves existing Trainings tokens untouched (no lookup)', async () => {
  let lookups = 0;
  sso.setClaimsLookup(async () => { lookups++; return null; });
  const { req, nextCalled } = await runAuth(jwt.sign({ id: UID, email: 'a@b.c', role: 'tutor', fullName: 'A' }, SECRET));
  assert.ok(nextCalled);
  assert.strictEqual(req.user.role, 'tutor');
  assert.strictEqual(req.user.id, UID);
  assert.strictEqual(lookups, 0);
});

test('an old CRM token without role authenticates; role/id come from one cached lookup', async () => {
  let lookups = 0;
  sso.setClaimsLookup(async (claims) => {
    lookups++;
    assert.strictEqual(claims.id, UID);
    return { _id: UID, role: 'tutor' };
  });
  const token = jwt.sign({ email: 'mixed@example.com', sub: UID, creatorOrgIds: [] }, SECRET);
  const first = await runAuth(token);
  const second = await runAuth(token);
  assert.ok(first.nextCalled && second.nextCalled);
  assert.strictEqual(first.req.user.id, UID);
  assert.strictEqual(first.req.user.role, 'tutor');
  assert.strictEqual(second.req.user.role, 'tutor');
  assert.strictEqual(lookups, 1);
});

test('a role-less token with only an email is resolved by email', async () => {
  sso.setClaimsLookup(async (claims) => (claims.email === 'only@mail.com' ? { _id: UID, role: 'client' } : null));
  const { req } = await runAuth(jwt.sign({ email: 'only@mail.com' }, SECRET));
  assert.strictEqual(req.user.id, UID);
  assert.strictEqual(req.user.role, 'client');
});

test('a missing role never breaks authentication (no account, lookup error)', async () => {
  sso.setClaimsLookup(async () => null);
  const none = await runAuth(jwt.sign({ sub: UID, email: 'a@b.c' }, SECRET));
  assert.ok(none.nextCalled);
  assert.strictEqual(none.req.user.id, UID);
  assert.strictEqual(none.req.user.role, undefined);

  sso.setClaimsLookup(async () => { throw new Error('db down'); });
  const broken = await runAuth(jwt.sign({ sub: UID, email: 'a@b.c' }, SECRET));
  assert.ok(broken.nextCalled);
  assert.strictEqual(broken.req.user.id, UID);
});

test('a CRM role claim is not trusted here: the role is read from this app', async () => {
  sso.setClaimsLookup(async () => ({ _id: UID, role: 'student' }));
  const { req } = await runAuth(jwt.sign({ sub: UID, id: UID, email: 'a@b.c', role: 'admin', app: 'crm' }, SECRET));
  assert.strictEqual(req.user.role, 'student');

  sso.setClaimsLookup(async () => null);
  const noRole = await runAuth(jwt.sign({ sub: UID, id: UID, email: 'a@b.c', role: 'admin', app: 'crm' }, SECRET));
  assert.strictEqual(noRole.req.user.role, undefined);
});

test('invalid and missing tokens are still refused', async () => {
  const bad = await runAuth(jwt.sign({ id: UID, role: 'tutor' }, 'wrong-secret'));
  assert.strictEqual(bad.nextCalled, false);
  assert.strictEqual(bad.res.statusCode, 401);
});

test.after(() => sso.setClaimsLookup(null));
