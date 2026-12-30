// POST /fhir/R4/Claim/{id}/$review — EXAMPLE-SPECIFIC operation.
//
// The Da Vinci PAS IG deliberately treats the payer backend as a black box
// (no standard decision operation exists), so this example adds one: payer
// reviewers decide items (approve/deny/pended) through this endpoint. It is
// declared as an example-specific extension in the CapabilityStatement and
// README. Everything else about the flow is standard PAS: decisions land as
// per-item adjudications carrying the reviewAction extension, and matching
// subscriptions are notified.

import { Router } from 'express';
import Ajv from 'ajv';
import { HttpError } from '../../lib/errors.js';
import { ifMatchMatches, isSafeId } from '../../lib/fhir.js';
import {
  REVIEW_APPROVED,
  REVIEW_DENIED,
  REVIEW_PENDED,
  applyItemDecision,
  bumpVersion,
} from '../../lib/pas.js';
import { notifyClaimResponseUpdate } from '../../lib/notify.js';
import audit from '../../plugins/audit.js';
import identity from '../../plugins/identity.js';
import store from '../../plugins/store.js';

const ajv = new Ajv({ allErrors: false });
const reviewSchema = ajv.compile({
  type: 'object',
  properties: {
    decision: { enum: ['approve', 'deny', 'pended'] },
    note: { type: 'string', maxLength: 500 },
    items: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['sequence', 'decision'],
        properties: {
          sequence: { type: 'integer', minimum: 1 },
          decision: { enum: ['approve', 'deny', 'pended'] },
        },
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
  anyOf: [{ required: ['decision'] }, { required: ['items'] }],
});

const DECISION_TO_REVIEW = {
  approve: REVIEW_APPROVED,
  deny: REVIEW_DENIED,
  pended: REVIEW_PENDED,
};

const router = Router();

router.post('/:id/$review', async (req, res, next) => {
  try {
    const auth = req.auth;
    identity.requireScope(auth, 'pa.review');

    const id = req.params.id;
    if (!isSafeId(id)) {
      throw new HttpError(404, 'Claim not found');
    }
    const record = await store.get('claims', id);
    if (!record || record.state.payerOrgId !== auth.payerOrgId) {
      // Existence-hidden: another payer's claim reads as "not found".
      throw new HttpError(404, 'Claim not found');
    }
    if (record.state.status !== 'active') {
      throw new HttpError(409, 'Cancelled claims cannot be reviewed');
    }
    // Optimistic concurrency: If-Match (taken from GET /Claim/{id}) must
    // match the claim's current version, so two reviewers racing on a claim
    // cannot silently overwrite each other's decision.
    if (!ifMatchMatches(req.get('if-match'), record.resource)) {
      throw new HttpError(
        412,
        'If-Match does not match the current version of this claim; read it again and retry',
        { issueCode: 'processing' },
      );
    }

    if (!reviewSchema(req.body)) {
      throw new HttpError(
        400,
        'Body must contain "decision" and/or "items" (approve | deny | pended)',
        { issueCode: 'required' },
      );
    }
    const { decision, note, items } = req.body;

    const responseRecord = await store.get('claimResponses', record.state.responseId);
    if (!responseRecord) {
      throw new Error('ClaimResponse missing for claim');
    }

    const claimSequences = new Set(record.resource.item.map((item) => item.sequence));
    const decisionsToApply = [];
    if (Array.isArray(items)) {
      const seen = new Set();
      for (const item of items) {
        if (!claimSequences.has(item.sequence)) {
          throw new HttpError(400, `Unknown item sequence ${item.sequence}`);
        }
        if (seen.has(item.sequence)) {
          throw new HttpError(400, `Duplicate item sequence ${item.sequence}`);
        }
        seen.add(item.sequence);
        if (record.state.cancelledItems.includes(item.sequence)) {
          throw new HttpError(400, 'Cancelled items cannot be reviewed');
        }
        decisionsToApply.push([item.sequence, DECISION_TO_REVIEW[item.decision]]);
      }
    }
    if (decision !== undefined) {
      for (const sequence of claimSequences) {
        if (!record.state.cancelledItems.includes(sequence)) {
          decisionsToApply.push([sequence, DECISION_TO_REVIEW[decision]]);
        }
      }
    }

    for (const [sequence, reviewCode] of decisionsToApply) {
      applyItemDecision(responseRecord.resource, sequence, reviewCode);
      record.state.decisions[sequence] = reviewCode;
    }
    if (typeof note === 'string' && note !== '') {
      responseRecord.resource.disposition = note;
    }
    bumpVersion(responseRecord.resource);
    // The Claim is the aggregate root: a review changes its adjudication
    // state, so its version advances too (If-Match consumers see the bump).
    bumpVersion(record.resource);
    record.state.updatedAt = new Date().toISOString();
    await store.put('claims', record.id, record);
    await store.put('claimResponses', responseRecord.id, responseRecord);

    await audit.record({
      actor: { sub: auth.account.id, role: auth.role },
      action: 'claim.reviewed',
      resourceType: 'Claim',
      resourceId: record.id,
      outcome: 'success',
    });
    await notifyClaimResponseUpdate(responseRecord.resource, record);

    res.json(responseRecord.resource);
  } catch (error) {
    next(error);
  }
});

export default { path: '/Claim', router };