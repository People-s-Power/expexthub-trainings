const assert = require('node:assert/strict');
const { once } = require('node:events');
const { after, before, mock, test } = require('node:test');
const axios = require('axios');
const express = require('express');
const jwt = require('jsonwebtoken');
const { Types: { ObjectId } } = require('mongoose');
const Course = require('../models/courses.js');
const CoursePaymentPlan = require('../models/coursePaymentPlans.js');
const Transaction = require('../models/transactions.js');
const TutorEarning = require('../models/tutorEarning.js');
const User = require('../models/user.js');
const receiptDispatcher = require('../utils/emails/receiptDispatcher.js');

const owner = new ObjectId();
const outsider = new ObjectId();
const staff = new ObjectId();
const viewer = new ObjectId();
const admin = new ObjectId();
const student = new ObjectId();
const courseId = new ObjectId();
const planId = new ObjectId();
const redirectUrl = 'https://institute.example.test/courses/payment-success';
const secret = 'staff-balance-checkout-test';
let server;
let baseUrl;

before(async () => {
  process.env.JWT_SECRET = secret;
  process.env.FRONTEND_URL = new URL(redirectUrl).origin;
  mock.method(receiptDispatcher, 'sendPaymentReceiptOnce', async () => false);
  const app = express();
  app.use(express.json());
  app.use('/transactions', require('../routes/transactionRoute.js'));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}/transactions`;
});
after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  mock.restoreAll();
});

async function checkout({ actor = staff, role = 'affiliate', workspace = owner, amount = 7000, path = 'payment-records/initialize-balance-payment' } = {}) {
  const headers = {
    Authorization: `Bearer ${jwt.sign({ id: String(actor), role }, secret)}`,
    'Content-Type': 'application/json',
  };
  if (workspace) headers['X-Acting-Owner'] = String(workspace);
  const response = await fetch(`${baseUrl}/${path}`, {
    method: 'POST', headers, body: JSON.stringify({ courseId, studentId: student, amount, redirect_url: redirectUrl }),
  });
  return { status: response.status, body: await response.json() };
}

function fixtures(context, { withPlan = true, scholarship = false, paidInFull = false } = {}) {
  const membership = value => [{ ownerId: owner, status: 'accepted', privileges: [{ value, checked: true }] }];
  const provider = { _id: owner, role: 'provider', balance: 0 };
  const learner = { _id: student, role: 'client', fullname: 'Learner', email: 'learner@example.test', isVerified: true };
  const accounts = new Map([
    provider, learner, { _id: outsider, role: 'provider' }, { _id: admin, role: 'admin' },
    { _id: staff, role: 'affiliate', teamMembers: membership('Collect Payment Balance') },
    { _id: viewer, role: 'affiliate', teamMembers: membership('View Payments') },
  ].map(account => [String(account._id), account]));
  const course = { _id: courseId, instructorId: String(owner), title: 'Training', fee: 15000, enrollments: [{ user: student, scholarship }] };
  const firstPaymentAt = new Date();
  const plan = withPlan ? {
    _id: planId, courseId, userId: student, currency: 'NGN', status: 'active', accessStatus: 'active', __v: 0,
    totalAmountMinor: 1000000, amountPaidMinor: 300000, firstPaymentAt, lastPaymentAt: firstPaymentAt,
    settlementDueAt: new Date(Date.now() + 86400000), priceSnapshot: { courseTitle: course.title, courseFee: 10000 },
    installments: [{ number: 1, amountMinor: 300000, status: 'paid', txRef: 'first-payment', paidAt: firstPaymentAt }],
  } : null;
  const transactions = paidInFull ? [{ _id: new ObjectId(), userId: student, courseId, type: 'course_payment', status: 'successful', amount: course.fee }] : [];
  const charges = [];
  const gateway = { fail: false, status: 'pending' };

  context.mock.method(User.collection, 'findOne', async ({ _id }) => accounts.get(String(_id)) || null);
  context.mock.method(User.collection, 'findOneAndUpdate', async ({ _id }, update) => {
    assert.equal(String(_id), String(owner));
    provider.balance += update.$inc.balance;
    return provider;
  });
  context.mock.method(Course.collection, 'findOne', async ({ _id, $or }) => {
    if (String(_id) !== String(courseId)) return null;
    return !$or || $or.some(clause => clause.instructorId?.$in.includes(course.instructorId)) ? course : null;
  });
  context.mock.method(Course.collection, 'updateOne', async (filter) => {
    assert.ok(filter['enrollments.user'].$nin.some(candidate => String(candidate) === String(student)));
    return { matchedCount: 0, modifiedCount: 0 };
  });
  context.mock.method(TutorEarning.collection, 'aggregate', () => ({ toArray: async () => [] }));

  context.mock.method(CoursePaymentPlan.collection, 'findOne', async (filter) => {
    if (filter._id && String(filter._id) !== String(planId)) return null;
    if (filter.courseId && String(filter.courseId) !== String(courseId)) return null;
    if (filter.userId && String(filter.userId) !== String(student)) return null;
    return plan;
  });
  context.mock.method(CoursePaymentPlan.collection, 'findOneAndUpdate', async (filter, update) => {
    assert.equal(String(filter._id), String(planId));
    if (update.$push) {
      if (plan.status !== filter.status || plan.amountPaidMinor !== filter.amountPaidMinor
        || plan.installments.some(entry => entry.number === filter['installments.number'].$ne)) return null;
      plan.installments.push(update.$push.installments);
      plan.__v += update.$inc.__v;
      return plan;
    }
    const payment = plan.installments.find(entry => entry.number === filter.installments.$elemMatch.number && entry.status !== 'paid');
    if (!payment) return null;
    for (const [key, value] of Object.entries(update.$set)) {
      if (key.startsWith('installments.$.')) payment[key.split('.').at(-1)] = value;
      else plan[key] = value;
    }
    plan.amountPaidMinor += update.$inc.amountPaidMinor;
    return plan;
  });
  context.mock.method(CoursePaymentPlan.collection, 'updateOne', async (filter, { $set }) => {
    if (filter.installments) {
      const { txRef, status } = filter.installments.$elemMatch;
      const payment = plan.installments.find(entry => entry.txRef === txRef && entry.status === status);
      assert.ok(payment);
      payment.status = $set['installments.$.status'];
    } else Object.assign(plan, $set);
    return { matchedCount: 1, modifiedCount: 1 };
  });

  const findTransaction = filter => transactions.find(entry => (
    (!filter._id || String(entry._id) === String(filter._id))
    && (!filter.txRef || entry.txRef === filter.txRef)
    && (!filter.userId || String(entry.userId) === String(filter.userId))
    && (!filter.courseId || String(entry.courseId) === String(filter.courseId))
    && (!filter.type || (filter.type.$in ? filter.type.$in.includes(entry.type) : filter.type === entry.type))
    && (!filter.status || (filter.status.$ne ? entry.status !== filter.status.$ne : entry.status === filter.status))
  ));
  context.mock.method(Transaction.collection, 'findOne', async filter => findTransaction(filter) || null);
  context.mock.method(Transaction.collection, 'insertOne', async entry => {
    assert.ok(!findTransaction({ txRef: entry.txRef }));
    transactions.push(entry);
    return { acknowledged: true, insertedId: entry._id };
  });
  context.mock.method(Transaction.collection, 'updateOne', async (filter, { $set }) => {
    const entry = findTransaction(filter);
    if (!entry) return { matchedCount: 0, modifiedCount: 0 };
    for (const [key, value] of Object.entries($set)) {
      if (key === 'metadata.checkoutLink') entry.metadata.checkoutLink = value;
      else entry[key] = value;
    }
    return { matchedCount: 1, modifiedCount: 1 };
  });

  context.mock.method(axios, 'post', async (url, payload) => {
    assert.equal(url, 'https://api.flutterwave.com/v3/payments');
    charges.push(payload);
    if (gateway.fail) throw new Error('Mock gateway unavailable');
    return { data: { status: 'success', data: { link: `https://checkout.example.test/${payload.tx_ref}` } } };
  });
  context.mock.method(axios, 'get', async (url, { params }) => {
    assert.equal(url, 'https://api.flutterwave.com/v3/transactions/verify_by_reference');
    const charge = charges.find(entry => entry.tx_ref === params.tx_ref);
    assert.ok(charge);
    return { data: { status: 'success', data: { status: gateway.status, tx_ref: charge.tx_ref, amount: charge.amount, currency: charge.currency } } };
  });
  return { plan, transactions, charges, provider, learner, gateway, course };
}

