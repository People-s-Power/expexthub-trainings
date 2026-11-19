// Delegated appointment writes use action grants and the acting provider scope.
//
//   node scripts/appointmentActions.check.js

const mongoose = require('mongoose');
const User = require('../models/user.js');
const Appointment = require('../models/appointment.js');
const Notification = require('../models/notifications.js');
Notification.create = async () => ({});
const reminderModule = require.resolve('../utils/sendEmailReminder.js');
require.cache[reminderModule] = {
  id: reminderModule,
  filename: reminderModule,
  loaded: true,
  exports: { sendEmailReminder: async () => ({}) },
};
const controller = require('../controllers/appointmentController.js');
const delegatedAction = require('../middlewares/delegatedAction.js');

const PROVIDER = 'a'.repeat(24);
const MEMBER = 'b'.repeat(24);
const OTHER = 'c'.repeat(24);
const APPOINTMENT = 'd'.repeat(24);
const FOREIGN = 'e'.repeat(24);

const documents = {
  [PROVIDER]: {
    _id: PROVIDER,
    fullname: 'Provider',
    days: [],
    mode: [],
    async save() {},
  },
};

const appointments = {
  [APPOINTMENT]: { _id: APPOINTMENT, from: PROVIDER, to: OTHER },
  [FOREIGN]: { _id: FOREIGN, from: OTHER, to: MEMBER },
};

const ownerRecord = {
  _id: PROVIDER,
  role: 'provider',
  fullname: 'Provider',
  premiumPlan: 'pro',
};
const actorRecords = {
  [MEMBER]: {
    _id: MEMBER,
    role: 'affiliate',
    fullname: 'Member',
    teamMembers: [{
      ownerId: PROVIDER,
      status: 'accepted',
      privileges: [
        { value: 'Create and set appointment', checked: true },
        { value: 'Handle appointments', checked: true },
      ],
    }],
  },
  [OTHER]: {
    _id: OTHER,
    role: 'student',
    fullname: 'Ungranted',
    teamMembers: [{ ownerId: PROVIDER, status: 'accepted', privileges: [] }],
  },
};

let created = null;
let updated = null;
let deleted = null;
let lookedUpUser = null;

User.findById = async (id) => {
  lookedUpUser = String(id);
  return documents[String(id)] || { _id: id, fullname: String(id), email: 'person@example.com' };
};
Appointment.create = async (record) => {
  created = record;
  return { ...record, _id: new mongoose.Types.ObjectId(), async save() {} };
};
Appointment.findById = async (id) => appointments[String(id)] || null;
Appointment.updateOne = async (filter, changes) => {
  updated = { filter, changes };
  return { acknowledged: true, modifiedCount: 1 };
};
Appointment.deleteOne = async (filter) => {
  deleted = filter;
  return { deletedCount: 1 };
};

const call = (handler, req) =>
  new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body }); return this; },
    };
    try { handler(req, res).catch(reject); } catch (error) { reject(error); }
  });

