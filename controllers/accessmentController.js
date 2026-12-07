const User = require("../models/user.js");
const Assessment = require("../models/assessment.js");
const { upload } = require("../config/cloudinary.js");
const Notification = require("../models/notifications.js");
const mongoose = require("mongoose");
const { sendAssessmentAssignedEmail } = require("../utils/emails/assessmentAssignedEmail.js");
const { sendAssessmentScoredEmail } = require("../utils/emails/assessmentScoredEmail.js");
const { sendAssessmentCompletedEmail } = require("../utils/emails/assessmentCompletedEmail.js");
const { HEX_ID } = require('../utils/courseOwnership.js');
const { findAssessmentRecipients, MAX_ASSESSMENT_RECIPIENTS } = require('../services/assessmentRecipients.js');
const { passMarkPercent } = require('../utils/graduation.js');

/**
 * Answers used to be stored as three fixed fields on every question. They now
 * live in `options`, an array of any length, so providers can add and remove
 * answer choices. Assessments written before that change still hold their
 * answers in answerA/answerB/answerC and must keep working, so every question is
 * projected onto `options` on the way out rather than migrated in place: no
 * migration script, no downtime, and historical documents are left untouched.
 */
function normalizeQuestion(question) {
  const plain = question?.toObject ? question.toObject() : { ...(question || {}) };
  const legacyOptions = [plain.answerA, plain.answerB, plain.answerC]
    .filter((answer) => answer !== undefined && answer !== null && String(answer) !== '');
  const options = Array.isArray(plain.options) && plain.options.length
    ? plain.options.map((option) => String(option ?? ''))
    : legacyOptions;
  return { ...plain, options };
}

/** Same projection for a whole assessment. Accepts a doc or a lean object. */
function normalizeAssessment(assessment) {
  if (!assessment) return assessment;
  const plain = assessment.toObject ? assessment.toObject() : { ...assessment };
  plain.assesment = Array.isArray(plain.assesment) ? plain.assesment.map(normalizeQuestion) : [];
  return plain;
}

/**
 * Sends an assessment email without ever failing the request it belongs to.
 *
 * Assigning an assessment and recording a score are the real work; the email is
 * a courtesy on top. A misconfigured mailer must not turn a successful grade
 * into a 500, so this mirrors notifyEnrolledStudent in courseController.js:
 * log and carry on.
 */
async function sendAssessmentEmailSafely(label, send) {
  try {
    await send();
  } catch (error) {
    console.error(`${label} email failed:`, error?.message || error);
  }
}

function managedAssessments(req, filter = {}) {
  return req.assessmentAdmin ? filter : { ...filter, tutor: req.assessmentOwner._id };
}

function assessmentFields(body = {}) {
  const { title, type, instructions, assesment } = body || {};
  return Object.fromEntries(Object.entries({ title, type, instructions, assesment })
    .filter(([, value]) => value !== undefined));
}

function parseStudentIds(value) {
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string' && HEX_ID.test(id))) {
    return { error: 'Select valid student accounts.' };
  }
  const ids = [...new Set(value.map((id) => id.toLowerCase()))];
  if (ids.length > MAX_ASSESSMENT_RECIPIENTS) {
    return { error: `Select at most ${MAX_ASSESSMENT_RECIPIENTS} students when creating an assessment.` };
  }
  return { ids };
}

function unavailableRecipients(res) {
  return res.status(422).json({
    code: 'ASSESSMENT_RECIPIENTS_UNAVAILABLE',
    message: 'One or more selected students are no longer eligible. Refresh the student list and try again.',
  });
}

async function emailAssessmentRecipients(students, assessment, tutor) {
  const recipients = students.filter((student) => student.email?.trim());
  const batchSize = 5;
  for (let start = 0; start < recipients.length; start += batchSize) {
    await Promise.all(recipients.slice(start, start + batchSize).map((student) =>
      sendAssessmentEmailSafely('Assessment assigned', () => sendAssessmentAssignedEmail({ student, assessment, tutor }))
    ));
  }
}

async function notifyAssessmentRecipients(students, assessment, tutor) {
  if (!students.length) return;
  const sender = tutor.fullname || 'Your training provider';
  try {
    await Notification.insertMany(students.map((student) => ({
      title: 'Assessment assigned',
      content: `${sender} assigned you an assessment.`,
      contentId: String(assessment._id),
      read: false,
      userId: student._id,
    })), { ordered: false });
  } catch (error) {
    console.error('Assessment assignment notification failed:', error?.message || error);
  }
  void emailAssessmentRecipients(students, assessment, tutor).catch((error) => {
    console.error('Assessment assignment emails failed:', error?.message || error);
  });
}

