// Token authentication + live identity re-verification for the FHIR surface.
//
// Runs before every FHIR route except the public CapabilityStatement:
//   1. cryptographically verify the ES256 bearer token (plugins/tokens.js);
//   2. check the revocation denylist (POST /idp/revoke) — a revoked token
//      stops working immediately even though JWTs are otherwise stateless;
//   3. load the account and require it to be active, with the token's role
//      and link claims still matching the account record;
//   4. re-verify the claimed organizational links against the CURRENT store
//      state — claims are hints, the store is truth. A provider whose
//      office link was terminated in the store is rejected on the very next
//      request, with no cache to invalidate.
//
// Failure semantics: 401 = bad/expired/stale/revoked token, 403 = valid
// token but the claimed identity no longer holds (link terminated, account
// disabled).

import { HttpError } from '../../../lib/errors.js';
import { SCOPES_BY_ROLE } from '../../../lib/config.js';
import audit from '../../../plugins/audit.js';
import identity from '../../../plugins/identity.js';
import store from '../../../plugins/store.js';
import { verifyAccessToken } from '../../../plugins/tokens.js';

async function auditFailure(payload, reason) {
  await audit
    .record({
      actor: { sub: payload?.sub ?? 'anonymous', role: payload?.role ?? 'unknown' },
      action: 'auth.failed',
      outcome: reason,
    })
    .catch(() => {});
}

export default {
  before: true,
  middleware: async (req, res, next) => {
    try {
      // The CapabilityStatement is public (FHIR convention).
      if (req.path === '/metadata') {
        next();
        return;
      }

      const payload = await verifyAccessToken(req.get('authorization'));

      // Revocation denylist (POST /idp/revoke): jti is denylisted until the
      // token's natural expiry. Checked after signature verification, so only
      // tokens the IdP actually signed can ever be on this list. (verifyRawToken
      // guarantees a non-empty jti.)
      if (await store.has('revokedTokens', payload.jti)) {
        await auditFailure(payload, 'revoked');
        throw new HttpError(401, 'Token has been revoked', { issueCode: 'unknown' });
      }

      const account = await store.get('accounts', payload.sub);
      if (!account || account.status !== 'active') {
        await auditFailure(payload, 'denied-unknown-account');
        throw new HttpError(401, 'Invalid or expired token', { issueCode: 'unknown' });
      }

      const scopesByRole = SCOPES_BY_ROLE[payload.role];
      if (!scopesByRole || account.role !== payload.role) {
        // Token role no longer matches the account (stale or forged claim).
        await auditFailure(payload, 'denied-role-mismatch');
        throw new HttpError(401, 'Invalid or expired token', { issueCode: 'unknown' });
      }

      const scopes = String(payload.scope ?? '').split(' ').filter(Boolean);
      // Fail-closed scope ceiling: the token's scope claim may only name
      // scopes the role is allowed. Defense in depth against a compromised or
      // misconfigured IdP issuing over-broad tokens; subsets stay valid.
      if (scopes.some((scope) => !scopesByRole.includes(scope))) {
        await auditFailure(payload, 'denied-scope-escalation');
        throw new HttpError(401, 'Invalid or expired token', { issueCode: 'unknown' });
      }

      const links = account.links ?? {};
      const claimsMatch =
        (payload.role === 'provider' &&
          payload.practitioner === links.practitionerId &&
          payload.office === links.officeId) ||
        (payload.role === 'payerReviewer' && payload.payer === links.payerOrgId) ||
        (payload.role === 'member' && payload.member === links.memberId);
      if (!claimsMatch) {
        await auditFailure(payload, 'denied-link-claims-mismatch');
        throw new HttpError(401, 'Invalid or expired token', { issueCode: 'unknown' });
      }

      // Live re-verification against the store.
      let practitionerId;
      let officeId;
      let payerOrgId;
      let memberId;
      if (payload.role === 'provider') {
        const link = await identity.getActiveProviderLink(links.practitionerId, links.officeId);
        if (!link) {
          await auditFailure(payload, 'denied-office-link-inactive');
          throw new HttpError(403, 'Your provider-office link is no longer active', {
            issueCode: 'forbidden',
          });
        }
        practitionerId = links.practitionerId;
        officeId = links.officeId;
      } else if (payload.role === 'payerReviewer') {
        const org = await identity.getOrganization(links.payerOrgId);
        if (!org) {
          await auditFailure(payload, 'denied-payer-org-missing');
          throw new HttpError(403, 'Your payer organization is no longer known', {
            issueCode: 'forbidden',
          });
        }
        payerOrgId = links.payerOrgId;
      } else {
        const member = await identity.getMember(links.memberId);
        if (!member) {
          await auditFailure(payload, 'denied-member-missing');
          throw new HttpError(403, 'Your member record is no longer known', {
            issueCode: 'forbidden',
          });
        }
        memberId = links.memberId;
      }

      req.auth = {
        account,
        claims: payload,
        role: payload.role,
        scopes,
        practitionerId,
        officeId,
        payerOrgId,
        memberId,
      };
      next();
    } catch (error) {
      next(error);
    }
  },
};