test('staff installment checkout stays pending until a verified charge settles it once', async context => {
  const { plan, transactions, charges, provider, learner, gateway } = fixtures(context);
  context.mock.method(console, 'warn', () => {});
  const created = await checkout();
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.match(created.body.link, /^https:\/\/checkout\.example\.test\//);
  assert.equal(charges[0].customer.email, learner.email);
  assert.equal(charges[0].redirect_url, redirectUrl);
  assert.equal(charges[0].amount, 7000);
  assert.equal(String(transactions[0].userId), String(student));
  assert.equal(transactions[0].metadata.initiatedBy, String(staff));
  assert.equal(transactions[0].status, 'pending');
  assert.equal(plan.amountPaidMinor, 300000);
  assert.equal(provider.balance, 0);

  const retry = await checkout({ actor: student, role: 'client', workspace: null, path: `course-payment-plans/${planId}/payments` });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.link, created.body.link);
  assert.equal(charges.length, 1);

  const verifyUrl = `${baseUrl}/verify/${created.body.txRef}`;
  assert.equal((await fetch(verifyUrl)).status, 409);
  assert.equal(plan.amountPaidMinor, 300000);
  gateway.status = 'successful';
  assert.equal((await fetch(verifyUrl)).status, 200);
  assert.equal((await fetch(verifyUrl)).status, 200);
  assert.equal(plan.amountPaidMinor, 1000000);
  assert.equal(plan.status, 'completed');
  assert.equal(provider.balance, 6650);
});