async function notifyAssessmentCompletion(assessment, studentId) {
  if (!assessment.tutor) return;
  await sendAssessmentEmailSafely('Assessment completed', async () => {
    const [student, tutor] = await Promise.all([
      User.findById(studentId).select('fullname'),
      User.findById(assessment.tutor).select('fullname email role'),
    ]);
    if (tutor?.email) await sendAssessmentCompletedEmail({ assessment, student, recipients: [tutor] });
  });
}

function validationMessage(data) {
  if (typeof data.title !== 'string' || !data.title.trim()) return 'Give the assessment a title.';
  if (!['objective', 'theory'].includes(data.type)) return 'Choose an assessment type.';
  if (!Array.isArray(data.assesment) || !data.assesment.length) return 'Add at least one question.';

  for (const [index, question] of data.assesment.entries()) {
    const label = `Question ${index + 1}`;
    if (typeof question?.question !== 'string' || !question.question.trim()) return `${label} is empty.`;
    if (data.type !== 'objective') continue;
    const { options, correctAnswerIndex } = normalizeQuestion(question);
    if (options.filter((option) => option.trim()).length < 2) return `${label} needs at least two answer options.`;
    if (!Number.isInteger(correctAnswerIndex) || !options[correctAnswerIndex]?.trim()) {
      return `${label} needs a valid correct answer.`;
    }
  }
  return null;
}

function assessmentSummary(assessment) {
  return {
    _id: assessment._id,
    title: assessment.title,
    image: assessment.image,
    type: assessment.type,
    questionCount: assessment.assesment?.length || 0,
  };
}

const actorId = (req) => String(req.user?.id || req.user?._id || '').toLowerCase();
const studentAssignment = (req) => ({ _id: req.params.id, assignedStudents: actorId(req) });
const responseFor = (assessment, studentId) => assessment?.responses?.find((entry) =>
  String(entry?.student) === String(studentId)
);
const passedAssessment = (score, total) => Number.isFinite(score) && total > 0
  && (score / total) * 100 + 1e-9 >= passMarkPercent();
const notFound = (res) => res.status(404).json({ message: 'Assessment not found.' });
const alreadySubmitted = (res) => res.status(409).json({
  code: 'ASSESSMENT_ALREADY_SUBMITTED',
  message: 'You have already submitted this assessment.',
});
const assessmentChanged = (res) => res.status(409).json({
  code: 'ASSESSMENT_CHANGED',
  message: 'This assessment has changed. Reload the questions before submitting again.',
});

function gradeSubmission(assessment, answers) {
  const questions = assessment.assesment || [];
  if (!Array.isArray(answers) || !questions.length || answers.length !== questions.length) {
    return { error: 'Answer every question before submitting.' };
  }

  const questionIndexes = new Map(questions.map((question, index) => [String(question._id), index]));
  const storedAnswers = new Array(questions.length);
  let autoGrade = assessment.type === 'objective';
  let score = 0;

  for (const [position, entry] of answers.entries()) {
    const questionId = entry?.questionId;
    const index = questionId === undefined ? position : questionIndexes.get(String(questionId).toLowerCase());
    if (index === undefined || storedAnswers[index]) return { changed: true };

    const question = questions[index];
    let answer = typeof entry === 'string' ? entry : entry?.answer;
    let optionIndex;
    if (assessment.type === 'objective') {
      const { options, correctAnswerIndex } = normalizeQuestion(question);
      optionIndex = entry?.optionIndex ?? options.indexOf(answer);
      if (!Number.isInteger(optionIndex) || !options[optionIndex]?.trim() || options[optionIndex] !== answer) {
        return { changed: true };
      }
      if (!Number.isInteger(correctAnswerIndex) || !options[correctAnswerIndex]?.trim()) autoGrade = false;
      if (entry?.optionIndex == null && options.lastIndexOf(answer) !== optionIndex) {
        autoGrade = false;
        optionIndex = undefined;
      }
      if (optionIndex === correctAnswerIndex) score += 1;
    } else if (typeof answer !== 'string' || !answer.trim()) {
      return { error: `Question ${index + 1} has not been answered yet.` };
    }

    storedAnswers[index] = { answer, questionId: question._id, optionIndex };
  }

  return { answers: storedAnswers, score: autoGrade ? score : null };
}

