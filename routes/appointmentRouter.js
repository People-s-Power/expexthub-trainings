const express = require('express');
const appointmentControllers = require('../controllers/appointmentController')
const authenticate = require('../middlewares/auth.js');
const { validateObjectId } = require('../middlewares/validateRequest.js');
const delegatedAction = require('../middlewares/delegatedAction.js');
const appointmentRouter = express.Router();

appointmentRouter.post('/new', authenticate, delegatedAction('Create and set appointment'), appointmentControllers.bookAppointment)
appointmentRouter.get('/:id', authenticate, validateObjectId('id'), appointmentControllers.getAppointments)
appointmentRouter.put('/edit-appointment/:id', authenticate, delegatedAction('Handle appointments'), validateObjectId('id'), appointmentControllers.editAppointmet)
appointmentRouter.delete('/delete/:id', authenticate, delegatedAction('Handle appointments'), validateObjectId('id'), appointmentControllers.deleteAppointment)

appointmentRouter.put('/availability/:id', authenticate, delegatedAction('Create and set appointment'), validateObjectId('id'), appointmentControllers.updateUserAvailability)
appointmentRouter.get('/availability/:id', authenticate, validateObjectId('id'), appointmentControllers.getAvailability)
appointmentRouter.get('/single/:id', authenticate, validateObjectId('id'), appointmentControllers.getAppointment)



module.exports = appointmentRouter;
