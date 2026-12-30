// Identity-link re-verification: the core security idea of this example.
//
// JWT claims are HINTS, the store is TRUTH. On every request the middleware
// verifies the token cryptographically, then re-checks the claimed links
// (provider works at office, office participates in plan, member has an
// active pay span covering the service dates) against the current store
// state. Terminating a link in the store takes effect on the very next
// request — there are no admin endpoints, so nothing can silently drift.
//
// Pay-span permutation rules (seeded deliberately):
//   - a span only counts when status === 'active' AND the date is within
//     [activeFrom, activeTo] (activeTo optional = open-ended);
//   - overlapping active spans: the latest-starting one wins;
//   - a gap between consecutive spans: services in the gap have no coverage;
//   - future-dated spans are not yet active for earlier service dates.

import { HttpError } from '../lib/errors.js';
import store from './store.js';

export function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

// Generic active-on-date check used by links, participations, and spans.
export function isActiveOn(record, date) {
  if (!record || record.status !== 'active') {
    return false;
  }
  if (typeof record.activeFrom === 'string' && record.activeFrom > date) {
    return false;
  }
  if (typeof record.activeTo === 'string' && record.activeTo < date) {
    return false;
  }
  return true;
}

export async function getAccount(id) {
  return store.get('accounts', id);
}

export async function getOrganization(id) {
  return store.get('organizations', id);
}

// The organization's primary identifier value (seed records carry a single
// identifier object; arrays are tolerated). Used for the §spec-58/59
// sending-system identifier checks on subscriptions and claim submissions.
export async function getOrganizationIdentifier(id) {
  const record = await store.get('organizations', id);
  if (!record) {
    return undefined;
  }
  const identifier = Array.isArray(record.identifier)
    ? record.identifier[0]
    : record.identifier;
  return typeof identifier?.value === 'string' ? identifier.value : undefined;
}

export async function getPractitioner(id) {
  return store.get('providers', id);
}

export async function getMember(id) {
  return store.get('members', id);
}

export async function getPlan(id) {
  return store.get('plans', id);
}

// Active provider<->office link covering `date`, or null.
export async function getActiveProviderLink(practitionerId, officeId, date = todayISO()) {
  const links = await store.list('providerOfficeLinks');
  return (
    links.find(
      (link) =>
        link.practitionerId === practitionerId &&
        link.officeId === officeId &&
        isActiveOn(link, date),
    ) ?? null
  );
}

// Active office<->plan participation covering `date`, or null.
export async function getActiveParticipation(officeId, planId, date) {
  const participations = await store.list('planParticipations');
  return (
    participations.find(
      (participation) =>
        participation.officeId === officeId &&
        participation.planId === planId &&
        isActiveOn(participation, date),
    ) ?? null
  );
}

// Does any office actively participate in any plan of this payer? Used to
// scope payerReviewer visibility to their own plan families.
export async function officeParticipatesWithPayer(officeId, payerOrgId) {
  const plans = await store.list('plans');
  const planIds = new Set(plans.filter((plan) => plan.payerOrgId === payerOrgId).map((plan) => plan.id));
  const participations = await store.list('planParticipations');
  return participations.some(
    (participation) =>
      participation.officeId === officeId &&
      planIds.has(participation.planId) &&
      isActiveOn(participation, todayISO()),
  );
}

// Resolve the pay span covering `date` for member+plan. Overlapping active
// spans: latest start wins. Returns null when there is no coverage.
export async function resolvePaySpan(memberId, planId, date) {
  const spans = await store.list('paySpans');
  const covering = spans.filter(
    (span) =>
      span.memberId === memberId &&
      span.planId === planId &&
      isActiveOn(span, date) &&
      // A product-restricted span only covers its own product.
      (span.productId === undefined || span.productId === null),
  );
  if (covering.length === 0) {
    return null;
  }
  return [...covering].sort((a, b) => (a.activeFrom < b.activeFrom ? 1 : a.activeFrom > b.activeFrom ? -1 : 0))[0];
}

// Resolve a span that covers `date` for member+plan AND applies to the given
// product (product-restricted spans must match the product id).
export async function resolvePaySpanForProduct(memberId, planId, date, productId) {
  const spans = await store.list('paySpans');
  const covering = spans.filter(
    (span) =>
      span.memberId === memberId &&
      span.planId === planId &&
      isActiveOn(span, date) &&
      (span.productId === undefined || span.productId === null || span.productId === productId),
  );
  if (covering.length === 0) {
    return null;
  }
  return [...covering].sort((a, b) => (a.activeFrom < b.activeFrom ? 1 : a.activeFrom > b.activeFrom ? -1 : 0))[0];
}

export async function getPlansForPayer(payerOrgId) {
  const plans = await store.list('plans');
  return plans.filter((plan) => plan.payerOrgId === payerOrgId);
}

// Map a bundle Patient identifier (system AND value) to a member. Both parts
// must match a seeded member-id slice: a value alone is not an identifier —
// different systems can carry colliding values (MRNs and the like), and
// matching on value only would let a wrong-system identifier resolve to a
// member.
export async function findMemberByMemberId(system, value) {
  if (typeof system !== 'string' || system === '' || typeof value !== 'string' || value === '') {
    return undefined;
  }
  const members = await store.list('members');
  return members.find((member) =>
    (member.memberIds ?? []).some(
      (slice) => slice.system === system && slice.value === value,
    ),
  );
}

export function memberHasPayerSlice(member, payerOrgId) {
  return Boolean(
    member &&
      (member.memberIds ?? []).some((slice) => slice.payerOrgId === payerOrgId),
  );
}

// Find a plan product by service code (CPT/HCPCS/NDC) under a plan.
export async function findProductByServiceCode(planId, code) {
  if (typeof code !== 'string' || code === '') {
    return undefined;
  }
  const products = await store.list('planProducts');
  return products.find(
    (product) => product.planId === planId && (product.serviceCodes ?? []).includes(code),
  );
}

export function hasScope(auth, scope) {
  return Boolean(auth && Array.isArray(auth.scopes) && auth.scopes.includes(scope));
}

// Operation-level scope gate: valid token, wrong scope => 403 (the split is
// 401 authn / 403 authz / 404 existence-hidden).
export function requireScope(auth, scope) {
  if (!hasScope(auth, scope)) {
    throw new HttpError(403, `This operation requires the ${scope} scope`, {
      issueCode: 'forbidden',
    });
  }
}

export default {
  todayISO,
  isActiveOn,
  getAccount,
  getOrganization,
  getOrganizationIdentifier,
  getPractitioner,
  getMember,
  getPlan,
  getActiveProviderLink,
  getActiveParticipation,
  officeParticipatesWithPayer,
  resolvePaySpan,
  resolvePaySpanForProduct,
  getPlansForPayer,
  findMemberByMemberId,
  memberHasPayerSlice,
  findProductByServiceCode,
  hasScope,
  requireScope,
};