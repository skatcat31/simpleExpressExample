// POST /fhir/R4/Claim/{id}/$review — EXAMPLE-SPECIFIC operation.
//
// The Da Vinci PAS IG deliberately treats the payer backend as a black box
// (no standard decision operation exists), so this example adds one: payer
// reviewers decide items (approve/deny/pended/modify) through this endpoint.
// It is declared as an example-specific extension in the CapabilityStatement
// and README. Everything else about the flow is standard PAS: decisions land
// as per-item adjudications carrying the reviewAction extension (§spec-36
// X12 306 codes), a "modify" decision returns the authorized detail as a
// ClaimResponse.addItem (§spec-37), and matching subscriptions are notified.

import { Router } from 'express';
import Ajv from 'ajv';
import { publicBaseUrl } from '../../lib/config.js';
import { HttpError } from '../../lib/errors.js';
import { ifMatchMatches, isSafeId } from '../../lib/fhir.js';
import {
  REVIEW_APPROVED,
  REVIEW_DENIED,
  REVIEW_MODIFY,
  REVIEW_PENDED,
  applyItemDecision,
  bumpVersion,
  pasResponseBundle,
} from '../../lib/pas.js';
import { notifyClaimResponseUpdate } from '../../lib/notify.js';
import audit from '../../plugins/audit.js';
import identity from '../../plugins/identity.js';
import store from '../../plugins/store.js';

const ajv = new Ajv({ allErrors: false });
const reviewSchema = ajv.compile({
  type: 'object',
  properties: {
    decision: { enum: ['approve', 'deny', 'pended', 'modify'] },
    note: { type: 'string', maxLength: 500 },
    reason: { type: 'object' },
    items: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['sequence', 'decision'],
        properties: {
          sequence: { type: 'integer', minimum: 1 },
          decision: { enum: ['approve', 'deny', 'pended', 'modify'] },
          // §spec-36: partial-quantity approval IS the modify case — the
          // route rejects approvedUnits on any other decision.
          approvedUnits: { type: 'integer', minimum: 0 },
          reason: { type: 'object' },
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
  modify: REVIEW_MODIFY,
};

// A CodeableConcept is usable when it carries at least one coding with a
// code, or a non-empty text. The shape rule is semantic, so it is checked
// here rather than in the ajv schema.
function isCodeableConcept(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const hasCoding =
    Array.isArray(value.coding) &&
    value.coding.length > 0 &&
    value.coding.every(
      (coding) =>
        coding !== null &&
        typeof coding === 'object' &&
        typeof coding.code === 'string' &&
        coding.code !== '',
    );
  return hasCoding || (typeof value.text === 'string' && value.text !== '');
}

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
        'Body must contain "decision" and/or "items" (approve | deny | pended | modify)',
        { issueCode: 'required' },
      );
    }
    const { decision, note, reason, items } = req.body;
    // All decision fields are optional extensions of the base flow: a plain
    // deny/approve without reason stays valid (backward compatible).
    if (reason !== undefined) {
      if (decision === undefined) {
        throw new HttpError(400, 'A whole-claim "reason" requires a whole-claim "decision"', {
          issueCode: 'invalid',
        });
      }
      if (!isCodeableConcept(reason)) {
        throw new HttpError(
          400,
          '"reason" must be a CodeableConcept with a coding or text',
          { issueCode: 'invalid' },
        );
      }
    }
    if (Array.isArray(items)) {
      for (const item of items) {
        if (item.reason !== undefined && !isCodeableConcept(item.reason)) {
          throw new HttpError(
            400,
            `Item ${item.sequence} "reason" must be a CodeableConcept with a coding or text`,
            { issueCode: 'invalid' },
          );
        }
      }
    }

    const responseRecord = await store.get('claimResponses', record.state.responseId);
    if (!responseRecord) {
      throw new Error('ClaimResponse missing for claim');
    }

    const claimSequences = new Set(record.resource.item.map((item) => item.sequence));
    const claimItemBySequence = new Map(
      record.resource.item.map((item) => [item.sequence, item]),
    );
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
        if (item.approvedUnits !== undefined && item.decision !== 'modify') {
          // §spec-36: a partial-quantity approval IS the modify case; on
          // approve/deny/pended the quantity would have nowhere to land.
          throw new HttpError(
            400,
            `Item ${item.sequence} "approvedUnits" requires the "modify" decision`,
            { issueCode: 'invalid' },
          );
        }
        decisionsToApply.push({
          sequence: item.sequence,
          reviewCode: DECISION_TO_REVIEW[item.decision],
          reason: item.reason,
          quantity: item.approvedUnits,
          // §spec-37: the authorized detail echoes the requested service —
          // R4's ClaimResponse.addItem requires productOrService, and the
          // request is the only source for it.
          productOrService:
            item.decision === 'modify'
              ? claimItemBySequence.get(item.sequence)?.productOrService
              : undefined,
        });
      }
    }
    if (decision !== undefined) {
      // The whole-claim decision applies last: on overlapping sequences it
      // wins over per-item decisions (documented merge order).
      for (const sequence of claimSequences) {
        if (!record.state.cancelledItems.includes(sequence)) {
          decisionsToApply.push({
            sequence,
            reviewCode: DECISION_TO_REVIEW[decision],
            reason,
            productOrService:
              decision === 'modify'
                ? claimItemBySequence.get(sequence)?.productOrService
                : undefined,
          });
        }
      }
    }

    for (const entry of decisionsToApply) {
      applyItemDecision(responseRecord.resource, entry.sequence, entry.reviewCode, {
        reason: entry.reason,
        quantity: entry.quantity,
        productOrService: entry.productOrService,
      });
      record.state.decisions[entry.sequence] = entry.reviewCode;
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
    // §spec-61: the notification carries the full PAS Response Bundle —
    // the decided ClaimResponse plus the Claim it adjudicates. ($review's
    // own response stays a bare ClaimResponse: it is an example-specific
    // operation, not a PAS transaction.)
    const notificationBundle = pasResponseBundle(responseRecord.resource, [
      {
        fullUrl: `${publicBaseUrl()}/fhir/R4/Claim/${record.id}`,
        resource: record.resource,
      },
    ]);
    await notifyClaimResponseUpdate(record, notificationBundle);

    res.json(responseRecord.resource);
  } catch (error) {
    next(error);
  }
});

export default { path: '/Claim', router };