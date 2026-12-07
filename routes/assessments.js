const express = require('express');
const assessmentControllers = require('../controllers/accessmentController.js');
const authenticate = require('../middlewares/auth.js');
const User = require('../models/user.js');
const { validateObjectId } = require('../middlewares/validateRequest.js');
const { resolveActingOwner } = require('../utils/actingOwner.js');
const { HEX_ID } = require('../utils/courseOwnership.js');
const { TUTOR_ROLES, isLearnerRole } = require('../utils/roles.js');
const accessmentRouter = express.Router();

const sessionId = (req) => String(req.user?.id || req.user?._id || '');

const manage = (privilege) => async (req, res, next) => {
  try {
    if (!HEX_ID.test(sessionId(req))) return res.status(401).json({ message: 'Authentication required' });
    const access = await resolveActingOwner(req, privilege);
    if (!access.ok) return res.status(access.status).json({ message: access.message });
    if (!TUTOR_ROLES.includes(access.scoper.role) || access.caller.blocked || access.scoper.blocked) {
      return res.status(403).json({ message: 'You do not have permission to manage assessments.' });
    }
    req.assessmentOwner = access.scoper;
    req.assessmentDelegated = access.acting;
    req.assessmentAdmin = !access.acting && access.caller.role === 'admin';
    return next();
  } catch (error) {
    console.error('Assessment access check failed:', error);
    return res.status(500).json({ message: 'Unable to verify your assessment access.' });
  }
};

const send = manage('Send Assessment');
const edit = manage('Edit Assessment');
const view = manage('View Assessment');
const list = manage(['Add Assessment', 'Send Assessment', 'Edit Assessment', 'View Assessment', 'Delete Assessment']);
const learner = async (req, res, next) => {
  try {
    const id = sessionId(req);
    if (!HEX_ID.test(id)) return res.status(401).json({ message: 'Authentication required' });
    const account = await User.findById(id).select('role blocked').lean();
    if (!account) return res.status(401).json({ message: 'Authentication required' });
    if (account.blocked || !isLearnerRole(account.role)) {
      return res.status(403).json({ message: 'You do not have access to student assessments.' });
    }
    return next();
  } catch (error) {
    console.error('Student assessment access check failed:', error);
    return res.status(500).json({ message: 'Unable to verify your assessment access.' });
  }
};
const assessmentId = validateObjectId('id');

accessmentRouter.post('/aptitude-test/:userId', assessmentControllers.aptitudeTest);
accessmentRouter.post('/survey/:userId', assessmentControllers.survey);

accessmentRouter.get('/recipients', authenticate, send, assessmentControllers.getAssessmentRecipients);
accessmentRouter.post('/create-assessment', authenticate, manage('Add Assessment'), (req, res, next) => {
  const students = req.body?.assignedStudents;
  return req.assessmentDelegated && Array.isArray(students) && students.length
    ? send(req, res, next)
    : next();
}, assessmentControllers.createAssessmentQuestions);
accessmentRouter.get('/get-assessment-questions', authenticate, list, assessmentControllers.getAssessmentQuestions);
accessmentRouter.put('/assign/:id', authenticate, send, assessmentId, assessmentControllers.assignAssesment);
accessmentRouter.get('/edit/:id', authenticate, edit, assessmentId, assessmentControllers.getEditableAssessment);
accessmentRouter.put('/edit/:id', authenticate, edit, assessmentId, assessmentControllers.editAssesment);
accessmentRouter.get('/single/:id', authenticate, view, assessmentId, assessmentControllers.getSingleAssesment);
accessmentRouter.post('/set-score', authenticate, view, validateObjectId('assessmentId', 'userId'), assessmentControllers.updateScore);
accessmentRouter.delete('/delete/:id', authenticate, manage('Delete Assessment'), assessmentId, assessmentControllers.deleteAssesment);

accessmentRouter.get('/my-assessment/:id?', authenticate, learner, assessmentId, assessmentControllers.getAssignedAssesment);
accessmentRouter.get('/take/:id', authenticate, learner, assessmentId, assessmentControllers.getAssessmentToTake);
accessmentRouter.get('/my-result/:assessmentId', authenticate, learner, validateObjectId('assessmentId'), assessmentControllers.getMyResult);
accessmentRouter.post('/submit-assessment/:id', authenticate, learner, assessmentId, assessmentControllers.submitAssessment);

module.exports = accessmentRouter;
