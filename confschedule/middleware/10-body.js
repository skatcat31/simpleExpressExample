// Body parsing: JSON (the publish endpoint and any API-style callers) and
// urlencoded (the HTML submission form). Flat form fields only — extended
// query parsing is not needed.

import express from 'express';

const parsers = [
  express.json({ limit: '1mb' }),
  express.urlencoded({ extended: false, limit: '1mb' }),
];

export default {
  before: true,
  async middleware(req, res, next) {
    try {
      for (const parser of parsers) {
        await new Promise((resolve, reject) => {
          parser(req, res, (error) => (error ? reject(error) : resolve()));
        });
      }
      next();
    } catch (error) {
      next(error);
    }
  },
};