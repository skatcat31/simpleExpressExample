// Questionnaire resource — the FAM questionnaire library stand-in
// (§ainfo-3/§ainfo-6). In a real deployment the payer's DTR service owns
// these resources and the TRN is the context id used to retrieve them;
// this example seeds one Questionnaire keyed by its TRN, so a claim pended
// with the 102089-0 code resolves its questionnaire-context input here.
//
// Read-only, id-addressed only (no search surface declared). Scope:
// pa.inquire or pa.review — the provider completing a FAM task and the
// payer reviewer who pended it. Members get 403 (FAM is a provider<->payer
// channel). Unknown ids are 404.

import { Router } from 'express';
import { HttpError } from '../../../lib/errors.js';
import { isSafeId } from '../../../lib/fhir.js';
import identity from '../../../plugins/identity.js';
import store from '../../../plugins/store.js';

const router = Router();

router.get('/:id', async (req, res, next) => {
  try {
    const auth = req.auth;
    if (!identity.hasScope(auth, 'pa.inquire') && !identity.hasScope(auth, 'pa.review')) {
      throw new HttpError(403, 'Questionnaire read requires the pa.inquire or pa.review scope', {
        issueCode: 'forbidden',
      });
    }
    const id = req.params.id;
    if (!isSafeId(id)) {
      throw new HttpError(404, 'Questionnaire not found');
    }
    const record = await store.get('questionnaires', id);
    if (!record) {
      throw new HttpError(404, 'Questionnaire not found');
    }
    res.json(record);
  } catch (error) {
    next(error);
  }
});

export default { path: '/Questionnaire', router };