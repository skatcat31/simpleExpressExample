// Demo subscription webhook receiver. Subscription rest-hook delivery posts
// ClaimResponse resources here; the server logs the receipt to the audit
// trail. This is a demo endpoint: subscription endpoints are restricted to
// this server's own origin at creation time (SSRF guard), so this receiver
// is only reachable by the server itself. It validates the minimal resource
// shape and never trusts the payload beyond that.

import { Router } from 'express';
import audit from '../plugins/audit.js';
import { HttpError } from '../lib/errors.js';

const router = Router();

router.post('/', async (req, res, next) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || body.resourceType !== 'ClaimResponse') {
      throw new HttpError(400, 'Webhook payload must be a ClaimResponse resource');
    }
    await audit.record({
      actor: { sub: 'system', role: 'server' },
      action: 'subscription.notify.received',
      resourceType: 'ClaimResponse',
      resourceId: typeof body.id === 'string' ? body.id : null,
      outcome: 'success',
    });
    res.status(200).json({ received: true, resourceType: body.resourceType });
  } catch (error) {
    next(error);
  }
});

export default { path: '/demo/webhook', router };