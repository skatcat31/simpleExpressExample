// Mock identity-provider domain root — mounts at /idp.
//
// Self-mounting per the simpleexpress domain-architecture skill: the
// recursive createApp loads this folder's routes/ conventions onto a fresh
// Router. The IdP signing keypair helper is colocated as signing.js (not a
// plugins/ folder — router mode ignores those); the token and well-known
// routes import it directly.

import { Router } from 'express';
import { createApp } from 'simpleexpress';

const router = Router();
await createApp(router, import.meta.dirname);

export default { path: '/idp', router };