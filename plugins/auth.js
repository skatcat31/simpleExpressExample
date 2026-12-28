import { randomBytes } from 'node:crypto';
import store from './store.js';

export const SESSION_TTL_MS = 60 * 60 * 1000;
export const LOGIN_SCOPES = ['read:pets', 'write:pets'];

export function createAuth(storeInstance, options = {}) {
  const ttlMs = options.ttlMs ?? SESSION_TTL_MS;
  const scopes = options.scopes ?? LOGIN_SCOPES;

  return {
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
      if (!user || user.password !== password) {
        return undefined;
      }
      return user;
    },

    async createSession(username) {
      const token = randomBytes(32).toString('hex');
      const now = Date.now();
      const session = {
        token,
        username,
        scopes: [...scopes],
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
  };
}

const auth = createAuth(store);

export default auth;
