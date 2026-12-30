// Subscription rest-hook delivery. When a ClaimResponse changes (new pended
// response on submit, decisions on $review), every active Subscription whose
// criteria match is notified by POSTing the resource to its endpoint.
//
// Criteria mini-language (documented simplification of FHIR subscription
// criteria): "ClaimResponse", "ClaimResponse.patient=Patient/{id}", or
// "ClaimResponse.insurer=Organization/{id}".
//
// SSRF guard: endpoints are only accepted at Subscription creation time and
// only for this server's own origin(s) — see routes/40-subscription.js.

import audit from '../plugins/audit.js';
import store from '../plugins/store.js';

const DELIVERY_TIMEOUT_MS = 5_000;

function matchesCriteria(criteria, response) {
  if (typeof criteria !== 'string' || criteria.trim() === '') {
    return true;
  }
  const match = /^([A-Z][A-Za-z]+)(?:\.([a-zA-Z]+))?=(.*)$/.exec(criteria.trim());
  if (!match) {
    // Bare resource type without "=" (e.g. "ClaimResponse").
    return criteria.trim() === 'ClaimResponse';
  }
  if (match[1] !== 'ClaimResponse') {
    return false;
  }
  if (!match[2]) {
    return true;
  }
  if (match[2] === 'patient') {
    return response.patient?.reference === match[3];
  }
  if (match[2] === 'insurer') {
    return response.insurer?.reference === match[3];
  }
  return false;
}

// Fire-and-forget delivery: a failing webhook must never break the API
// response. Every attempt is audited (sent/failed) — identifiers only.
export async function notifyClaimResponseUpdate(response, claimRecord) {
  const subscriptions = await store.list('subscriptions');
  const targets = subscriptions.filter(
    (subscription) =>
      subscription.resource?.status === 'active' &&
      matchesCriteria(subscription.resource.criteria, response),
  );
  for (const subscription of targets) {
    const endpoint = subscription.resource.channel?.endpoint;
    try {
      const result = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/fhir+json' },
        body: JSON.stringify(response),
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      });
      await audit.record({
        actor: { sub: 'system', role: 'server' },
        action: 'subscription.notify.sent',
        resourceType: 'Subscription',
        resourceId: subscription.id,
        outcome: result.ok ? 'success' : `http-${result.status}`,
      });
    } catch (error) {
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

export default { notifyClaimResponseUpdate, matchesCriteria };