test('an unpaid enrollment without a plan uses a full-fee checkout', async context => {
  const { transactions, charges, course, gateway, provider } = fixtures(context, { withPlan: false });
  context.mock.method(console, 'warn', () => {});
  const asAdmin = { actor: admin, role: 'admin', workspace: null };
  assert.equal((await checkout(asAdmin)).status, 400);
  const created = await checkout({ ...asAdmin, amount: course.fee });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(transactions[0].type, 'course_payment');
  assert.equal(transactions[0].status, 'pending');
  assert.equal(charges[0].amount, course.fee);
  const retry = await checkout({ ...asAdmin, amount: course.fee });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.txRef, created.body.txRef);
  assert.equal(charges.length, 1);
  assert.equal(provider.balance, 0);

  gateway.status = 'successful';
  assert.equal((await fetch(`${baseUrl}/verify/${created.body.txRef}`)).status, 200);
  assert.equal(transactions[0].status, 'successful');
  assert.equal(provider.balance, 14250);
  assert.equal((await checkout({ ...asAdmin, amount: course.fee })).status, 409);
  assert.equal(charges.length, 1);
});

test('simultaneous installment checkouts reserve the balance only once', async context => {
  const { charges, transactions, plan } = fixtures(context);
  const results = await Promise.all([checkout(), checkout()]);
  assert.equal(results.filter(result => result.status === 201).length, 1);
  assert.ok(results.every(result => [200, 201, 409].includes(result.status)));
  assert.equal(charges.length, 1);
  assert.equal(transactions.length, 1);
  assert.equal(plan.installments.length, 2);
  assert.equal(plan.amountPaidMinor, 300000);
});

test('view-only staff, unrelated providers and overpayments cannot open checkout', async context => {
  const { charges, transactions } = fixtures(context);
  assert.equal((await checkout({ actor: viewer })).status, 403);
  assert.equal((await checkout({ actor: outsider, role: 'provider', workspace: null })).status, 404);
  assert.equal((await checkout({ amount: 8000 })).status, 400);
  assert.equal(charges.length, 0);
  assert.equal(transactions.length, 0);
});

test('scholarships and already-paid enrollments cannot open checkout', async context => {
  const { charges, transactions, course } = fixtures(context, { scholarship: true, paidInFull: true });
  assert.match((await checkout()).body.message, /scholarship/);
  course.enrollments[0].scholarship = false;
  assert.match((await checkout()).body.message, /fully paid/);
  assert.equal(charges.length, 0);
  assert.equal(transactions.length, 1);
});

test('a failed gateway request releases the installment for retry without settling the balance', async context => {
  const { charges, transactions, plan, provider, gateway } = fixtures(context);
  context.mock.method(console, 'error', () => {});
  gateway.fail = true;
  assert.equal((await checkout()).status, 502);
  assert.equal(transactions[0].status, 'failed');
  assert.equal(plan.installments[1].status, 'failed');
  assert.equal(plan.amountPaidMinor, 300000);
  assert.equal(provider.balance, 0);
  gateway.fail = false;
  assert.equal((await checkout()).status, 201);
  assert.equal(charges.length, 2);
});