const callMiddleware = (middleware, req) =>
  new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ next: false, status: this.statusCode, body, req }); return this; },
    };
    try {
      middleware(req, res, () => resolve({ next: true, status: 200, req }));
    } catch (error) {
      reject(error);
    }
  });

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`ok   ${name}`);
  else { failed += 1; console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`); }
};

async function main() {
  // The action middleware uses `.select()` while controller lookups await
  // `findById()` directly, so swap in its tiny resolver stand-in for these
  // authorization checks and restore the controller stub afterwards.
  const controllerFindById = User.findById;
  User.findById = (id) => ({
    select: async () => String(id) === PROVIDER ? ownerRecord : actorRecords[String(id)] || null,
  });
  const delegatedCreate = await callMiddleware(delegatedAction('Create and set appointment'), {
    user: { id: MEMBER, role: 'affiliate' },
    headers: { 'x-acting-owner': PROVIDER },
  });
  check('a granted delegate passes the create-action gate', delegatedCreate.next);
  check('and the gate publishes the provider scope', delegatedCreate.req.scopeUserId === PROVIDER);

  const ungrantedCreate = await callMiddleware(delegatedAction('Create and set appointment'), {
    user: { id: OTHER, role: 'student' },
    headers: { 'x-acting-owner': PROVIDER },
  });
  check('an acting member without the create grant is refused', !ungrantedCreate.next && ungrantedCreate.status === 403);

  const learnerCreate = await callMiddleware(delegatedAction('Create and set appointment'), {
    user: { id: OTHER, role: 'student' },
    headers: {},
  });
  check('an ordinary learner may still book without a team grant', learnerCreate.next);
  check('and stays scoped to their own account', learnerCreate.req.scopeUserId === OTHER);

  const pendingActor = 'f'.repeat(24);
  actorRecords[pendingActor] = {
    _id: pendingActor,
    role: 'student',
    fullname: 'Pending',
    teamMembers: [{
      ownerId: PROVIDER,
      status: 'pending',
      privileges: [{ value: 'Create and set appointment', checked: true }],
    }],
  };
  const pendingCreate = await callMiddleware(delegatedAction('Create and set appointment'), {
    user: { id: pendingActor, role: 'student' },
    headers: { 'x-acting-owner': PROVIDER },
  });
  check('a pending membership cannot use an appointment action grant', !pendingCreate.next && pendingCreate.status === 403);
  User.findById = controllerFindById;

  const date = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const booked = await call(controller.bookAppointment, {
    user: { id: MEMBER, role: 'affiliate' },
    scopeUserId: PROVIDER,
    actingOwner: ownerRecord,
    body: { to: OTHER, mode: 'phone', category: 'Enquiries', reason: 'Planning', date, time: '12:00' },
  });
  check('a delegated booking succeeds', booked.status === 200, booked.body?.message);
  check('and is created from the provider, not the member', String(created?.from) === PROVIDER, String(created?.from));

  const availability = await call(controller.updateUserAvailability, {
    user: { id: MEMBER, role: 'affiliate' },
    scopeUserId: PROVIDER,
    actingOwner: ownerRecord,
    params: { id: PROVIDER },
    body: { days: [{ day: 'Monday' }], mode: [{ name: 'phone' }], room: '', location: '' },
  });
  check('delegated availability updates the selected provider', availability.status === 200 && lookedUpUser === PROVIDER);

  const wrongAvailability = await call(controller.updateUserAvailability, {
    user: { id: MEMBER, role: 'affiliate' },
    scopeUserId: PROVIDER,
    actingOwner: ownerRecord,
    params: { id: OTHER },
    body: {},
  });
  check('and cannot be redirected to another account by the path', wrongAvailability.status === 403);

  const edited = await call(controller.editAppointmet, {
    user: { id: MEMBER, role: 'affiliate' },
    scopeUserId: PROVIDER,
    actingOwner: ownerRecord,
    params: { id: APPOINTMENT },
    body: { reason: 'Updated', from: OTHER, to: MEMBER },
  });
  check('a provider participant appointment can be edited by its delegate', edited.status === 200);
  check('but participant ids from the browser are discarded', !('from' in updated.changes) && !('to' in updated.changes));

  const foreignEdit = await call(controller.editAppointmet, {
    user: { id: MEMBER, role: 'affiliate' },
    scopeUserId: PROVIDER,
    actingOwner: ownerRecord,
    params: { id: FOREIGN },
    body: { reason: 'Not ours' },
  });
  check('an appointment outside the provider diary cannot be edited', foreignEdit.status === 403);

  const removed = await call(controller.deleteAppointment, {
    user: { id: MEMBER, role: 'affiliate' },
    scopeUserId: PROVIDER,
    actingOwner: ownerRecord,
    params: { id: APPOINTMENT },
  });
  check('a provider participant appointment can be deleted by its delegate', removed.status === 200);
  check('and the deletion targets only that appointment', String(deleted?._id) === APPOINTMENT);

  const foreignDelete = await call(controller.deleteAppointment, {
    user: { id: MEMBER, role: 'affiliate' },
    scopeUserId: PROVIDER,
    actingOwner: ownerRecord,
    params: { id: FOREIGN },
  });
  check('an appointment outside the provider diary cannot be deleted', foreignDelete.status === 403);

  if (failed) process.exit(1);
  console.log('appointment writes stay inside the selected provider workspace');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
