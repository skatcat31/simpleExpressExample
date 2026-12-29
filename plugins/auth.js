import { randomBytes } from 'node:crypto';
import store from './store.js';
import { hashPassword, looksHashed, verifyPassword } from './passwords.js';

export const SESSION_TTL_MS = 60 * 60 * 1000;
export const LOGIN_SCOPES = ['read:pets', 'write:pets'];

export function createAuth(storeInstance, options = {}) {
  const ttlMs = options.ttlMs ?? SESSION_TTL_MS;
  const scopes = options.scopes ?? LOGIN_SCOPES;

  return {
    scopes: [...scopes],

    async verify(username, password) {
      if (typeof username !== 'string' || typeof password !== 'string') {
        return undefined;
      }
      let user;
      try {
        user = await storeInstance.get('users', username);
      } catch (error) {
        if (error instanceof TypeError) {
          return undefined;
        }
        throw error;
      }
      // Fail closed: soft-deleted accounts and accounts without a hashed
      // password can never authenticate.
      if (!user || user.deleted || !looksHashed(user.password)) {
        return undefined;
      }
      if (!(await verifyPassword(user.password, password))) {
        return undefined;
      }
      return user;
    },

    // Returns null when no scopes were requested (grant everything known),
    // an array of valid scope names, or undefined when the request is invalid.
    parseScopes(value) {
      if (value === undefined || value === null) {
        return null;
      }
      if (typeof value !== 'string') {
        return undefined;
      }
      const trimmed = value.trim();
      if (trimmed.length === 0) {
        return null;
      }
      const requested = trimmed.split(/\s+/);
      if (!requested.every((scope) => scopes.includes(scope))) {
        return undefined;
      }
      return requested;
    },

    async createSession(username, requestedScopes = null) {
      let granted = [...scopes];
      if (Array.isArray(requestedScopes) && requestedScopes.length > 0) {
        if (!requestedScopes.every((scope) => scopes.includes(scope))) {
          return undefined;
        }
        granted = scopes.filter((scope) => requestedScopes.includes(scope));
      }
      const token = randomBytes(32).toString('hex');
      const now = Date.now();
      const session = {
        token,
        username,
        scopes: granted,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlMs).toISOString(),
      };
      await storeInstance.put('sessions', token, session);
      return session;
    },

    async getSession(token) {
      if (typeof token !== 'string' || token.length === 0) {
        return undefined;
      }
      let session;
      try {
        session = await storeInstance.get('sessions', token);
      } catch (error) {
        if (error instanceof TypeError) {
          return undefined;
        }
        throw error;
      }
      if (!session) {
        return undefined;
      }
      if (Date.parse(session.expiresAt) <= Date.now()) {
        await storeInstance.delete('sessions', token);
        return undefined;
      }
      return session;
    },

    async revoke(token) {
      if (typeof token !== 'string' || token.length === 0) {
        return false;
      }
      try {
        return await storeInstance.delete('sessions', token);
      } catch (error) {
        if (error instanceof TypeError) {
          return false;
        }
        throw error;
      }
    },

    // Revokes every live session belonging to a username (used when an
    // account is soft-deleted so its tokens stop working immediately).
    async revokeUser(username) {
      if (typeof username !== 'string' || username.length === 0) {
        return 0;
      }
      let revoked = 0;
      for (const key of await storeInstance.listKeys('sessions')) {
        let session;
        try {
          session = await storeInstance.get('sessions', key);
        } catch (error) {
          if (error instanceof TypeError) {
            continue;
          }
          throw error;
        }
        if (session && session.username === username) {
          if (await storeInstance.delete('sessions', key)) {
            revoked += 1;
          }
        }
      }
      return revoked;
    },

    // Upgrades legacy plaintext passwords to scrypt hashes in place so
    // plaintext secrets never persist on disk.
    async migrateLegacyPasswords() {
      let migrated = 0;
      for (const key of await storeInstance.listKeys('users')) {
        const user = await storeInstance.get('users', key);
        if (
          !user ||
          typeof user.password !== 'string' ||
          user.password.length === 0 ||
          looksHashed(user.password)
        ) {
          continue;
        }
        user.password = await hashPassword(user.password);
        await storeInstance.put('users', key, user);
        migrated += 1;
      }
      return migrated;
    },
  };
}

const auth = createAuth(store);
await auth.migrateLegacyPasswords();

export default auth;