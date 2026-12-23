// Phone push notifications for the installed app.
// Mounted at /push (see app.js): GET /push/config, POST /push/subscribe,
// POST /push/unsubscribe, POST /push/test. Contract: plans/2026-12-23-push-contract.md.
//
// Subscriptions belong to the PERSON signed in (req.user), never to an account
// a team member is acting for (the X-Acting-Owner header is ignored here).
const express = require('express');
const authenticate = require('../middlewares/auth.js');
const push = require('../services/pushService.js');

const personId = (req) => String((req.user && (req.user.id || req.user._id)) || '').trim();

function createPushRouter({ auth = authenticate } = {}) {
  const router = express.Router();

  router.use(auth, (req, res, next) => {
    if (!personId(req)) return res.status(401).json({ message: 'Authentication required' });
    return next();
  });

  router.get('/config', (req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.status(200).json(push.configFor(personId(req)));
  });

  router.post('/subscribe', async (req, res) => {
    const parsed = push.parseSubscription(req.body || {}, req.headers['user-agent']);
    if (parsed.error) return res.status(400).json({ message: parsed.error });
    try {
      await push.saveSubscription(personId(req), parsed);
      return res.status(200).json({ ok: true });
    } catch (error) {
      console.error('[push] subscribe failed:', (error && error.name) || 'error');
      return res.status(500).json({ message: 'Could not save the subscription' });
    }
  });

  router.post('/unsubscribe', async (req, res) => {
    const endpoint = req.body && typeof req.body.endpoint === 'string' ? req.body.endpoint.trim() : '';
    if (!endpoint || endpoint.length > 1000) return res.status(400).json({ message: 'endpoint is required' });
    try {
      await push.removeSubscription(personId(req), endpoint);
      return res.status(200).json({ ok: true });
    } catch (error) {
      console.error('[push] unsubscribe failed:', (error && error.name) || 'error');
      return res.status(500).json({ message: 'Could not remove the subscription' });
    }
  });

  router.post('/test', async (req, res) => {
    const userId = personId(req);
    if (!push.isEnabledFor(userId)) {
      return res.status(403).json({ message: 'Push notifications are not enabled for this account' });
    }
    const sent = await push.sendTest(userId);
    return res.status(200).json({ sent });
  });

  return router;
}

module.exports = createPushRouter();
module.exports.createPushRouter = createPushRouter;
