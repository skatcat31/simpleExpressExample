// Subscription CRUD (PAS-style rest-hook subscriptions, minimal demo).
//
// Creation is scoped to pa.submit-capable providers and restricted to
// subscriptions the caller owns. SSRF guard: the channel endpoint must be
// an absolute http(s) URL on this server's own origin(s) — the demo webhook
// only ever receives deliveries from the server itself.
//
// Criteria mini-language: "ClaimResponse", "ClaimResponse.patient=Patient/{id}",
// "ClaimResponse.insurer=Organization/{id}" (documented simplification).

import { Router } from 'express';
import Ajv from 'ajv';
import { HttpError } from '../../lib/errors.js';
import { fhirId, nowIso } from '../../lib/fhir.js';
import { searchBundle } from '../../lib/pas.js';
import audit from '../../plugins/audit.js';
import identity from '../../plugins/identity.js';
import store from '../../plugins/store.js';

const ajv = new Ajv({ allErrors: false });
const subscriptionSchema = ajv.compile({
  type: 'object',
  required: ['criteria', 'endpoint'],
  properties: {
    criteria: { type: 'string', minLength: 1, maxLength: 200 },
    endpoint: { type: 'string', minLength: 1, maxLength: 500 },
    payload: { type: 'string', enum: ['application/fhir+json'] },
  },
  additionalProperties: false,
});

const ID_RE = /^[A-Za-z0-9-.]{1,64}$/;

const router = Router();

function baseUrl(req) {
  return `${req.protocol}://${req.get('host')}`;
}

// Allowed endpoint origins: PA_PUBLIC_BASE_URL (when set) plus the local
// origins implied by PORT. Read lazily so tests can point it at an ephemeral
// port after listening.
function allowedOrigins() {
  const origins = new Set();
  const base = process.env.PA_PUBLIC_BASE_URL;
  if (typeof base === 'string' && base !== '') {
    try {
      origins.add(new URL(base).origin);
    } catch {
      // Ignore a misconfigured base URL; the PORT-derived origins still apply.
    }
  }
  const port = Number.parseInt(process.env.PORT ?? '', 10);
  const effectivePort = Number.isSafeInteger(port) && port > 0 ? port : 3000;
  origins.add(`http://localhost:${effectivePort}`);
  origins.add(`http://127.0.0.1:${effectivePort}`);
  return origins;
}

function assertEndpointAllowed(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new HttpError(400, 'channel.endpoint must be an absolute URL', {
      issueCode: 'invalid',
    });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, 'channel.endpoint must be an http(s) URL', {
      issueCode: 'invalid',
    });
  }
  if (!allowedOrigins().has(url.origin)) {
    throw new HttpError(
      400,
      'channel.endpoint must be this server\'s own origin (SSRF guard)',
      { issueCode: 'invalid' },
    );
  }
  return url;
}

router.post('/', async (req, res, next) => {
  try {
    const auth = req.auth;
    identity.requireScope(auth, 'pa.subscribe');
    if (!subscriptionSchema(req.body)) {
      throw new HttpError(400, 'criteria and endpoint are required', { issueCode: 'required' });
    }
    const { criteria, endpoint, payload } = req.body;
    assertEndpointAllowed(endpoint);

    const id = fhirId();
    const record = {
      id,
      resource: {
        resourceType: 'Subscription',
        id,
        status: 'active',
        criteria,
        channel: {
          type: 'rest-hook',
          endpoint,
          payload: payload ?? 'application/fhir+json',
        },
      },
      state: {
        createdBy: auth.account.id,
        createdAt: nowIso(),
      },
    };
    await store.put('subscriptions', id, record);
    await audit.record({
      actor: { sub: auth.account.id, role: auth.role },
      action: 'subscription.created',
      resourceType: 'Subscription',
      resourceId: id,
      outcome: 'success',
    });
    res.status(201).json(record.resource);
  } catch (error) {
    next(error);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const auth = req.auth;
    identity.requireScope(auth, 'pa.subscribe');
    const all = await store.list('subscriptions');
    const mine = all.filter((record) => record.state.createdBy === auth.account.id);
    res.json(searchBundle(mine.map((record) => record.resource), baseUrl(req)));
  } catch (error) {
    next(error);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const auth = req.auth;
    identity.requireScope(auth, 'pa.subscribe');
    const id = req.params.id;
    if (!ID_RE.test(id)) {
      throw new HttpError(404, 'Subscription not found');
    }
    const record = await store.get('subscriptions', id);
    if (!record || record.state.createdBy !== auth.account.id) {
      throw new HttpError(404, 'Subscription not found');
    }
    res.json(record.resource);
  } catch (error) {
    next(error);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const auth = req.auth;
    identity.requireScope(auth, 'pa.subscribe');
    const id = req.params.id;
    if (!ID_RE.test(id)) {
      throw new HttpError(404, 'Subscription not found');
    }
    const record = await store.get('subscriptions', id);
    if (!record || record.state.createdBy !== auth.account.id) {
      throw new HttpError(404, 'Subscription not found');
    }
    await store.delete('subscriptions', id);
    await audit.record({
      actor: { sub: auth.account.id, role: auth.role },
      action: 'subscription.deleted',
      resourceType: 'Subscription',
      resourceId: id,
      outcome: 'success',
    });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

export default { path: '/Subscription', router };