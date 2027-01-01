// Subscription CRUD for the PAS subscription topic (§spec-54..62).
//
// Every Subscription must conform to the PAS Subscription profile
// (§spec-57): status/reason/criteria/channel are enforced, criteria is
// fixed to the PAS topic canonical, the org filter rides the
// backport-filter-criteria extension on criteria (§spec-58), and the
// payload-content marker is fixed to full-resource (§spec-62 — id-only and
// other content values are rejected). §spec-59: a subscription may only
// monitor the creator's own sending system identifier (their office's
// organization identifier), and only the creator may read/update/delete it.
//
// Creation is scoped to pa.submit-capable providers. SSRF guard: the
// channel endpoint must be an absolute http(s) URL on this server's own
// origin(s) — the demo webhook only ever receives deliveries from the
// server itself.
//
// Lifecycle deviation (documented): this example has no handshake flow, so
// a subscription is delivered to immediately (status defaults to 'active';
// a client may set 'requested'/'off', and 'requested' subscriptions stay
// silent until updated to 'active'). 'error' is server-set only.

import { Router } from 'express';
import { publicBaseUrl } from '../../../lib/config.js';
import { HttpError } from '../../../lib/errors.js';
import {
  BACKPORT_FILTER_CRITERIA,
  BACKPORT_PAYLOAD_CONTENT,
  PAS_SUBSCRIPTION_TOPIC,
  SUBSCRIPTION_CLIENT_STATUSES,
  SUBSCRIPTION_PAYLOAD_CONTENT,
  fhirId,
  isSafeId,
  nowIso,
} from '../fhir.service.js';
import { searchBundle } from '../pas.service.js';

const router = Router();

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

// §spec-58: parse the org-identifier filter off the criteria primitive
// extension. The extension is required — a filter-less subscription cannot
// satisfy §spec-58 and would have no delivery semantics.
function parseOrgFilterCriteria(body) {
  const extensions = body._criteria?.extension;
  const filter = Array.isArray(extensions)
    ? extensions.find(
        (ext) =>
          ext?.url === BACKPORT_FILTER_CRITERIA &&
          typeof ext.valueString === 'string',
      )
    : undefined;
  if (!filter) {
    throw new HttpError(
      400,
      'criteria must carry a backport-filter-criteria extension: org-identifier=<sending system identifier> (§spec-58)',
      { issueCode: 'required' },
    );
  }
  const match = /^org-identifier=([^,]+(?:,[^,]+)*)$/.exec(filter.valueString.trim());
  if (!match) {
    throw new HttpError(
      400,
      'filter criteria must be org-identifier=<id>[,<id>…] (§spec-58)',
      { issueCode: 'value' },
    );
  }
  // The regex guarantees every comma-separated part is non-empty, and the
  // whole-string trim above runs first, so the last part can never be
  // whitespace-only: the filtered list always holds at least one id.
  return match[1]
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '');
}

// §spec-59: a subscription monitors a particular sending system's prior
// authorizations, so it may only be created/modified by that sending
// system. Here the sending system identifier is the creator's office
// organization identifier — the same value validated against submitted
// claims' TransmissionIdentifiers (§spec-58 capture).
async function assertOwnSendingSystem(auth, orgIdentifiers, plugins) {
  const { identity } = plugins;
  const ownIdentifier = await identity.getOrganizationIdentifier(auth.officeId);
  if (typeof ownIdentifier !== 'string' || ownIdentifier === '') {
    // Server-side misconfiguration, never a client error: fail loudly.
    throw new Error('Submitting office has no organization identifier');
  }
  if (!orgIdentifiers.every((id) => id === ownIdentifier)) {
    throw new HttpError(
      400,
      'a subscription may only monitor the creator\'s own sending system identifier (§spec-59)',
      { issueCode: 'invariant' },
    );
  }
}

// §spec-62: the payload-content marker is fixed to full-resource.
function assertFullResourceContent(channel) {
  const extensions = channel._payload?.extension;
  const content = Array.isArray(extensions)
    ? extensions.find((ext) => ext?.url === BACKPORT_PAYLOAD_CONTENT)
    : undefined;
  if (content?.valueCode !== SUBSCRIPTION_PAYLOAD_CONTENT) {
    throw new HttpError(
      400,
      `channel payload content must be '${SUBSCRIPTION_PAYLOAD_CONTENT}' (§spec-62); other content values are not supported`,
      { issueCode: 'value' },
    );
  }
}

