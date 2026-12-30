import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  coerceFormBody,
  parseXmlBody,
  sanitizeUser,
  send,
  sendError,
  serializeXml,
  wantsXml,
} from '../plugins/respond.js';

function fakeResponse() {
  const calls = [];
  return {
    calls,
    status(code) {
      calls.push({ status: code });
      return this;
    },
    type(contentType) {
      calls.push({ type: contentType });
      return this;
    },
    send(body) {
      calls.push({ send: body });
      return this;
    },
    json(body) {
      calls.push({ json: body });
      return this;
    },
    end() {
      calls.push({ end: true });
      return this;
    },
  };
}

const xmlRequest = { accepts: () => 'application/xml' };
const jsonRequest = { accepts: () => 'application/json' };

test('serializeXml renders partial Pet, Order, and User records', () => {
  assert.equal(
    serializeXml(
      {
        name: `A & B <c> "quoted" 'single'`,
        photoUrls: 'one.jpg',
        tags: { name: 'tag' },
      },
      'Pet',
    ),
    '<pet><name>A &amp; B &lt;c&gt; &quot;quoted&quot; &apos;single&apos;</name>' +
      '<photoUrls><photoUrl>one.jpg</photoUrl></photoUrls>' +
      '<tags><tag><name>tag</name></tag></tags></pet>',
  );

  assert.equal(
    serializeXml({ id: 3, category: { name: 'Cats' }, status: 'pending' }, 'Pet'),
    '<pet><id>3</id><category><name>Cats</name></category><status>pending</status></pet>',
  );

  assert.equal(
    serializeXml({ id: 5, category: { id: 5 } }, 'Pet'),
    '<pet><id>5</id><category><id>5</id></category></pet>',
  );

  assert.equal(
    serializeXml({ id: 0, petId: 1, quantity: 2.5, complete: false }, 'Order'),
    '<order><id>0</id><petId>1</petId><quantity>2.5</quantity><complete>false</complete></order>',
  );

  assert.equal(
    serializeXml({ username: 'ada', id: 9, userStatus: 1 }, 'User'),
    '<user><id>9</id><username>ada</username><userStatus>1</userStatus></user>',
  );
});

test('serializeXml renders array and generic values', () => {
  assert.equal(
    serializeXml([{ id: 1 }], 'Pet[]'),
    '<pets><pet><id>1</id></pet></pets>',
  );
  assert.equal(
    serializeXml([{ id: 2 }], 'Order[]'),
    '<orders><order><id>2</id></order></orders>',
  );
  assert.equal(
    serializeXml([{ id: 3 }], 'User[]'),
    '<users><user><id>3</id></user></users>',
  );
  assert.equal(serializeXml('plain & string', 'string'), '<string>plain &amp; string</string>');
  assert.equal(
    serializeXml({ a: 1, list: [1, true] }, 'custom'),
    '<custom><a>1</a><list>1</list><list>true</list></custom>',
  );
  assert.equal(serializeXml(null), '<value>null</value>');
  assert.equal(serializeXml([{ a: 1 }], undefined), '<value><a>1</a></value>');
});

test('serializeXml renders optional API response and error fields', () => {
  assert.equal(serializeXml({}, 'ApiResponse'), '<apiResponse></apiResponse>');
  assert.equal(
    serializeXml({ code: 200, type: 'success' }, 'ApiResponse'),
    '<apiResponse><code>200</code><type>success</type></apiResponse>',
  );
  assert.equal(serializeXml({}, 'Error'), '<error><message></message></error>');
  assert.equal(serializeXml(null, 'Error'), '<error><message></message></error>');
  assert.equal(
    serializeXml(
      {
        message: 'bad',
        errors: [{ path: '/name', message: 'required' }, { path: '/id' }, { message: 'no path' }],
      },
      'Error',
    ),
    '<error><message>bad</message><errors>' +
      '<error><path>/name</path><message>required</message></error>' +
      '<error><path>/id</path></error>' +
      '<error><message>no path</message></error>' +
      '</errors></error>',
  );
});

