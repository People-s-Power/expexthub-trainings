const mongoose = require('mongoose');
const { attachNotificationHooks } = require('../services/pushService.js');


const notificationSchema = new mongoose.Schema({
    title: String,
    content: String,
    contentId:String,
    read:Boolean,
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User' 
    },
    createdAt: { 
        type: Date, 
        default: Date.now 
    } 
});

// Phone push: every new bell notification is also pushed to the recipient's
// installed app(s). Fire-and-forget; never affects the save.
attachNotificationHooks(notificationSchema);

const Notification = new mongoose.model("Notification", notificationSchema);

module.exports = Notification;