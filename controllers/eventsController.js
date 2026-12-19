const User = require("../models/user.js");
const { upload, cloudinaryVidUpload } = require("../config/cloudinary.js");
const createZoomMeeting = require("../utils/createZoomMeeting.js");
const LearningEvent = require("../models/event.js");
const Course = require("../models/courses.js");

const Notification = require("../models/notifications.js");
const { sendEmailReminder } = require("../utils/sendEmailReminder.js");
const dayjs = require("dayjs");
const { createGoogleMeet } = require("../utils/createGoogleMeeting.js");
const { resolveForOwner, scopeIdOf } = require("../utils/actingOwner.js");
const { TUTOR_ROLES } = require("../utils/roles.js");

/**
 * Whether the caller may manage this event: an admin, the event's author, or an
 * accepted member of the author's team holding `privilege` (same rule as courses).
 * `caller` is the stored user for scopeIdOf(req), so an acting team member is
 * resolved to the provider they work for by the tutorSurface middleware.
 */
function canManageEvent(event, caller, privilege) {
  if (!event || !caller) return false;
  if (caller.role === 'admin') return true;
  if (String(event.authorId) === String(caller._id)) return true;
  if (!Array.isArray(caller.teamMembers)) return false;
  return caller.teamMembers.some(
    (entry) =>
      String(entry.ownerId) === String(event.authorId) &&
      entry.status === 'accepted' &&
      Array.isArray(entry.privileges) &&
      entry.privileges.some((p) => p.value === privilege && p.checked)
  );
}

async function loadManagedEvent(req, res, privilege) {
  const event = await LearningEvent.findById(req.params.id);
  if (!event) {
    res.status(404).json({ message: 'Event not found' });
    return null;
  }
  const caller = await User.findById(scopeIdOf(req));
  if (!canManageEvent(event, caller, privilege)) {
    res.status(403).json({ message: 'You can only manage events you own or manage' });
    return null;
  }
  return event;
}

