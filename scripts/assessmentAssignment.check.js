const assert = require('node:assert/strict');
const { once } = require('node:events');
const { after, before, test } = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const Assessment = require('../models/assessment.js');
const Course = require('../models/courses.js');
const PaymentPlan = require('../models/coursePaymentPlans.js');
const Notification = require('../models/notifications.js');
const User = require('../models/user.js');
const router = require('../routes/assessments.js');

const id = (number) => number.toString(16).padStart(24, '0');
const objectId = (value) => new mongoose.Types.ObjectId(value);
const owner = id(1);
const instructor = id(2);
const otherOwner = id(3);
const admin = id(4);
const delegate = id(5);
const createOnly = id(6);
const enrolled = id(11);
const registered = id(12);
const onPlan = id(13);
const legacy = id(14);
const blocked = id(15);
const outsider = id(16);
const canceledPlan = id(17);
const deleted = id(18);
const validTheory = {
  title: 'Installation theory',
  type: 'theory',
  assesment: [{ question: 'Explain your approach.' }],
};
const validObjective = {
  title: 'Installation check',
  type: 'objective',
  assesment: [{ question: 'Pick the last option.', options: ['First', 'Repeat', 'Repeat'], correctAnswerIndex: 2 }],
};

let server;
let baseUrl;
const secret = 'assessment-regression-check-only';
before(async () => {
  process.env.JWT_SECRET = secret;
  process.env.NOTIFICATION_EMAIL_PASSWORD = 'unused-test-value';
  process.env.ASSESSMENT_PASS_MARK_PERCENT = '50';
  const app = express();
  app.use(express.json());
  app.use('/assessment', router);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}/assessment`;
});
after(() => new Promise((resolve) => server.close(resolve)));

async function request(path, { as, actingFor, method = 'GET', body } = {}) {
  const headers = {};
  if (as) headers.Authorization = `Bearer ${jwt.sign({ id: as }, secret)}`;
  if (actingFor) headers['X-Acting-Owner'] = actingFor;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}/${path}`, { method, headers, body: body && JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const create = (as, body, actingFor) => request('create-assessment', { as, actingFor, method: 'POST', body });
const assign = (as, assessmentId, studentId) => request(`assign/${assessmentId}`, { as, method: 'PUT', body: { studentId } });
const submit = (as, assessmentId, body) => request(`submit-assessment/${assessmentId}`, { as, method: 'POST', body });

function fixtures(context, { failNotification = false, failEmailFor } = {}) {
  const membership = (privileges) => [{ ownerId: owner, status: 'accepted', privileges: privileges.map((value) => ({ value, checked: true })) }];
  const accounts = new Map([
    [owner, { role: 'provider', fullname: 'Provider', email: 'provider@example.test' }],
    [instructor, { role: 'tutor', fullname: 'Instructor' }],
    [otherOwner, { role: 'provider', fullname: 'Other provider' }],
    [admin, { role: 'admin', fullname: 'Administrator' }],
    [delegate, { role: 'affiliate', teamMembers: membership(['Add Assessment', 'Send Assessment', 'Edit Assessment']) }],
    [createOnly, { role: 'team_member', teamMembers: membership(['Add Assessment']) }],
    [enrolled, { role: 'client', fullname: 'Enrolled', email: 'enrolled@example.test' }],
    [registered, { role: 'student', fullname: 'Registered without email', registeredBy: owner }],
    [onPlan, { role: 'student', fullname: 'On plan', email: 'plan@example.test' }],
    [legacy, { role: 'student', fullname: 'Legacy' }],
    [blocked, { role: 'student', fullname: 'Blocked', blocked: true, registeredBy: owner }],
    [outsider, { role: 'client', fullname: 'Outside the course', registeredBy: otherOwner }],
    [canceledPlan, { role: 'student', fullname: 'Canceled plan' }],
  ].map(([key, account]) => [key, { ...account, _id: objectId(key) }]));
  const owned = id(101);
  const foreign = id(102);
  const courses = [
    { _id: objectId(owned), instructorId: owner, assignedTutors: [objectId(instructor)],
      enrollments: [{ user: objectId(enrolled) }, { user: objectId(blocked) }],
      enrolledStudents: [objectId(enrolled), objectId(legacy), objectId(deleted)] },
    { _id: objectId(foreign), instructorId: objectId(otherOwner), assignedTutors: [], enrolledStudents: [objectId(outsider)] },
  ];
  const plans = [
    { courseId: owned, userId: onPlan, status: 'active' },
    { courseId: owned, userId: canceledPlan, status: 'cancelled' },
    { courseId: foreign, userId: outsider, status: 'completed' },
  ];
  const assessments = new Map();
  const notifications = [];
  const mail = [];
  const cursor = (records) => ({ toArray: async () => records });
  const inSet = (value, values) => values.some((candidate) => String(candidate) === String(value));
  const sameBson = (left, right) => typeof left === typeof right && String(left) === String(right);

  context.mock.method(User.collection, 'findOne', async ({ _id }) => accounts.get(String(_id)) || null);
  context.mock.method(User.collection, 'find', (filter) => cursor([...accounts.values()].filter((account) => (
    filter.role.$in.includes(account.role) && account.blocked !== filter.blocked.$ne
    && (!filter._id || inSet(account._id, filter._id.$in))
    && (!filter.$or || filter.$or.some((clause) => clause.registeredBy
      ? account.registeredBy === String(clause.registeredBy)
      : inSet(account._id, clause._id.$in)))
  ))));
  context.mock.method(Course.collection, 'distinct', async (field, filter) => {
    assert.equal(field, '_id');
    return courses.filter((course) => filter.$or.some((clause) => (
      clause.instructorId?.$in.some((candidate) => sameBson(course.instructorId, candidate))
      || clause.assignedTutors?.$in.some((candidate) => course.assignedTutors.some((tutor) => sameBson(tutor, candidate)))
    ))).map((course) => course._id);
  });
  context.mock.method(Course.collection, 'find', ({ _id }) => cursor(courses.filter((course) => inSet(course._id, _id.$in))));
  context.mock.method(PaymentPlan.collection, 'distinct', async (field, filter) => {
    assert.equal(field, 'userId');
    return plans.filter((plan) => inSet(plan.courseId, filter.courseId.$in) && filter.status.$in.includes(plan.status)
      && (!filter.userId || inSet(plan.userId, filter.userId.$in))).map((plan) => objectId(plan.userId));
  });

  const matching = (filter) => [...assessments.values()].filter((assessment) => (
    (!filter._id || String(assessment._id) === String(filter._id))
    && (!filter.tutor || String(assessment.tutor) === String(filter.tutor))
    && (!filter.assignedStudents || (filter.assignedStudents.$ne
      ? !inSet(filter.assignedStudents.$ne, assessment.assignedStudents)
      : inSet(filter.assignedStudents, assessment.assignedStudents)))
    && (filter.__v === undefined || filter.__v === assessment.__v)
    && (!filter.responses || !inSet(filter.responses.$not.$elemMatch.student, assessment.responses.map((entry) => entry.student)))
  ));
  context.mock.method(Assessment.collection, 'insertOne', async (assessment) => {
    assessments.set(String(assessment._id), assessment);
    return { acknowledged: true, insertedId: assessment._id };
  });
  context.mock.method(Assessment.collection, 'find', (filter) => cursor(matching(filter)));
  context.mock.method(Assessment.collection, 'findOne', async (filter) => matching(filter)[0] || null);
  context.mock.method(Assessment.collection, 'findOneAndUpdate', async (filter, update) => {
    const [assessment] = matching(filter);
    if (!assessment) return null;
    if (update.$addToSet) assessment.assignedStudents.push(update.$addToSet.assignedStudents);
    if (update.$set) Object.assign(assessment, update.$set);
    if (update.$inc) assessment.__v += update.$inc.__v;
    return assessment;
  });
  context.mock.method(Assessment.collection, 'updateOne', async (filter, update) => {
    const [assessment] = matching(filter);
    if (!assessment) return { modifiedCount: 0 };
    assessment.responses.push(update.$push.responses);
    return { modifiedCount: 1 };
  });
  context.mock.method(Assessment.collection, 'deleteOne', async (filter) => {
    const [assessment] = matching(filter);
    return { deletedCount: assessment && assessments.delete(String(assessment._id)) ? 1 : 0 };
  });
  context.mock.method(Notification.collection, 'insertMany', async (documents) => {
    if (failNotification) throw new Error('Notification service unavailable');
    notifications.push(...documents);
    return { insertedCount: documents.length };
  });
  context.mock.method(nodemailer, 'createTransport', () => ({
    sendMail: async (options) => {
      mail.push(options);
      if (options.to === failEmailFor) throw new Error('Mail delivery failed');
    },
  }));
  const errors = context.mock.method(console, 'error', () => {});

  return { accounts, assessments, notifications, mail, errors };
}

const sorted = (students) => students.map((student) => student._id).sort();

test('recipient list matches tutor enrollment, registrations and legacy/payment records', async (context) => {
  fixtures(context);
  const providerList = await request('recipients', { as: owner });
  assert.equal(providerList.status, 200);
  assert.deepEqual(sorted(providerList.body.students), [enrolled, registered, onPlan, legacy]);
  const assignedTutorList = await request('recipients', { as: instructor });
  assert.deepEqual(sorted(assignedTutorList.body.students), [enrolled, onPlan, legacy]);
  const adminList = await request('recipients', { as: admin });
  assert.deepEqual(sorted(adminList.body.students), [enrolled, registered, onPlan, legacy, outsider, canceledPlan]);
});

test('creates once with deduplicated students, even without email or on mail failure', async (context) => {
  const { assessments, notifications, mail, errors } = fixtures(context, { failEmailFor: 'enrolled@example.test' });
  const created = await create(owner, {
    ...validTheory,
    tutor: otherOwner,
    responses: [{ student: outsider, score: 100 }],
    assignedStudents: [enrolled, onPlan, enrolled.toUpperCase(), registered],
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.assignedCount, 3);
  const stored = assessments.get(created.body.assessments._id);
  assert.equal(String(stored.tutor), owner);
  assert.deepEqual(stored.assignedStudents.map(String), [enrolled, onPlan, registered]);
  assert.equal(stored.responses.length, 0);
  assert.deepEqual(notifications.map((entry) => String(entry.userId)).sort(), [enrolled, registered, onPlan]);
  assert.ok(notifications.every((entry) => entry.contentId === created.body.assessments._id && !entry.read));
  assert.deepEqual(mail.map((entry) => entry.to).sort(), ['enrolled@example.test', 'plan@example.test']);
  assert.equal(errors.mock.callCount(), 1);
});

test('invalid and stale recipient selections never partially save or notify', async (context) => {
  const { accounts, assessments, notifications, mail } = fixtures(context);
  const roster = await request('recipients', { as: owner });
  assert.ok(roster.body.students.some((student) => student._id === enrolled));
  accounts.delete(enrolled);
  for (const assignedStudents of [null, '', [1], ['not-an-id'], Array.from({ length: 101 }, (_, index) => id(index + 500))]) {
    assert.equal((await create(owner, { ...validTheory, assignedStudents })).status, 400);
  }
  for (const unavailable of [enrolled, blocked, deleted, outsider, otherOwner, canceledPlan]) {
    const response = await create(owner, { ...validTheory, assignedStudents: [registered, unavailable] });
    assert.equal(response.status, 422);
    assert.equal(response.body.code, 'ASSESSMENT_RECIPIENTS_UNAVAILABLE');
  }
  assert.equal(assessments.size, 0);
  assert.equal(notifications.length, 0);
  assert.equal(mail.length, 0);
});

test('requires the appropriate privileges and scopes delegated assignments to the workspace', async (context) => {
  const { accounts, assessments } = fixtures(context);
  assert.equal((await request('recipients')).status, 401);
  assert.equal((await create(enrolled, validTheory)).status, 403);
  assert.equal((await request('recipients', { as: createOnly, actingFor: owner })).status, 403);
  assert.equal((await create(createOnly, { ...validTheory, assignedStudents: [enrolled] }, owner)).status, 403);
  assert.equal((await create(createOnly, validTheory, owner)).status, 200);
  assert.equal((await create(delegate, { ...validTheory, assignedStudents: [outsider] }, owner)).status, 422);
  const created = await create(delegate, { ...validTheory, assignedStudents: [enrolled] }, owner);
  assert.equal(created.status, 200);
  assert.equal(String(assessments.get(created.body.assessments._id).tutor), owner);
  accounts.get(delegate).teamMembers = [];
  assert.equal((await request('recipients', { as: delegate, actingFor: owner })).status, 403);
});

test('legacy single-student assignment is still available and does not re-notify on repeats', async (context) => {
  const { assessments, notifications, mail } = fixtures(context);
  const created = await create(owner, { ...validTheory, assignedStudents: [] });
  assert.equal(created.body.assignedCount, 0);
  const assessmentId = created.body.assessments._id;
  assert.deepEqual(assessments.get(assessmentId).assignedStudents, []);
  const [first, second] = await Promise.all([assign(owner, assessmentId, enrolled), assign(owner, assessmentId, enrolled)]);
  assert.deepEqual([first.status, second.status], [200, 200]);
  assert.deepEqual(assessments.get(assessmentId).assignedStudents.map(String), [enrolled]);
  assert.equal(notifications.length, 1);
  assert.equal(mail.length, 1);
});

test('notification failure does not roll back the assignment or suppress email', async (context) => {
  const { assessments, mail, errors } = fixtures(context, { failNotification: true });
  const created = await create(owner, { ...validTheory, assignedStudents: [enrolled] });
  assert.equal(created.status, 200);
  assert.deepEqual(assessments.get(created.body.assessments._id).assignedStudents.map(String), [enrolled]);
  assert.equal(mail.length, 1);
  assert.equal(errors.mock.callCount(), 1);
});

test('selected learners can list and take the assessment, and other learners cannot', async (context) => {
  fixtures(context);
  const created = await create(owner, { ...validObjective, assignedStudents: [enrolled, registered] });
  const assessmentId = created.body.assessments._id;
  const assigned = await request('my-assessment', { as: enrolled });
  assert.equal(assigned.status, 200);
  assert.deepEqual(assigned.body.myAssesment.map((assessment) => assessment._id), [assessmentId]);
  const notAssigned = await request('my-assessment', { as: legacy });
  assert.deepEqual(notAssigned.body.myAssesment, []);
  assert.equal((await request(`my-assessment/${enrolled}`, { as: legacy })).status, 403);
  const take = await request(`take/${assessmentId}`, { as: registered });
  assert.equal(take.status, 200);
  assert.deepEqual(Object.keys(take.body.assessment.assesment[0]).sort(), ['_id', 'options', 'question']);
  assert.ok(!('responses' in take.body.assessment) && !('assignedStudents' in take.body.assessment));
  assert.equal((await request(`take/${assessmentId}`, { as: legacy })).status, 404);
  assert.equal((await request(`single/${assessmentId}`, { as: enrolled })).status, 403);
  assert.equal((await request(`take/${assessmentId}`, { as: blocked })).status, 403);
  assert.equal((await submit(legacy, assessmentId, { answers: ['Repeat'] })).status, 404);
});

test('grades objective attempts server-side and accepts only one submission per learner', async (context) => {
  const { assessments } = fixtures(context);
  const created = await create(owner, { ...validObjective, assignedStudents: [enrolled, registered] });
  const assessment = created.body.assessments;
  const body = {
    studentId: registered,
    score: 100,
    version: 0,
    answers: [{ questionId: assessment.assesment[0]._id, optionIndex: 2, answer: 'Repeat' }],
  };
  const attempts = await Promise.all([submit(enrolled, assessment._id, body), submit(enrolled, assessment._id, body)]);
  assert.deepEqual(attempts.map((attempt) => attempt.status).sort(), [201, 409]);
  assert.equal(attempts.find((attempt) => attempt.status === 201).body.score, 1);
  const stored = assessments.get(assessment._id);
  assert.equal(stored.responses.length, 1);
  assert.equal(String(stored.responses[0].student), enrolled);
  assert.equal(stored.responses[0].answers[0].optionIndex, 2);
  const result = await request(`my-result/${assessment._id}`, { as: enrolled });
  assert.equal(result.body.result.score, 1);
  assert.equal((await request(`my-result/${assessment._id}`, { as: registered })).status, 404);
  const list = await request('my-assessment', { as: enrolled });
  assert.equal(list.body.myAssesment[0].submitted, true);
  assert.equal((await request(`take/${assessment._id}`, { as: enrolled })).body.code, 'ASSESSMENT_ALREADY_SUBMITTED');
});

test('editing preserves recipients and rejects attempts using stale questions', async (context) => {
  const { assessments } = fixtures(context);
  const created = await create(owner, { ...validTheory, assignedStudents: [enrolled] });
  const assessment = created.body.assessments;
  const edit = await request(`edit/${assessment._id}`, {
    as: owner, method: 'PUT', body: { title: 'Edited', assignedStudents: [outsider], tutor: otherOwner, responses: [] },
  });
  assert.equal(edit.status, 200);
  const stored = assessments.get(assessment._id);
  assert.deepEqual(stored.assignedStudents.map(String), [enrolled]);
  assert.equal(String(stored.tutor), owner);
  assert.equal((await submit(enrolled, assessment._id, { version: 0, answers: ['My answer'] })).body.code, 'ASSESSMENT_CHANGED');
  assert.equal((await submit(enrolled, assessment._id, { version: 1, answers: [' '] })).status, 400);
  const submission = await submit(enrolled, assessment._id, { version: 1, answers: ['My answer'] });
  assert.equal(submission.status, 201);
  assert.equal(submission.body.score, null);
  assert.equal(stored.responses[0].score, undefined);
});

test('assessment management remains private to the owner and authorized delegates', async (context) => {
  const { assessments } = fixtures(context);
  const created = await create(owner, { ...validTheory, assignedStudents: [enrolled] });
  const assessmentId = created.body.assessments._id;
  const unrelated = await request('get-assessment-questions', { as: instructor });
  assert.deepEqual(unrelated.body.assessmentQuestions, []);
  assert.equal((await request(`single/${assessmentId}`, { as: instructor })).status, 404);
  assert.equal((await assign(instructor, assessmentId, onPlan)).status, 404);
  assert.equal((await request(`edit/${assessmentId}`, { as: instructor, method: 'PUT', body: { title: 'Not mine' } })).status, 404);
  assert.equal((await request(`delete/${assessmentId}`, { as: instructor, method: 'DELETE' })).status, 404);
  assert.equal((await request(`edit/${assessmentId}`, { as: delegate, actingFor: owner })).status, 200);
  assert.equal((await request(`single/${assessmentId}`, { as: delegate, actingFor: owner })).status, 403);
  assert.equal((await request(`single/${assessmentId}`, { as: admin })).status, 200);
  assert.deepEqual(assessments.get(assessmentId).assignedStudents.map(String), [enrolled]);
});