const assessmentControllers = {

  getAssessmentRecipients: async (req, res) => {
    try {
      const students = await findAssessmentRecipients(req.assessmentOwner._id, req.assessmentAdmin);
      return res.json({ students, maxRecipients: MAX_ASSESSMENT_RECIPIENTS });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unable to load eligible students.' });
    }
  },

  createAssessmentQuestions: async (req, res) => {
    try {
      const { image, assignedStudents = [] } = req.body || {};
      const data = assessmentFields(req.body);
      const problem = validationMessage(data);
      if (problem) return res.status(400).json({ message: problem });

      const { error, ids } = parseStudentIds(assignedStudents);
      if (error) return res.status(400).json({ message: error });
      const tutor = req.assessmentOwner;
      const students = ids.length ? await findAssessmentRecipients(tutor._id, req.assessmentAdmin, ids) : [];
      if (students.length !== ids.length) return unavailableRecipients(res);

      const assessment = new Assessment({ ...data, title: data.title.trim(), tutor: tutor._id, assignedStudents: ids });
      await assessment.validate();
      if (image) {
        assessment.image = await upload(image);
      }
      await assessment.save();
      await notifyAssessmentRecipients(students, assessment, tutor);
      return res.status(200).json({
        message: 'Assessment data saved successfully',
        assessments: normalizeAssessment(assessment),
        assignedCount: ids.length,
      });
    } catch (error) {
      if (error.name === 'ValidationError') return res.status(400).json({ message: 'Check the assessment details and questions.' });
      console.error(error);
      return res.status(500).json({ message: 'Unexpected error during assessment processing' });
    }
  },

  getAssessmentQuestions: async (req, res) => {
    try {
      const assessments = await Assessment.find(managedAssessments(req))
        .select('title image type assesment._id assignedStudents').lean();
      return res.json({ assessmentQuestions: assessments.map((assessment) => ({
        ...assessmentSummary(assessment),
        assignedCount: new Set((assessment.assignedStudents || []).map(String)).size,
      })) });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unable to load assessments.' });
    }
  },

  getSingleAssesment: async (req, res) => {
    try {
      const assessment = await Assessment.findOne(managedAssessments(req, { _id: req.params.id }))
        .populate({ path: 'responses.student', select: 'profilePicture fullname' }).lean();
      if (!assessment) return notFound(res);
      return res.json({ myAssesment: [normalizeAssessment(assessment)] });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unable to load the assessment.' });
    }
  },

  getEditableAssessment: async (req, res) => {
    try {
      const assessment = await Assessment.findOne(managedAssessments(req, { _id: req.params.id }))
        .select('title image type instructions assesment responses._id').lean();
      if (!assessment) return notFound(res);
      const { responses, ...content } = assessment;
      return res.json({ ...normalizeAssessment(content), responseCount: responses?.length || 0 });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unable to load the assessment.' });
    }
  },

  getMyResult: async (req, res) => {
    try {
      const { assessmentId } = req.params;
      const studentId = actorId(req);

      if (!mongoose.Types.ObjectId.isValid(assessmentId)) {
        return res.status(400).json({ message: "Invalid assessment ID." });
      }

      const assessment = await Assessment.findOne({ _id: assessmentId, assignedStudents: studentId })
        .select('title type image assesment._id responses').lean();
      if (!assessment) return notFound(res);

      const response = responseFor(assessment, studentId);

      if (!response) {
        return res.status(404).json({ message: "You have not taken this assessment." });
      }

      const total = assessment.assesment?.length || 0;
      return res.status(200).json({
        message: 'Result retrieved successfully',
        result: {
          assessmentId: String(assessment._id),
          title: assessment.title,
          type: assessment.type,
          image: assessment.image,
          score: response.score ?? null,
          total,
          passed: passedAssessment(response.score, total),
          answers: response.answers || [],
        },
      });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unexpected error during result retrieval' });
    }
  },

  getAssignedAssesment: async (req, res) => {
    try {
      const studentId = actorId(req);
      if (req.params.id && req.params.id.toLowerCase() !== studentId) {
        return res.status(403).json({ message: 'You can only view your own assessments.' });
      }
      const assessments = await Assessment.find({ assignedStudents: studentId })
        .select('title image type assesment._id responses.student').lean();
      return res.json({ myAssesment: assessments.map((assessment) => ({
        ...assessmentSummary(assessment),
        submitted: Boolean(responseFor(assessment, studentId)),
      })) });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unable to load your assessments.' });
    }
  },

  getAssessmentToTake: async (req, res) => {
    try {
      const assessment = await Assessment.findOne(studentAssignment(req))
        .select('title image type instructions assesment responses.student __v').lean();
      if (!assessment) return notFound(res);
      if (responseFor(assessment, actorId(req))) return alreadySubmitted(res);

      return res.json({ assessment: {
        ...assessmentSummary(assessment),
        instructions: assessment.instructions,
        version: assessment.__v ?? 0,
        assesment: (assessment.assesment || []).map((question) => ({
          _id: question._id,
          question: question.question,
          options: normalizeQuestion(question).options,
        })),
      } });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unable to load the assessment.' });
    }
  },

  assignAssesment: async (req, res) => {
    try {
      const { ids, error } = parseStudentIds([req.body?.studentId]);
      if (error) return res.status(400).json({ message: 'Select a valid student.' });

      const [studentId] = ids;
      const filter = managedAssessments(req, { _id: req.params.id });
      const tutor = req.assessmentOwner;
      const [student] = await findAssessmentRecipients(tutor._id, req.assessmentAdmin, ids);
      if (!student) return unavailableRecipients(res);

      const assessment = await Assessment.findOneAndUpdate(
        { ...filter, assignedStudents: { $ne: studentId } },
        { $addToSet: { assignedStudents: studentId } },
        { new: true, projection: 'title type instructions assesment._id' },
      ).lean();
      if (!assessment) {
        if (!await Assessment.exists(filter)) return notFound(res);
        return res.json({ message: 'This assessment is already assigned to this student.' });
      }

      await notifyAssessmentRecipients([student], assessment, tutor);
      return res.json({ message: 'Assessment assigned successfully.' });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unable to assign this assessment.' });
    }
  },

  editAssesment: async (req, res) => {
    try {
      const data = assessmentFields(req.body);
      if (!Object.keys(data).length) return res.status(400).json({ message: 'No assessment changes provided.' });
      const assessment = await Assessment.findOneAndUpdate(
        managedAssessments(req, { _id: req.params.id }),
        { $set: data, $inc: { __v: 1 } },
        { new: true, runValidators: true, projection: 'title image type instructions assesment' },
      ).lean();
      if (!assessment) return notFound(res);
      return res.json(normalizeAssessment(assessment));
    } catch (error) {
      if (error.name === 'ValidationError') return res.status(400).json({ message: 'Check the assessment details and questions.' });
      console.error(error);
      return res.status(500).json({ message: 'Unable to update the assessment.' });
    }
  },

  deleteAssesment: async (req, res) => {
    try {
      const result = await Assessment.deleteOne(managedAssessments(req, { _id: req.params.id }));
      if (!result.deletedCount) return notFound(res);
      return res.json(result);
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unable to delete the assessment.' });
    }
  },

  submitAssessment: async (req, res) => {
    try {
      const studentId = actorId(req);
      const filter = studentAssignment(req);
      const assessment = await Assessment.findOne(filter).lean();
      if (!assessment) return notFound(res);
      if (responseFor(assessment, studentId)) return alreadySubmitted(res);
      if (req.body?.version !== undefined && req.body.version !== (assessment.__v ?? 0)) {
        return assessmentChanged(res);
      }

      const submission = gradeSubmission(assessment, req.body?.answers);
      if (submission.changed) return assessmentChanged(res);
      if (submission.error) return res.status(400).json({ message: submission.error });

      const { modifiedCount } = await Assessment.updateOne({
        ...filter,
        __v: assessment.__v ?? { $exists: false },
        responses: { $not: { $elemMatch: { student: studentId } } },
      }, {
        $push: { responses: {
          student: studentId,
          answers: submission.answers,
          ...(submission.score !== null ? { score: submission.score } : {}),
        } },
      }, { runValidators: true });

      if (!modifiedCount) {
        const latest = await Assessment.findOne(filter).select('responses.student').lean();
        if (!latest) return notFound(res);
        return responseFor(latest, studentId) ? alreadySubmitted(res) : assessmentChanged(res);
      }

      void notifyAssessmentCompletion(assessment, studentId);

      return res.status(201).json({
        message: "Assessment submitted successfully.",
        score: submission.score,
        passed: passedAssessment(submission.score, submission.answers.length),
      });
    } catch (error) {
      console.error("Error submitting assessment:", error);
      return res
        .status(500)
        .json({ message: "An error occurred while submitting the assessment." });
    }
  },

  survey: async (req, res) => {
    try {
      const {
        // computerAccess,
        // internetAccess,
        gender,
        employmentStatus,
        trainingHours,
        age,
        preferedCourse,
        yearsOfExperience,
        currentEducation,
        joiningAccomplishment,
      } = req.body;

      // Get user ID from the request headers
      const userId = req.params.userId;

      // Query the user database to get the user's role
      const foundUser = await User.findById(userId);

      if (foundUser) {
        // Check if the user has already submitted a survey
        // if (foundUser.survey) {
        //   return res.status(400).json({ message: 'Survey already submitted' });
        // }

        // Update the survey data in the user document
        foundUser.survey = {
          // computerAccess,
          // internetAccess,
          gender,
          employmentStatus,
          trainingHours,
          age,
          // Category is chosen once at signup (step 3) and saved to
          // assignedCourse. The survey no longer asks again, so fall back to the
          // already-chosen course instead of recording a blank on the survey.
          preferedCourse: preferedCourse || foundUser.assignedCourse,
          yearsOfExperience,
          currentEducation,
          joiningAccomplishment,
        };

        // Never let an empty survey value wipe the category picked at signup —
        // only an explicitly-provided course updates it.
        if (preferedCourse) {
          foundUser.assignedCourse = preferedCourse
        }

        // Save the user document with the updated survey data
        await foundUser.save();

        return res.status(200).json({ message: 'Survey data saved successfully' });
      } else {
        return res.status(404).json({ message: 'User not found' });
      }
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unexpected error during survey processing' });
    }
  },

  aptitudeTest: async (req, res) => {
    try {
      const {
        willDadicate6Hours,
        describeSelf,
        personality,
        doForFun,
      } = req.body;

      // Get user ID from the request headers
      const userId = req.params.userId;

      // Query the user database to get the user's role
      const foundUser = await User.findById(userId);

      if (foundUser) {
        // Update the aptitudeTest data in the user document
        foundUser.aptitudeTest = {
          willDadicate6Hours,
          describeSelf,
          personality,
          doForFun,
        };

        // Save the user document with the updated aptitudeTest data
        await foundUser.save();

        return res.status(200).json({ message: 'AptitudeTest data saved successfully' });
      } else {
        return res.status(404).json({ message: 'User not found' });
      }
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unexpected error during Aptitude Test processing' });
    }
  },

  updateScore: async (req, res) => {
    try {
      const { assessmentId, userId, score } = req.body || {};

      // Validate input
      if (!assessmentId || !userId || !Number.isFinite(score) || score < 0) {
        return res.status(400).json({ message: "Invalid input data." });
      }

      // Fetch the assessment
      const assessment = await Assessment.findOne(managedAssessments(req, { _id: assessmentId }));
      if (!assessment) {
        return res.status(404).json({ message: "Assessment not found." });
      }
      if (score > assessment.assesment.length) {
        return res.status(400).json({ message: 'The score cannot exceed the number of questions.' });
      }

      // Find the user in responses. Named `entry` rather than reusing `res`,
      // which is the response object this handler replies with.
      const response = assessment.responses.find(
        (entry) => String(entry.student) === String(userId)
      );

      if (!response) {
        return res
          .status(404)
          .json({ message: "User response not found for this assessment." });
      }

      // Only the first grade is announced. Providers reopen the Scoring modal to
      // correct a score, and without this guard every correction would re-send
      // the email, so the student would get one message per edit rather than the
      // single completion message the feature calls for.
      const isFirstGrade = response.score === undefined || response.score === null;

      // Update the user's score
      response.score = score;

      // Save the updated assessment
      await assessment.save();

      if (isFirstGrade) {
        const student = await User.findById(userId).select('email fullname');
        // The score is already stored; a mail failure must not turn a successful
        // grade into a 500.
        await sendAssessmentEmailSafely('Assessment scored', () =>
          sendAssessmentScoredEmail({
            student,
            assessment,
            score,
          })
        );
      }

      return res.status(200).json({
        success: true,
        message: "Score updated successfully.",
      });
    } catch (error) {
      console.error("Error updating score:", error);
      return res.status(500).json({ message: "Unexpected error occurred." });
    }
  },

}
module.exports = assessmentControllers;