test('wantsXml, send, and sendError negotiate response content', () => {
  assert.equal(wantsXml(xmlRequest), true);
  assert.equal(wantsXml(jsonRequest), false);

  const xmlRes = fakeResponse();
  send(xmlRequest, xmlRes, 201, { id: 1 }, 'Pet');
  assert.deepEqual(xmlRes.calls, [
    { status: 201 },
    { type: 'application/xml' },
    { send: '<pet><id>1</id></pet>' },
  ]);

  const jsonRes = fakeResponse();
  send(jsonRequest, jsonRes, 200, { id: 1 }, 'Pet');
  assert.deepEqual(jsonRes.calls, [{ status: 200 }, { json: { id: 1 } }]);

  const rootlessRes = fakeResponse();
  send(xmlRequest, rootlessRes, 200, { count: 1 });
  assert.deepEqual(rootlessRes.calls, [{ status: 200 }, { json: { count: 1 } }]);

  const emptyRes = fakeResponse();
  send(jsonRequest, emptyRes, 204, undefined, 'Pet');
  assert.deepEqual(emptyRes.calls, [{ status: 204 }, { end: true }]);

  const xmlDisabledRes = fakeResponse();
  send(xmlRequest, xmlDisabledRes, 200, { id: 1 }, 'Pet', { xml: false });
  assert.deepEqual(xmlDisabledRes.calls, [{ status: 200 }, { json: { id: 1 } }]);

  const errorXmlRes = fakeResponse();
  sendError(xmlRequest, errorXmlRes, 400, { message: 'bad' });
  assert.deepEqual(errorXmlRes.calls, [
    { status: 400 },
    { type: 'application/xml' },
    { send: '<error><message>bad</message></error>' },
  ]);

  const errorJsonRes = fakeResponse();
  sendError(jsonRequest, errorJsonRes, 404, { message: 'missing' });
  assert.deepEqual(errorJsonRes.calls, [
    { status: 404 },
    { type: 'application/json' },
    { send: '{"message":"missing"}' },
  ]);
});

test('sanitizeUser strips secrets, delete markers, and stray fields', () => {
  const user = {
    id: 1,
    username: 'ada',
    password: 'scrypt$16384$8$1$aa$bb',
    firstName: 'Ada',
    deleted: true,
    deletedAt: '2026-01-01T00:00:00.000Z',
    stray: 'x',
  };
  assert.deepEqual(sanitizeUser(user), {
    id: 1,
    username: 'ada',
    firstName: 'Ada',
  });
  // Non-object values pass through untouched.
  assert.equal(sanitizeUser(null), null);
  assert.equal(sanitizeUser('text'), 'text');
  assert.deepEqual(sanitizeUser([1, 2]), [1, 2]);
});

test('parseXmlBody coerces known types and normalizes Pet XML', () => {
  assert.deepEqual(parseXmlBody('<pet></pet>'), {});
  assert.deepEqual(
    parseXmlBody('<pet><photoUrls/><tags/></pet>'),
    { photoUrls: [], tags: [] },
  );
  assert.deepEqual(
    parseXmlBody('<pet><photoUrls>url</photoUrls><tags>tag</tags></pet>'),
    { photoUrls: ['url'], tags: ['tag'] },
  );
  assert.deepEqual(parseXmlBody('<pet><category>not-an-object</category></pet>'), {
    category: 'not-an-object',
  });
  assert.deepEqual(parseXmlBody('<order><quantity>many</quantity><complete>yes</complete></order>'), {
    quantity: 'many',
    complete: 'yes',
  });
  assert.equal(parseXmlBody('<foo>bar</foo>'), 'bar');
  assert.deepEqual(parseXmlBody('<a/><b/>'), { a: '', b: '' });
  assert.deepEqual(parseXmlBody('<!--comment-->'), {});
  assert.equal(parseXmlBody('<?xml version="1.0"?>'), '');
  assert.throws(() => parseXmlBody(''), /Invalid XML body/);
  assert.throws(() => parseXmlBody(123), /Invalid XML body/);
  assert.throws(() => parseXmlBody('<'));
});

test('coerceFormBody handles nested values, booleans, arrays, and numbers', () => {
  const body = coerceFormBody({
    id: '42',
    quantity: '1.5',
    complete: 'false',
    enabled: 'true',
    text: 'plain',
    nested: { petId: '7', complete: 'true' },
    tags: [{ id: '9', name: 'nested' }],
  });

  assert.deepEqual(body, {
    id: 42,
    quantity: 1.5,
    complete: false,
    enabled: 'true',
    text: 'plain',
    nested: { petId: 7, complete: true },
    tags: [{ id: 9, name: 'nested' }],
  });
});