const eventsController = {
  createEvent: async (req, res) => {
    const { title, about, duration, type, startDate, endDate, startTime, endTime, category, mode, fee, strikedFee, days, videoUrl, timeframe, scholarship, meetingPassword, target, meetingType, primaryColor } = req.body;

    const userId = req.params.userId;
    // The path names whose event this is; it must be the caller (or the provider
    // they are acting for). Admins may create on behalf of others.
    if (String(userId) !== String(scopeIdOf(req)) && req.user?.role !== 'admin') {
      return res.status(403).json({ message: 'You can only create events for your own account' });
    }
    // Query the user database to get the user's role
    const user = await User.findById(userId);
    // Check if the user has the necessary role to add a course
    const allowedRoles = ['tutor', 'admin', 'sprimaryColoruper admin'];
    if (!user || !allowedRoles.includes(user.role)) {
      return res.status(403).json({ message: 'Permission denied. Only tutors and admins can add events' });
    }
    let coursesByUser = await Course.find({
      instructorId: userId,
    });
    coursesByUser = [...coursesByUser, ...(await LearningEvent.find({
      authorId: userId,
    }))]

    if (user.role === "tutor" && ((user.premiumPlan === "basic" && coursesByUser.length >= 5) || user.premiumPlan === "standard" && coursesByUser.length >= 20)) {
      return res.status(403).json({ message: 'Your have exceeded your plan limit for  events', showPop: true });
    }
    try {
      let cloudFile
      
      // Validate that asset exists
      if (!req.body.asset || !req.body.asset.url) {
        return res.status(400).json({ message: 'Asset URL is required' });
      }
      
      if (req.body.asset.type === 'image') {
        const fileUrl = await upload(req.body.asset.url, 'image');
        cloudFile = fileUrl
      } else {
        try {
          const video = await cloudinaryVidUpload(req.body.asset.url)
          cloudFile = video
        } catch (e) {
          console.log('Video upload error:', e)
          return res.status(500).json({ message: 'Failed to upload video asset' });
        }
      }
      
      // Ensure cloudFile is not undefined
      if (!cloudFile) {
        return res.status(500).json({ message: 'Failed to upload asset file' });
      }
      
      const newEvent = {
        author: user.fullname,
        authorId: userId,
        title,
        about,
        duration,
        type, //online, pdf, offline, video
        startDate,
        endDate,
        startTime,
        endTime,
        category,
        mode,
        fee,
        primaryColor,
        videoUrl,
        days,
        target,
        strikedFee,
        enrolledStudents: scholarship,
        thumbnail: {
          type: req.body.asset.type,
          url: cloudFile
        },
        timeframe,
        meetingMode: meetingType
      };
      if (type === 'online') {
        if ((meetingType === "zoom") && (parseInt(duration) > parseInt(process.env.NEXT_PUBLIC_MEETING_DURATION))) {
          return res.status(400).json({ message: `Live events have a limit of ${process.env.NEXT_PUBLIC_MEETING_DURATION} minutes` });
        }
      }
      const event = await LearningEvent.create(newEvent);

      if (newEvent.type === "offline") {
        event.room = req.body.room
        event.location = req.body.location
        await event.save()
      }

      if (newEvent.type === "online") {
        //....Args -- course topic, course duration, scheduled date of the course, zoom password for course,
        if (meetingType === "google") {
          const meetingData = await createGoogleMeet(user, {
            title: event.title,
            about: event.about,
            startDate,
            endDate,
            days,
          });
          if (meetingData.success) {
            event.meetingLink = meetingData.meetLink;
            event.calendarEventId = meetingData.calendarEventId;
            await event.save()

          } else {
            return res.status(500).json({ message: meetingData.message });
          }
        } else {
          const meetingData = await createZoomMeeting(event.title, parseInt(event.duration), startDate, endDate, null, meetingPassword)
          if (meetingData.success) {
            event.meetingId = meetingData.meetingId
            event.meetingPassword = meetingData.meetingPassword
            event.zakToken = meetingData.zakToken
            await event.save()
          }
        }

      }
      const adminUsers = await User.find({ role: { $in: ["admin", "super-admin"] } });
      adminUsers.forEach(async (adminUser) => {
        try {
          await Notification.create({
            title: "Event created",
            content: `${user.fullname} just created a new event on ${event.title}`,
            contentId: event._id,
            userId: adminUser._id,
          });
        } catch (error) {
          console.error("Error creating notification:", error);
        }
      });

      return res.status(201).json({
        success: true,
        message: 'Event added successfully',
        event,
      });
    } catch (error) {
      console.log(error);
      return res.status(500).json({ message: 'Unexpected error during event creation' });
    }
  },

  getEventByCategory: async (req, res) => {
    try {
      const userId = req.params.userId

      const user = await User.findOne({ _id: userId })
      const category = [user.assignedCourse, ...user.otherCourse]

      const events = await LearningEvent.find({ category: { $in: category } }).populate({ path: 'enrolledStudents', select: "profilePicture fullname _id" }).lean();

      return res.status(200).json({ events });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unexpected error while fetching events by category' });
    }
  },

  recommend: async (req, res) => {
    const category = req.body.category;
    const userId = req.params.id;

    try {
      const events = await LearningEvent.find({ category })
      const recommendedEvent = await events.map((event) => {
        if (event.enrolledStudents.includes(userId)) {
          return null
        } else {
          return event
        }
      }).filter(item => item !== null)
      return res.status(200).json({ recommendedEvent });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unexpected error while fetching all events' });
    }
  },

  getAllEvents: async (req, res) => {
    try {
      const events = await LearningEvent.find().populate({ path: 'enrolledStudents', select: "profilePicture fullname _id" }).lean();

      return res.status(200).json({ events });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unexpected error while fetching all events' });
    }
  },

  enrollEvent: async (req, res) => {
    const eventId = req.params.eventId;
    const { id } = req.body
    try {
      if (!id) {
        return res.status(400).json({ message: 'User ID is required' });
      }
      // Learners register themselves; instructors/admins may register someone else.
      const self = String(req.user?.id || req.user?._id || '');
      if (String(id) !== self && !TUTOR_ROLES.includes(req.user?.role)) {
        return res.status(403).json({ message: 'You can only register yourself for an event' });
      }

      const event = await LearningEvent.findById(eventId);
      const user = await User.findById(id);

      if (!event) {
        return res.status(404).json({ message: 'Event not found' });
      }
      if (!user) {
        return res.status(404).json({ message: 'User not found' });
      }

      // Check if the student is already enrolled
      if (event.enrolledStudents.includes(id)) {

        return res.status(400).json({ message: 'Student is already booked event' });
      }

      // Enroll the student in the course
      event.enrolledStudents.push(id);

      await event.save();
      await Notification.create({
        title: "Course enrolled",
        content: `${user.fullname} Just registered for your Event ${event.title}`,
        contentId: event._id,
        userId: event.authorId,
      });
      return res.status(200).json({ message: 'Booked successfully' });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unexpected error during booking' });
    }
  },

  getEventById: async (req, res) => {
    const eventId = req.params.eventId;

    // Validate if courseId is a valid ObjectId
    // if (!ObjectId.isValid(courseId)) {
    //     return res.status(400).json({ message: 'Invalid course ID' });
    // }

    try {
      const course = await LearningEvent.findById(eventId);
      console.log(course);

      if (!course) {
        return res.status(404).json({ message: 'Event not found' });
      }
      const instructor = await User.findById(course.authorId);
      return res.status(200).json({ course, instructor });


    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unexpected error while fetching the event' });
    }
  },

  getAuthorEvent: async (req, res) => {
    const authorId = req.params.userId;
    console.log(authorId);

    try {
      const events = await LearningEvent.find({ authorId })
        .populate({ path: 'enrolledStudents', select: "profilePicture fullname _id" })
        .lean();

      const cleanedEvents = events.map(ev => ({
        ...ev,
        enrolledStudents: Array.isArray(ev.enrolledStudents)
          ? ev.enrolledStudents.filter(Boolean)
          : []
      }));

      return res.status(200).json({ events: cleanedEvents });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unexpected error while fetching author events' });
    }
  },
  notifyLive: async (req, res) => {
    try {
      const event = await loadManagedEvent(req, res, 'Create Event');
      if (!event) return;

      event.enrolledStudents.map(async userId => {
        await Notification.create({
          title: "Course live",
          content: `${event.author} just went "Live" now on the event ${event.title}`,
          contentId: event._id,
          userId,
        });
      })
      return res.status(200).json({ message: 'Notifed students ' });
    } catch (error) {
      console.error(error);
      res.status(400).json(error);
    }
  },

  getEnrolledStudents: async (req, res) => {
    try {
      // Participant contact details: only for the event's owner/team/admin.
      req.params.id = req.params.courseId;
      const course = await loadManagedEvent(req, res, 'Create Event');
      if (!course) return;

      // Fetch details of enrolled students
      const enrolledStudents = await User.find({ _id: { $in: course.enrolledStudents } });

      if (!enrolledStudents || enrolledStudents.length === 0) {
        return res.status(404).json({ message: 'No enrolled students found for this event' });
      }

      // Extract relevant student information
      const enrolledStudentsProfiles = enrolledStudents.map(student => ({
        fullname: student.fullname,
        email: student.email,
        phone: student.phone,
        gender: student.gender,
        age: student.age,
        skillLevel: student.skillLevel,
        country: student.country,
        state: student.state,
        address: student.address,
      }));

      return res.status(200).json({ message: 'Enrolled students retrieved successfully', enrolledStudents: enrolledStudentsProfiles });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unexpected error during enrolled students retrieval' });
    }
  },

  getEnrolledEvents: async (req, res) => {
    const userId = req.params.userId;

    try {
      // The route carries no auth middleware, so this used to answer any id to
      // anyone — and the response populates `enrolledStudents`, making it a way
      // to read a provider's participant list from outside. The account is
      // resolved now: the caller's own, an admin naming anybody, or a team member
      // acting for a provider they hold an accepted membership of with
      // `View Calender` — which is the grant that opens the calendar this backs.
      const authz = await resolveForOwner(
        req.user?.id,
        userId,
        'View Calender',
        'You do not have permission to view these events',
      );
      if (!authz.ok) return res.status(authz.status).json({ message: authz.message });

      const ownerId = String(authz.scoper._id);

      // `enrolledStudents` is an array of ObjectIds, so the match is a plain
      // equality on the field — not `{ _id: userId }` which never matches and
      // silently emptied the calendar's events section.
      const enrolledCourses = await LearningEvent.find({ enrolledStudents: ownerId })
        .populate({ path: 'enrolledStudents', select: "profilePicture fullname _id" })
        .lean();

      return res.status(200).json({ message: 'Enrolled courses retrieved successfully', enrolledCourses });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unexpected error during enrolled courses retrieval' });
    }
  },


  editEvent: async (req, res) => {
    try {
      const existing = await loadManagedEvent(req, res, 'Create Event');
      if (!existing) return;
      // Ownership and identity fields are not editable here: changing them would
      // hand the event (and its participants) to another account.
      const { _id, authorId, author, enrolledStudents, calendarEventId, meetingId, meetingPassword, zakToken, ...updates } = req.body || {};
      const event = await LearningEvent.updateOne({
        _id: req.params.id
      }, {
        ...updates
      }, {
        new: true
      })
      res.json(event);
    } catch (error) {
      console.error(error);
      res.status(400).json(error);
    }
  },

  deleteEvent: async (req, res) => {
    try {
      const existing = await loadManagedEvent(req, res, 'Delete Event');
      if (!existing) return;
      const event = await LearningEvent.deleteOne({
        _id: req.params.id
      })
      res.json(event);
    } catch (error) {
      console.error(error);
      res.status(400).json(error);
    }
  },

  eventReminder: async (req, res) => {
    const { userId, message, type } = req.body
    const user = await User.findOne({ _id: userId });

    try {
      await sendEmailReminder(user.email, message, type);

      res.json({
        message: "Reminder sent successfully!"
      });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Unexpected error during Reminder' });
    }
  }

}

module.exports = eventsController;
