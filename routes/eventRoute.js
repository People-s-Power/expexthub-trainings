const express = require('express');
const eventsController = require('../controllers/eventsController.js');
const authenticate = require('../middlewares/auth.js');
const { validateObjectId } = require('../middlewares/validateRequest.js');
const tutorSurface = require('../middlewares/tutorSurface.js');
const { TUTOR_ROLES, TUTOR_ONLY } = require('../utils/roles.js');

const eventRouter = express.Router();

eventRouter.post("/add-event/:userId", authenticate, tutorSurface(TUTOR_ONLY, 'Create Event'), validateObjectId('userId'), eventsController.createEvent);

// One account's enrolled events, with the enrolled students populated. The id in
// the path used to be the whole authorization, so anyone could read any account's
// participant list; it now needs a session.
eventRouter.get(
  "/my-events/:userId",
  authenticate,
  validateObjectId('userId'),
  eventsController.getEnrolledEvents
);

eventRouter.get("/category/:userId", eventsController.getEventByCategory)
eventRouter.get("/author/:userId", eventsController.getAuthorEvent)

eventRouter.get("/all", eventsController.getAllEvents)

eventRouter.put("/enroll/:eventId", authenticate, validateObjectId('eventId'), eventsController.enrollEvent)

// Writes need a session AND ownership of the event (checked in the controller).
// They used to be open: anyone could edit or delete any event by id.
eventRouter.put("/edit/:id", authenticate, tutorSurface(TUTOR_ROLES, 'Create Event'), validateObjectId('id'), eventsController.editEvent)

eventRouter.put("/recommend/:id", eventsController.recommend)

eventRouter.get("/notify-live/:id", authenticate, tutorSurface(TUTOR_ROLES, 'Create Event'), validateObjectId('id'), eventsController.notifyLive)

eventRouter.get("/enrolled/:courseId", authenticate, tutorSurface(TUTOR_ROLES, 'Create Event'), validateObjectId('courseId'), eventsController.getEnrolledStudents);

eventRouter.get("/:eventId", eventsController.getEventById)

// Sends an email to any user id, so it is limited to instructors/providers/admins.
eventRouter.post('/reminder', authenticate, tutorSurface(TUTOR_ROLES), eventsController.eventReminder)

eventRouter.delete("/delete/:id", authenticate, tutorSurface(TUTOR_ROLES, 'Delete Event'), validateObjectId('id'), eventsController.deleteEvent)

module.exports = eventRouter;
