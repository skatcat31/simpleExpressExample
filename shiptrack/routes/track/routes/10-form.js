// GET /t — the tracking form. A submitted form (GET /t?trackingNumber=...)
// redirects to the result route so the page works without JavaScript; after
// an unknown tracking number the result route redirects back here with
// ?error=not_found, which renders an error message on the form.

import { Router } from 'express';

const router = Router();

const ERROR_MESSAGES = {
  not_found: 'We could not find a parcel for that tracking number.',
};

router.get('/', (req, res) => {
  const rawNumber = Array.isArray(req.query.trackingNumber) ? req.query.trackingNumber[0] : req.query.trackingNumber;
  if (typeof rawNumber === 'string' && rawNumber.trim() !== '') {
    // Hand off to the result route, which owns the not-found redirect.
    res.redirect(302, `/t/${encodeURIComponent(rawNumber.trim())}`);
    return;
  }
  const rawError = Array.isArray(req.query.error) ? req.query.error[0] : req.query.error;
  const errorMessage =
    typeof rawError === 'string' && ERROR_MESSAGES[rawError] ? ERROR_MESSAGES[rawError] : null;
  res.render('track-form', { error: errorMessage });
});

export default { path: '/', router };