// Delegated page grants and their legacy aliases.
//
//   node scripts/pageAccess.check.js

// No database or network. This drives the shared acting-owner resolver directly
// so route middleware and controllers inherit one proven decision.

const User = require('../models/user.js');
const { resolveForOwner } = require('../utils/actingOwner.js');
const { ACCESS_GRANTS } = require('../utils/accessPrivileges.js');

const PROVIDER = 'a'.repeat(24);
const NEW_ADMISSIONS = 'b'.repeat(24);
const LEGACY_PAYMENTS = 'c'.repeat(24);
const NEW_INSTRUCTORS = 'd'.repeat(24);
const UNGRANTED = 'e'.repeat(24);
const PENDING = 'f'.repeat(24);
const ADMIN_MEMBER = '1'.repeat(24);

const flag = (value, checked = true) => ({ value, checked });
const member = (id, privileges, status = 'accepted') => ({
  _id: id,
  role: 'affiliate',
  fullname: id,
  teamMembers: [{ ownerId: PROVIDER, status, privileges }],
});

const PEOPLE = {
  [PROVIDER]: { _id: PROVIDER, role: 'provider', fullname: 'Provider', teamMembers: [] },
  [NEW_ADMISSIONS]: member(NEW_ADMISSIONS, [flag('Access Admissions')]),
  [LEGACY_PAYMENTS]: member(LEGACY_PAYMENTS, [flag('View Payments')]),
  [NEW_INSTRUCTORS]: member(NEW_INSTRUCTORS, [flag('Access My Instructors')]),
  [UNGRANTED]: member(UNGRANTED, [flag('Send Email')]),
  [PENDING]: member(PENDING, [flag('Access Admissions')], 'pending'),
  [ADMIN_MEMBER]: { ...member(ADMIN_MEMBER, [flag('Access Admissions')]), role: 'admin' },
};

const loaded = (value) => Promise.resolve(value);
User.findById = (id) => ({ select: () => loaded(PEOPLE[String(id)] || null) });

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`ok   ${name}`);
  else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
  }
};

const authorize = (actor, grants) => resolveForOwner(actor, PROVIDER, grants);

async function main() {
  const admissions = await authorize(NEW_ADMISSIONS, ACCESS_GRANTS.admissions);
  check('Admission Access opens Admissions', admissions.ok, admissions.message);
  check('and scopes it to the selected provider', String(admissions.scoper?._id) === PROVIDER);

  const admissionsCannotPay = await authorize(NEW_ADMISSIONS, ACCESS_GRANTS.payments);
  check('Admission Access alone cannot open Payments', !admissionsCannotPay.ok && admissionsCannotPay.status === 403);

  const legacyAdmissions = await authorize(LEGACY_PAYMENTS, ACCESS_GRANTS.admissions);
  check('the legacy View Payments grant still opens Admissions', legacyAdmissions.ok, legacyAdmissions.message);

  const payments = await authorize(LEGACY_PAYMENTS, ACCESS_GRANTS.payments);
  check('Payment Access opens Payments', payments.ok, payments.message);

  const instructors = await authorize(NEW_INSTRUCTORS, ACCESS_GRANTS.instructors);
  check('My Instructors Access opens My Instructors', instructors.ok, instructors.message);

  const instructorsCannotPay = await authorize(NEW_INSTRUCTORS, ACCESS_GRANTS.payments);
  check('My Instructors Access alone cannot open Payments', !instructorsCannotPay.ok && instructorsCannotPay.status === 403);

  const legacyInstructors = await authorize(LEGACY_PAYMENTS, ACCESS_GRANTS.instructors);
  check('the legacy View Payments grant still opens My Instructors', legacyInstructors.ok, legacyInstructors.message);

  const ungranted = await authorize(UNGRANTED, ACCESS_GRANTS.admissions);
  check('an ungranted accepted member is refused', !ungranted.ok && ungranted.status === 403);

  const pending = await authorize(PENDING, ACCESS_GRANTS.admissions);
  check('a pending membership is refused', !pending.ok && pending.status === 403);

  const adminWorkspace = await resolveForOwner(
    ADMIN_MEMBER,
    PROVIDER,
    ACCESS_GRANTS.admissions,
    undefined,
    { forceMembership: true },
  );
  check('an admin-category member is checked and scoped while acting', adminWorkspace.ok && adminWorkspace.acting);

  const platformAdmin = await resolveForOwner(ADMIN_MEMBER, PROVIDER, ACCESS_GRANTS.payments);
  check('the same account keeps normal platform-admin access outside acting mode', platformAdmin.ok && !platformAdmin.acting);

  if (failed) process.exit(1);
  console.log('page grants remain isolated, scoped, and backward compatible');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
