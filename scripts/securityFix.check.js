// Local smoke test for the security fix (no database: requests that pass auth may 500, that's fine).
process.env.JWT_SECRET = 'test-secret';
process.env.GOOGLE_CLIENT_ID = 'cid';
process.env.GOOGLE_CLIENT_SECRET = 'csec';
process.env.SERVER_URL = 'http://localhost:4999/';
process.env.TRAINING_URL = 'https://trainings.experthubllc.com';
const express = require('express');
const passport = require('passport');
const jwt = require('jsonwebtoken');
const http = require('http');
const app = express();
app.use(express.json());
app.use(passport.initialize());
app.use('/auth', require('../routes/authRoute.js'));
app.use('/events', require('../routes/eventRoute.js'));
const S = require('../utils/googleOAuthState.js');
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const req = (method, path, { body, token } = {}) => new Promise((resolve) => {
  const data = body ? JSON.stringify(body) : null;
  const r = http.request({ host: '127.0.0.1', port: 4999, method, path, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) } }, (res) => {
    let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', body: b }));
  });
  r.on('error', (e) => resolve({ status: 0, body: String(e) }));
  if (data) r.write(data); r.end();
});
const ID = '6b2127782fc96a6f9af830c7', U = '6788fad41ab3dfc1580e9399';
const student = jwt.sign({ id: '64beb56cb585e627382e4dd8', role: 'student' }, 'test-secret');
const server = app.listen(4999, async () => {
  // helpers
  ok(S.safeRedirectTarget('https://evil.com/x') === '/', 'absolute foreign redirect -> /');
  ok(S.safeRedirectTarget('https://trainings.experthubllc.com/auth/login') === 'https://trainings.experthubllc.com/auth/login', 'own-site redirect kept');
  ok(S.safeRedirectTarget('//evil.com') === '/', 'protocol-relative redirect -> /');
  ok(S.safeRedirectTarget('/tutor/profile') === '/tutor/profile', 'relative redirect kept');
  ok(S.readState(Buffer.from(JSON.stringify({ link: U })).toString('base64')).link === undefined, 'old unsigned state cannot link');
  ok(S.readState(S.signState({ link: U })).link === U, 'signed state round-trips');
  ok(S.readLinkToken(S.issueLinkToken(U)) === U, 'link token round-trips');
  ok(S.readLinkToken(jwt.sign({ id: U }, 'test-secret')) === null, 'a normal session JWT is not a link token');
  // google routes
  let r = await req('GET', `/auth/google?link=${U}&redirectUrl=dashboard`);
  ok(r.status === 302 && r.location.startsWith('https://trainings.experthubllc.com/auth/login?error='), 'bare link=<id> is refused');
  r = await req('GET', `/auth/google?linkToken=${S.issueLinkToken(U)}&redirectUrl=https://evil.com`);
  const st = new URL(r.location).searchParams.get('state');
  const dec = S.readState(st);
  ok(r.status === 302 && r.location.startsWith('https://accounts.google.com/') && dec.link === U && dec.redirectUrl === '/', 'link token accepted, state signed, evil redirect dropped');
  r = await req('GET', '/auth/google?redirectUrl=https://trainings.experthubllc.com/auth/login');
  ok(r.status === 302 && S.readState(new URL(r.location).searchParams.get('state')).link === false, 'plain Google sign-in still works');
  r = await req('POST', '/auth/google/link-intent');
  ok(r.status === 401, 'link-intent needs a session');
  r = await req('POST', '/auth/google/link-intent', { token: student });
  ok(r.status === 200 && S.readLinkToken(JSON.parse(r.body).linkToken) === '64beb56cb585e627382e4dd8', 'link-intent issues a token for the caller only');
  // events: no session
  for (const [m, p] of [['PUT', `/events/edit/${ID}`], ['DELETE', `/events/delete/${ID}`], ['POST', `/events/add-event/${U}`], ['POST', '/events/reminder'], ['GET', `/events/notify-live/${ID}`], ['PUT', `/events/enroll/${ID}`], ['GET', `/events/enrolled/${ID}`]]) {
    r = await req(m, p, { body: { title: 'x', id: U } });
    ok(r.status === 401, `${m} ${p} without session -> 401 (got ${r.status})`);
  }
  // events: a student session
  for (const [m, p] of [['PUT', `/events/edit/${ID}`], ['DELETE', `/events/delete/${ID}`], ['POST', '/events/reminder']]) {
    r = await req(m, p, { body: { title: 'x' }, token: student });
    ok(r.status === 403, `${m} ${p} as student -> 403 (got ${r.status})`);
  }
  r = await req('PUT', `/events/enroll/${ID}`, { body: { id: U }, token: student });
  ok(r.status === 403, `student enrolling someone else -> 403 (got ${r.status})`);
  console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
  server.close(); process.exit(fails ? 1 : 0);
});
