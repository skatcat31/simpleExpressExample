// Subscription rest-hook delivery (§spec-54..62).
//
// A ClaimResponse change notifies every active Subscription whose
// org-identifier filter matches the submitting office's interchange sender
// id. The filter is the backport-filter-criteria extension on
// Subscription.criteria (`org-identifier=<id>[,<id>…]`, §spec-58); the
// sender id is captured from the Claim's TransmissionIdentifiers extension
// at $submit and frozen on the claim record — claims without the extension
// never match org-identifier subscriptions (documented deviation).
//
// Delivery follows the IG's PAS Subscription Notification example: a
// history Bundle wrapping (1) a Parameters resource describing the event
// (subscription, topic, type, notification-event parts) and (2) the full
// PAS Response Bundle (§spec-61). Fire-and-forget: a failing webhook never
// breaks the API response; every attempt is audited (sent/failed),
// identifiers only.
//
// SSRF guard: endpoints are only accepted at Subscription creation time
// and only for this server's own origin(s) — see routes/fhir/routes/40-subscription.js.
// channel.header values are stored but NOT replayed on delivery (documented
// deviation — the demo has no consumer for them and replaying client-chosen
// headers on a server-originated request is an avoidable surface).

import { randomUUID } from 'node:crypto';

import { publicBaseUrl } from '../../lib/config.js';
import {
  BACKPORT_FILTER_CRITERIA,
  PAS_SUBSCRIPTION_TOPIC,
  nowIso,
} from './fhir.service.js';
const DELIVERY_TIMEOUT_MS = 5_000;

// The org-identifier filter list of a stored Subscription, or null when it
// carries no parsable filter. Reads the backport-filter-criteria extension
// off the criteria primitive extension (`_criteria.extension`).
export function subscriptionOrgIdentifiers(subscription) {
  const extensions = subscription?.resource?._criteria?.extension;
  if (!Array.isArray(extensions)) {
    return null;
  }
  for (const ext of extensions) {
    if (ext?.url !== BACKPORT_FILTER_CRITERIA || typeof ext.valueString !== 'string') {
      continue;
    }
    const match = /^org-identifier=([^,]+(?:,[^,]+)*)$/.exec(ext.valueString.trim());
    if (!match) {
      continue;
    }
    const ids = match[1]
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id !== '');
    if (ids.length > 0) {
      return ids;
    }
  }
  return null;
}

// The notification body: history Bundle [Parameters, PAS Response Bundle]
// per the IG's Bundle-PASSubscriptionNotification example. The Parameters
// `focus` points at the response-bundle entry by fullUrl; the subscription
// reference keeps the golden example's relative form.
function notificationBody(subscription, responseBundle, eventNumber) {
  const bundleFullUrl = `${publicBaseUrl()}/Bundle/${randomUUID()}`;
  return {
    resourceType: 'Bundle',
    id: randomUUID(),
    type: 'history',
    timestamp: nowIso(),
    entry: [
      {
        fullUrl: `${publicBaseUrl()}/Parameters/${randomUUID()}`,
        resource: {
          resourceType: 'Parameters',
          id: randomUUID(),
          parameter: [
            {
              name: 'subscription',
              valueReference: { reference: `Subscription/${subscription.id}` },
            },
            { name: 'topic', valueCanonical: PAS_SUBSCRIPTION_TOPIC },
            { name: 'type', valueCode: 'event-notification' },
            {
              name: 'notification-event',
              part: [
                { name: 'event-number', valueString: String(eventNumber) },
                { name: 'timestamp', valueInstant: nowIso() },
                { name: 'focus', valueReference: { reference: bundleFullUrl } },
              ],
            },
          ],
        },
      },
      { fullUrl: bundleFullUrl, resource: responseBundle },
    ],
  };
}

// Notify every active subscription whose org-identifier filter contains the
// claim's interchange sender id. `responseBundle` is the full PAS Response
// Bundle (§spec-61) the change is announced with — the same bundle the
// triggering operation returns its caller. Returns the number of targeted
// subscriptions (delivery outcomes are audited, never thrown).
// `plugins` is the caller's `req.app.locals.plugins` (audit + store): the
// function runs inside a request but is not itself a handler, so the plugins
// arrive by argument like every other plugin consumer in this domain.
export async function notifyClaimResponseUpdate(claimRecord, responseBundle, plugins) {
  const { audit, store } = plugins;
  const senderId = claimRecord?.state?.interchangeSenderID;
  if (typeof senderId !== 'string' || senderId === '') {
    // Claims without TransmissionIdentifiers have no sending system to
    // match — documented deviation, no delivery.
    return 0;
  }
  const subscriptions = await store.list('subscriptions');
  const targets = subscriptions.filter((subscription) => {
    if (subscription.resource?.status !== 'active') {
      return false;
    }
    const orgIdentifiers = subscriptionOrgIdentifiers(subscription);
    return orgIdentifiers !== null && orgIdentifiers.includes(senderId);
  });
  for (const subscription of targets) {
    try {
      // Per-subscription event counter (golden example: event-number "2"
      // on the second notification of a subscription).
      const eventNumber = (subscription.state?.eventNumber ?? 0) + 1;
      subscription.state = { ...(subscription.state ?? {}), eventNumber };
      await store.put('subscriptions', subscription.id, subscription);
      const channel = subscription.resource.channel ?? {};
      const result = await fetch(channel.endpoint, {
        method: 'POST',
        headers: { 'content-type': channel.payload || 'application/fhir+json' },
        body: JSON.stringify(notificationBody(subscription, responseBundle, eventNumber)),
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      });
      await audit.record({
        actor: { sub: 'system', role: 'server' },
        action: 'subscription.notify.sent',
        resourceType: 'Subscription',
        resourceId: subscription.id,
        outcome: result.ok ? 'success' : `http-${result.status}`,
      });
    } catch {
      await audit.record({
        actor: { sub: 'system', role: 'server' },
        action: 'subscription.notify.sent',
        resourceType: 'Subscription',
        resourceId: subscription.id,
        outcome: 'failed',
      });
    }
  }
  return targets.length;
}

export default { notifyClaimResponseUpdate, subscriptionOrgIdentifiers };