// Demo subscription webhook receiver. Subscription rest-hook delivery posts
// the PAS subscription notification here — a history Bundle wrapping a
// Parameters resource and the full PAS Response Bundle (§spec-61); the
// server logs the receipt to the audit trail. This is a demo endpoint:
// subscription endpoints are restricted to this server's own origin at
// creation time (SSRF guard), so this receiver is only reachable by the
// server itself. It validates the minimal notification shape and never
// trusts the payload beyond that. Mounted at /demo/webhook by the
// demo-webhook domain root.

import { Router } from 'express';
import audit from '../../../plugins/audit.js';
import { HttpError } from '../../../lib/errors.js';

const router = Router();

router.post('/', async (req, res, next) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || body.resourceType !== 'Bundle' || !Array.isArray(body.entry)) {
      throw new HttpError(400, 'Webhook payload must be a notification Bundle');
    }
    const parameters = body.entry.find((entry) => entry?.resource?.resourceType === 'Parameters')
      ?.resource;
    const responseBundle = body.entry.find((entry) => entry?.resource?.resourceType === 'Bundle')
      ?.resource;
    if (!parameters || !responseBundle) {
      throw new HttpError(400, 'Notification must carry a Parameters resource and a PAS Response Bundle');
    }
    const claimResponse = (responseBundle.entry ?? []).find(
      (entry) => entry?.resource?.resourceType === 'ClaimResponse',
    )?.resource;
    if (!claimResponse) {
      throw new HttpError(400, 'Notification response bundle must carry a ClaimResponse');
    }
    await audit.record({
      actor: { sub: 'system', role: 'server' },
      action: 'subscription.notify.received',
      resourceType: 'ClaimResponse',
      resourceId: typeof claimResponse.id === 'string' ? claimResponse.id : null,
      outcome: 'success',
    });
    res.status(200).json({ received: true, resourceType: 'ClaimResponse' });
  } catch (error) {
    next(error);
  }
});

export default { path: '/', router };