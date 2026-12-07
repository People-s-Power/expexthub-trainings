const assert = require('node:assert/strict');
const { test } = require('node:test');
const cloudinary = require('cloudinary').v2;
const { createAssessmentQuestions } = require('../controllers/accessmentController.js');
const Assessment = require('../models/assessment.js');

const writtenAssessment = {
  title: 'Written assessment',
  type: 'theory',
  assesment: [{ question: 'Explain your answer.', options: [] }],
};

async function createAssessment(body) {
  const response = {
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  const assessmentOwner = { _id: 'a'.repeat(24), fullname: 'Tutor' };
  await createAssessmentQuestions({ body, assessmentOwner }, response);
  return response;
}

function mockInsert(context) {
  return context.mock.method(Assessment.collection, 'insertOne', async (document) => ({
    acknowledged: true,
    insertedId: document._id,
  }));
}

test('saves a theory assessment without uploading an omitted or empty cover', async (context) => {
  const upload = context.mock.method(cloudinary.uploader, 'upload', async () => {
    throw new Error('No cover should be uploaded');
  });
  const insert = mockInsert(context);

  for (const body of [{ ...writtenAssessment }, { ...writtenAssessment, image: '' }]) {
    const response = await createAssessment(body);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.assessments.image, undefined);
    assert.equal(response.body.assignedCount, 0);
    assert.deepEqual(response.body.assessments.assignedStudents, []);
  }

  assert.equal(upload.mock.callCount(), 0);
  assert.equal(insert.mock.callCount(), 2);
});

test('stores the secure URL returned for an uploaded cover', async (context) => {
  const coverData = 'data:image/png;base64,dGVzdA==';
  const coverUrl = 'https://example.com/assessment-cover.png';
  const upload = context.mock.method(cloudinary.uploader, 'upload', async () => ({
    secure_url: coverUrl,
  }));
  const insert = mockInsert(context);

  const response = await createAssessment({
    ...writtenAssessment,
    type: 'objective',
    assesment: [{ question: 'Choose the last option.', options: ['One', 'Two', 'Three', 'Four'], correctAnswerIndex: 3 }],
    image: coverData,
  });

  assert.equal(response.statusCode, 200);
  assert.equal(upload.mock.callCount(), 1);
  assert.equal(upload.mock.calls[0].arguments[0], coverData);
  assert.equal(insert.mock.callCount(), 1);
  assert.equal(insert.mock.calls[0].arguments[0].image, coverUrl);
  assert.equal(response.body.assessments.image, coverUrl);
});
