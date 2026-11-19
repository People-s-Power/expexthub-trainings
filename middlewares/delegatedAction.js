const {
  requestsActingOwner,
  resolveActingOwner,
  scopeIdOf,
} = require('../utils/actingOwner.js');

/**
 * Require an action grant only when the request is acting for another account.
 *
 * Appointment booking is also a learner feature, so ordinary authenticated
 * callers must retain the original self-service behavior. A member carrying an
 * acting-owner header is different: their stored grant is checked and the
 * provider is published as `req.scopeUserId` for the controller to use.
 */
const delegatedAction = (privilege) => async (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ message: 'Authentication required' });
  }

  try {
    if (requestsActingOwner(req)) {
      const authz = await resolveActingOwner(req, privilege);
      if (!authz.ok) {
        return res.status(authz.status).json({ message: authz.message });
      }
      if (authz.acting) {
        req.actingOwner = authz.scoper;
        req.scopeUserId = String(authz.scoper._id);
        return next();
      }
    }

    req.actingOwner = null;
    req.scopeUserId = String(scopeIdOf(req));
    return next();
  } catch (error) {
    console.error('Delegated action check failed:', error);
    return res.status(500).json({ message: 'Unable to verify your access' });
  }
};

module.exports = delegatedAction;