// Validate a create/update body and build the stored Subscription resource
// (server-assigned id; everything else as sent, normalized where the
// profile fixes it). Shared by POST and PUT so both enforce §spec-57.
async function buildSubscriptionResource(body, auth, id, plugins) {
  if (!body || typeof body !== 'object' || body.resourceType !== 'Subscription') {
    throw new HttpError(400, 'A Subscription resource is required', {
      issueCode: 'required',
    });
  }
  // Status: server-assigned when absent; 'error' is server-set only.
  let status = 'active';
  if (body.status !== undefined) {
    if (!SUBSCRIPTION_CLIENT_STATUSES.has(body.status)) {
      throw new HttpError(
        400,
        'status must be one of requested, active, off',
        { issueCode: 'value' },
      );
    }
    status = body.status;
  }
  // Profile min cardinalities: reason 1..1, criteria 1..1 (fixed topic).
  if (typeof body.reason !== 'string' || body.reason.trim() === '') {
    throw new HttpError(400, 'reason is required (§spec-57)', {
      issueCode: 'required',
    });
  }
  if (body.reason.length > 1000) {
    throw new HttpError(400, 'reason must be at most 1000 characters', {
      issueCode: 'value',
    });
  }
  if (body.criteria !== PAS_SUBSCRIPTION_TOPIC) {
    throw new HttpError(
      400,
      `criteria must be the PAS subscription topic: ${PAS_SUBSCRIPTION_TOPIC}`,
      { issueCode: 'value' },
    );
  }
  const orgIdentifiers = parseOrgFilterCriteria(body);
  await assertOwnSendingSystem(auth, orgIdentifiers, plugins);

  // Channel (§spec-56: rest-hook only).
  const channel = body.channel;
  if (!channel || typeof channel !== 'object') {
    throw new HttpError(400, 'channel is required (§spec-57)', {
      issueCode: 'required',
    });
  }
  if (channel.type !== 'rest-hook') {
    throw new HttpError(400, 'channel.type must be rest-hook (§spec-56)', {
      issueCode: 'value',
    });
  }
  if (typeof channel.endpoint !== 'string' || channel.endpoint === '') {
    throw new HttpError(400, 'channel.endpoint is required (§spec-57)', {
      issueCode: 'required',
    });
  }
  if (channel.endpoint.length > 500) {
    throw new HttpError(400, 'channel.endpoint must be at most 500 characters', {
      issueCode: 'value',
    });
  }
  assertEndpointAllowed(channel.endpoint);
  if (typeof channel.payload !== 'string' || channel.payload.trim() === '') {
    throw new HttpError(400, 'channel.payload (MIME type) is required (§spec-57)', {
      issueCode: 'required',
    });
  }
  assertFullResourceContent(channel);
  if (
    channel.header !== undefined &&
    (!Array.isArray(channel.header) ||
      channel.header.some((header) => typeof header !== 'string' || header === ''))
  ) {
    throw new HttpError(400, 'channel.header must be an array of non-empty strings', {
      issueCode: 'invalid',
    });
  }

  const resource = {
    resourceType: 'Subscription',
    id,
    status,
    reason: body.reason,
    criteria: PAS_SUBSCRIPTION_TOPIC,
    _criteria: {
      extension: [
        {
          url: BACKPORT_FILTER_CRITERIA,
          valueString: `org-identifier=${orgIdentifiers.join(',')}`,
        },
      ],
    },
    channel: {
      type: 'rest-hook',
      endpoint: channel.endpoint,
      payload: channel.payload,
      _payload: {
        extension: [
          { url: BACKPORT_PAYLOAD_CONTENT, valueCode: SUBSCRIPTION_PAYLOAD_CONTENT },
        ],
      },
      ...(channel.header !== undefined ? { header: [...channel.header] } : {}),
    },
  };
  return { resource, orgIdentifiers };
}

router.post('/', async (req, res, next) => {
  try {
    const plugins = req.app.locals.plugins;
    const { audit, identity, store } = plugins;
    const auth = req.auth;
    identity.requireScope(auth, 'pa.subscribe');
    const id = fhirId();
    const { resource, orgIdentifiers } = await buildSubscriptionResource(req.body, auth, id, plugins);
    const record = {
      id,
      resource,
      state: {
        createdBy: auth.account.id,
        createdAt: nowIso(),
        orgIdentifiers,
        eventNumber: 0,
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
    res
      .status(201)
      .set('Location', `${publicBaseUrl()}/fhir/R4/Subscription/${id}`)
      .json(resource);
  } catch (error) {
    next(error);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const { identity, store } = req.app.locals.plugins;
    const auth = req.auth;
    identity.requireScope(auth, 'pa.subscribe');
    const all = await store.list('subscriptions');
    const mine = all.filter((record) => record.state.createdBy === auth.account.id);
    res.json(searchBundle(mine.map((record) => record.resource), publicBaseUrl()));
  } catch (error) {
    next(error);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const { identity, store } = req.app.locals.plugins;
    const auth = req.auth;
    identity.requireScope(auth, 'pa.subscribe');
    const id = req.params.id;
    if (!isSafeId(id)) {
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

// §spec-55/59: update is creator-only and re-runs the full §spec-57
// validation. The stored id, ownership, and per-subscription event counter
// survive; the resource itself is replaced.
router.put('/:id', async (req, res, next) => {
  try {
    const plugins = req.app.locals.plugins;
    const { audit, identity, store } = plugins;
    const auth = req.auth;
    identity.requireScope(auth, 'pa.subscribe');
    const id = req.params.id;
    if (!isSafeId(id)) {
      throw new HttpError(404, 'Subscription not found');
    }
    const record = await store.get('subscriptions', id);
    if (!record || record.state.createdBy !== auth.account.id) {
      throw new HttpError(404, 'Subscription not found');
    }
    const { resource, orgIdentifiers } = await buildSubscriptionResource(req.body, auth, id, plugins);
    record.resource = resource;
    record.state.orgIdentifiers = orgIdentifiers;
    await store.put('subscriptions', id, record);
    await audit.record({
      actor: { sub: auth.account.id, role: auth.role },
      action: 'subscription.updated',
      resourceType: 'Subscription',
      resourceId: id,
      outcome: 'success',
    });
    res.json(resource);
  } catch (error) {
    next(error);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const { audit, identity, store } = req.app.locals.plugins;
    const auth = req.auth;
    identity.requireScope(auth, 'pa.subscribe');
    const id = req.params.id;
    if (!isSafeId(id)) {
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