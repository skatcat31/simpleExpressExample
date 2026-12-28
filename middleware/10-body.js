import express from 'express';
import { coerceFormBody, parseXmlBody } from '../plugins/respond.js';

const parsers = [
  express.json({ limit: '1mb' }),
  express.urlencoded({ extended: true, limit: '1mb' }),
  express.raw({ type: 'application/octet-stream', limit: '10mb' }),
  express.text({ type: ['application/xml', 'text/xml'], limit: '1mb' }),
];

function runParser(parser, req, res) {
  return new Promise((resolve, reject) => {
    parser(req, res, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

export default {
  before: true,
  async middleware(req, res, next) {
    try {
      for (const parser of parsers) {
        await runParser(parser, req, res);
      }

      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      if (typeof req.body === 'string' && /^(application|text)\/xml\b/.test(contentType)) {
        try {
          req.body = parseXmlBody(req.body);
        } catch {
          throw badRequest('Invalid XML body');
        }
      } else if (
        req.body !== null &&
        typeof req.body === 'object' &&
        !Buffer.isBuffer(req.body) &&
        contentType.startsWith('application/x-www-form-urlencoded')
      ) {
        req.body = coerceFormBody(req.body);
      }

      next();
    } catch (error) {
      next(error);
    }
  },
};
