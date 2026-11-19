/** Page-level grants for delegated provider workspaces. */
const PAGE_PRIVILEGES = Object.freeze({
  admissions: 'Access Admissions',
  appointments: 'Access Appointments',
  instructors: 'Access My Instructors',
  payments: 'View Payments',
});

// Historic grants remain accepted so current memberships keep working after
// the clearer page-level permissions are introduced.
const ACCESS_GRANTS = Object.freeze({
  admissions: [PAGE_PRIVILEGES.admissions, PAGE_PRIVILEGES.payments],
  appointments: [PAGE_PRIVILEGES.appointments, 'View Calender', 'Handle appointments'],
  instructors: [PAGE_PRIVILEGES.instructors, PAGE_PRIVILEGES.payments],
  payments: [PAGE_PRIVILEGES.payments],
});

module.exports = { PAGE_PRIVILEGES, ACCESS_GRANTS };

