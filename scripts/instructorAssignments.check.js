// Requires a local MongoDB instance: node scripts/instructorAssignments.check.js [port]
// Uses a disposable database to exercise the real aggregation and route guards.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { after, before, test } = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const Course = require('../models/courses.js');
const TutorEarning = require('../models/tutorEarning.js');
const User = require('../models/user.js');
const router = require('../routes/tutorEarningRoute.js');

const id = (number) => new mongoose.Types.ObjectId(number.toString(16).padStart(24, '0'));
const owner = id(1);
const otherOwner = id(2);
const admin = id(3);
const delegate = id(4);
const legacyDelegate = id(5);
const ungranted = id(6);
const earningTutor = id(7);
const newTutor = id(8);
const otherTutor = id(9);
const emptyOwner = id(10);
const learner = id(11);
const intro = id(20);
const advanced = id(21);
const otherCourse = id(22);
const secret = 'instructor-assignments-check-only';
const membership = (value) => [{ ownerId: owner, status: 'accepted', privileges: [{ value, checked: true }] }];
let server;

before(async () => {
  const port = Number(process.argv[2] || 27017);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, 'Expected a local MongoDB port');
  await mongoose.connect(`mongodb://127.0.0.1:${port}`, {
    dbName: `instructor_assignments_${randomUUID().replace(/-/g, '')}`,
    serverSelectionTimeoutMS: 5000,
    autoIndex: false,
    autoCreate: false,
  });
  await User.collection.insertMany([
    { _id: owner, role: 'provider', fullname: 'Primary provider' },
    { _id: otherOwner, role: 'provider', fullname: 'Other provider' },
    { _id: admin, role: 'admin', teamMembers: membership('Access My Instructors') },
    { _id: delegate, role: 'affiliate', teamMembers: membership('Access My Instructors') },
    { _id: legacyDelegate, role: 'affiliate', teamMembers: membership('View Payments') },
    { _id: ungranted, role: 'affiliate', teamMembers: membership('Send Email') },
    { _id: earningTutor, role: 'tutor', fullname: 'Ada', email: 'ada@example.test' },
    { _id: newTutor, role: 'provider', fullname: 'Grace', email: 'grace@example.test' },
    { _id: otherTutor, role: 'tutor', fullname: 'Sam' },
    { _id: emptyOwner, role: 'provider' },
    { _id: learner, role: 'student' },
  ]);
  await Course.collection.insertMany([
    { _id: intro, instructorId: owner, title: 'Intro', assignedTutors: [earningTutor, newTutor, String(newTutor)] },
    { _id: advanced, instructorId: String(owner), title: 'Advanced', approved: false, fee: 0,
      assignedTutors: [{ _id: String(newTutor) }, null, 'invalid'] },
    { _id: otherCourse, instructorId: String(otherOwner), title: 'Other course',
      assignedTutors: [owner, newTutor, otherTutor] },
    { _id: id(23), instructorId: owner, title: 'No tutors', assignedTutors: [] },
  ]);
  await TutorEarning.collection.insertOne({
    tutorId: earningTutor, providerId: owner, studentId: learner, courseId: intro,
    earningRef: 'assignment-check-earning', sourceTransaction: 'assignment-check-payment',
    baseAmount: 100000, amount: 20000, status: 'available', rateType: 'percentage', rateValue: 20,
  });

  process.env.JWT_SECRET = secret;
  const app = express();
  app.use('/tutor-earnings', router);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try {
    if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  } finally {
    await mongoose.disconnect();
  }
});

async function request(path, { user, role = 'provider', actingFor, status = 200 } = {}) {
  const headers = {};
  if (user) headers.Authorization = `Bearer ${jwt.sign({ id: String(user), role }, secret)}`;
  if (actingFor) headers['X-Acting-Owner'] = String(actingFor);
  const response = await fetch(`http://127.0.0.1:${server.address().port}/tutor-earnings/${path}`, { headers });
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

const assignments = (options, query = '') => request(`assignments${query}`, options);

test('lists the owner roster, including a tutor without earnings and legacy assignments', async () => {
  const roster = await assignments({ user: owner }, `?ownerId=${otherOwner}`);
  assert.deepEqual(roster.records, [
    { id: String(earningTutor), fullname: 'Ada', courses: [{ id: String(intro), title: 'Intro' }] },
    { id: String(newTutor), fullname: 'Grace', courses: [
      { id: String(advanced), title: 'Advanced' }, { id: String(intro), title: 'Intro' },
    ] },
  ]);
  const earnings = await request('instructors', { user: owner });
  assert.deepEqual(earnings.records.map(({ tutor }) => tutor.id), [String(earningTutor)]);
});

test('paginates distinct instructors without splitting their courses and handles an empty roster', async () => {
  const first = await assignments({ user: owner }, '?limit=1');
  const second = await assignments({ user: owner }, '?limit=1&page=2');
  assert.deepEqual(first.pagination, { page: 1, limit: 1, total: 2, pages: 2 });
  assert.deepEqual(second.pagination, { page: 2, limit: 1, total: 2, pages: 2 });
  assert.deepEqual(first.records.map((row) => row.id), [String(earningTutor)]);
  assert.equal(second.records.length, 1);
  assert.equal(second.records[0].id, String(newTutor));
  assert.equal(second.records[0].courses.length, 2);
  const empty = await assignments({ user: emptyOwner });
  assert.deepEqual(empty.records, []);
  assert.equal(empty.pagination.total, 0);
});

test('keeps delegated and platform-wide access separate', async () => {
  const ownerView = await assignments({ user: owner });
  for (const user of [delegate, legacyDelegate]) {
    assert.deepEqual(await assignments({ user, role: 'affiliate', actingFor: owner }), ownerView);
  }
  assert.deepEqual(await request('admin/assignments', { user: admin, role: 'admin', actingFor: owner }), ownerView);
  const platform = await request('admin/assignments', { user: admin, role: 'admin' });
  assert.equal(platform.pagination.total, 4);
  assert.ok(platform.records.some((row) => row.id === String(otherTutor)));
  const grace = platform.records.find((row) => row.id === String(newTutor));
  assert.deepEqual(grace.courses.map(({ provider }) => provider.fullname), [
    'Primary provider', 'Primary provider', 'Other provider',
  ]);
  await assignments({ status: 401 });
  await assignments({ user: learner, role: 'student', status: 403 });
  await assignments({ user: ungranted, role: 'affiliate', actingFor: owner, status: 403 });
  await request('admin/assignments', { user: owner, status: 403 });
});

test('removing an assignment removes the roster entry but keeps earned commission', async () => {
  await Course.collection.updateOne({ _id: intro }, { $pull: { assignedTutors: earningTutor } });
  const roster = await assignments({ user: owner });
  assert.deepEqual(roster.records.map((row) => row.id), [String(newTutor)]);
  const earnings = await request('instructors', { user: owner });
  assert.deepEqual(earnings.records.map(({ tutor }) => tutor.id), [String(earningTutor)]);
  const { summary } = await request('summary', { user: owner });
  assert.equal(summary.commission, 200);
});
