const mongoose = require('mongoose');

// One row per installed app (browser push endpoint). Shared with the CRM and
// workspace backends: all three use the same database and this same
// collection, so the shape below must stay identical across the three repos.
// See plans/2026-12-23-push-contract.md.
const pushSubscriptionSchema = new mongoose.Schema(
  {
    // The signed-in person's user _id as a string (never an acting-for account).
    userId: { type: String, required: true },
    origin: { type: String, enum: ['www', 'workspace', 'trainings'], required: true },
    endpoint: { type: String, required: true, unique: true },
    keys: {
      p256dh: { type: String, required: true },
      auth: { type: String, required: true },
    },
    ua: { type: String, default: '' },
    lastOkAt: { type: Date, default: null },
    failCount: { type: Number, default: 0 },
  },
  { timestamps: true, collection: 'push_subscriptions' }
);

pushSubscriptionSchema.index({ userId: 1, origin: 1 });

module.exports =
  mongoose.models.PushSubscription || mongoose.model('PushSubscription', pushSubscriptionSchema);
