import path from 'node:path';
import * as OpenApiValidator from 'express-openapi-validator';

function getApiKey(req) {
  const value = req.get('api_key');
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getBearerToken(req) {
  const header = req.get('authorization');
  if (typeof header !== 'string') {
    return undefined;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

function unauthorized(message) {
  const error = new Error(message);
  error.status = 401;
  return error;
}

function forbidden(message) {
  const error = new Error(message);
  error.status = 403;
  return error;
}

const validatorStack = OpenApiValidator.middleware({
  apiSpec: path.join(import.meta.dirname, '..', 'openapi.json'),
  validateRequests: true,
  validateResponses: true,
  validateSecurity: {
    handlers: {
      api_key: async (req) => {
        const token = getApiKey(req);
        const session = await req.app.locals.plugins.auth.getSession(token);
        if (!session) {
          throw unauthorized('Invalid or missing api_key');
        }
        req.session = session;
        return true;
      },
      petstore_auth: async (req, requiredScopes) => {
        const token = getBearerToken(req);
        const session = await req.app.locals.plugins.auth.getSession(token);
        if (!session) {
          throw unauthorized('Invalid or missing bearer token');
        }
        // Least privilege: the operation's declared scopes must all be held
        // by the session (express-openapi-validator passes them in).
        const required = Array.isArray(requiredScopes) ? requiredScopes : [];
        if (!required.every((scope) => session.scopes?.includes(scope))) {
          throw forbidden('Insufficient scope for this operation');
        }
        req.session = session;
        return true;
      },
    },
  },
  ignorePaths: /^\/(?:docs(?:\/|$)|openapi\.json$|api\/v3\/oauth\/authorize(?:\/|$))/,
});

// simpleexpress expects one middleware function per convention module, while
// express-openapi-validator returns a stack of middleware functions.
function validatorMiddleware(req, res, next) {
  let index = 0;
  function run(error) {
    if (error) {
      next(error);
      return;
    }
    const current = validatorStack[index];
    index += 1;
    if (!current) {
      next();
      return;
    }
    try {
      current(req, res, run);
    } catch (thrown) {
      run(thrown);
    }
  }
  run();
}

export default {
  before: true,
  middleware: validatorMiddleware,
};
