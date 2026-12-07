const User = require('../models/user.js');
const Course = require('../models/courses.js');
const CoursePaymentPlan = require('../models/coursePaymentPlans.js');
const { ownedCourseFilter, HEX_ID } = require('../utils/courseOwnership.js');
const { LEARNER_ROLES } = require('../utils/roles.js');

const MAX_ASSESSMENT_RECIPIENTS = 100;

async function findAssessmentRecipients(ownerId, isAdmin, studentIds) {
  const filter = { role: { $in: LEARNER_ROLES }, blocked: { $ne: true } };
  if (studentIds) filter._id = { $in: studentIds };

  if (!isAdmin) {
    const courseFilter = await ownedCourseFilter(ownerId);
    const courseIds = courseFilter._id.$in;
    const enrolledIds = new Set();

    if (courseIds.length) {
      const [courses, planStudents] = await Promise.all([
        Course.find(courseFilter).select('enrollments.user enrolledStudents').lean(),
        CoursePaymentPlan.distinct('userId', {
          courseId: { $in: courseIds },
          status: { $in: ['pending', 'active', 'overdue', 'completed'] },
          ...(studentIds && { userId: { $in: studentIds } }),
        }),
      ]);

      for (const student of planStudents) enrolledIds.add(String(student).toLowerCase());
      for (const course of courses) {
        for (const enrollment of course.enrollments || []) {
          if (enrollment?.user) enrolledIds.add(String(enrollment.user).toLowerCase());
        }
        for (const student of course.enrolledStudents || []) {
          if (student) enrolledIds.add(String(student).toLowerCase());
        }
      }
    }

    const reachableIds = studentIds
      ? studentIds.filter((id) => enrolledIds.has(id))
      : [...enrolledIds].filter((id) => HEX_ID.test(id));
    filter.$or = [
      { registeredBy: ownerId },
      { _id: { $in: reachableIds } },
    ];
  }

  return User.find(filter).select('fullname email').sort({ fullname: 1, _id: 1 }).lean();
}

module.exports = { findAssessmentRecipients, MAX_ASSESSMENT_RECIPIENTS };
