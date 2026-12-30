import { XMLParser } from 'fast-xml-parser';

const XML_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

const NUMERIC_KEYS = new Set(['id', 'petId', 'quantity', 'userStatus']);
const BOOLEAN_KEYS = new Set(['complete']);

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, (char) => XML_ESCAPES[char]);
}

function element(name, content) {
  return `<${name}>${content}</${name}>`;
}

function scalar(value) {
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  return escapeXml(value);
}

function renderCategory(category) {
  let content = '';
  if (category?.id !== undefined && category?.id !== null) {
    content += element('id', scalar(category.id));
  }
  if (category?.name !== undefined && category?.name !== null) {
    content += element('name', scalar(category.name));
  }
  return element('category', content);
}

function renderTag(tag) {
  let content = '';
  if (tag?.id !== undefined && tag?.id !== null) {
    content += element('id', scalar(tag.id));
  }
  if (tag?.name !== undefined && tag?.name !== null) {
    content += element('name', scalar(tag.name));
  }
  return element('tag', content);
}

function renderPet(pet, root = 'pet') {
  let content = '';
  if (pet?.id !== undefined && pet?.id !== null) content += element('id', scalar(pet.id));
  if (pet?.name !== undefined && pet?.name !== null) content += element('name', scalar(pet.name));
  if (pet?.category !== undefined && pet?.category !== null) content += renderCategory(pet.category);
  if (pet?.photoUrls !== undefined && pet?.photoUrls !== null) {
    const urls = Array.isArray(pet.photoUrls) ? pet.photoUrls : [pet.photoUrls];
    content += element(
      'photoUrls',
      urls.map((url) => element('photoUrl', scalar(url))).join(''),
    );
  }
  if (pet?.tags !== undefined && pet?.tags !== null) {
    const tags = Array.isArray(pet.tags) ? pet.tags : [pet.tags];
    content += element(
      'tags',
      tags.map((tag) => renderTag(tag)).join(''),
    );
  }
  if (pet?.status !== undefined && pet?.status !== null) content += element('status', scalar(pet.status));
  return element(root, content);
}

function renderOrder(order) {
  let content = '';
  if (order?.id !== undefined && order?.id !== null) content += element('id', scalar(order.id));
  if (order?.petId !== undefined && order?.petId !== null) content += element('petId', scalar(order.petId));
  if (order?.quantity !== undefined && order?.quantity !== null) {
    content += element('quantity', scalar(order.quantity));
  }
  if (order?.shipDate !== undefined && order?.shipDate !== null) {
    content += element('shipDate', scalar(order.shipDate));
  }
  if (order?.status !== undefined && order?.status !== null) content += element('status', scalar(order.status));
  if (order?.complete !== undefined && order?.complete !== null) {
    content += element('complete', scalar(order.complete));
  }
  return element('order', content);
}

// Fields that are safe to expose in User responses. Everything else
// (password hash, soft-delete markers, and any stray field) is stripped.
const USER_RESPONSE_FIELDS = ['id', 'username', 'firstName', 'lastName', 'email', 'phone', 'userStatus'];

export function sanitizeUser(user) {
  if (user === null || typeof user !== 'object' || Array.isArray(user)) {
    return user;
  }
  const safe = {};
  for (const field of USER_RESPONSE_FIELDS) {
    if (user[field] !== undefined) {
      safe[field] = user[field];
    }
  }
  return safe;
}

function renderUser(user) {
  let content = '';
  if (user?.id !== undefined && user?.id !== null) content += element('id', scalar(user.id));
  if (user?.username !== undefined && user?.username !== null) {
    content += element('username', scalar(user.username));
  }
  if (user?.firstName !== undefined && user?.firstName !== null) {
    content += element('firstName', scalar(user.firstName));
  }
  if (user?.lastName !== undefined && user?.lastName !== null) {
    content += element('lastName', scalar(user.lastName));
  }
  if (user?.email !== undefined && user?.email !== null) content += element('email', scalar(user.email));
  if (user?.phone !== undefined && user?.phone !== null) content += element('phone', scalar(user.phone));
  if (user?.userStatus !== undefined && user?.userStatus !== null) {
    content += element('userStatus', scalar(user.userStatus));
  }
  return element('user', content);
}

function renderApiResponse(response) {
  let content = '';
  if (response?.code !== undefined && response?.code !== null) content += element('code', scalar(response.code));
  if (response?.type !== undefined && response?.type !== null) content += element('type', scalar(response.type));
  if (response?.message !== undefined && response?.message !== null) {
    content += element('message', scalar(response.message));
  }
  return element('apiResponse', content);
}

function renderError(payload) {
  let content = element('message', escapeXml(payload?.message ?? ''));
  if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
    const errors = payload.errors
      .map((error) => {
        let detail = '';
        if (error?.path !== undefined) detail += element('path', escapeXml(error.path));
        if (error?.message !== undefined) detail += element('message', escapeXml(error.message));
        return element('error', detail);
      })
      .join('');
    content += element('errors', errors);
  }
  return element('error', content);
}

function renderGeneric(value, name) {
  if (Array.isArray(value)) {
    return value.map((item) => renderGeneric(item, name)).join('');
  }
  if (value !== null && typeof value === 'object') {
    return element(
      name,
      Object.entries(value)
        .map(([key, item]) => renderGeneric(item, key))
        .join(''),
    );
  }
  return element(name, scalar(value));
}

export function serializeXml(body, root) {
  switch (root) {
    case 'Pet':
      return renderPet(body);
    case 'Pet[]':
      return element('pets', body.map((pet) => renderPet(pet)).join(''));
    case 'Order':
      return renderOrder(body);
    case 'Order[]':
      return element('orders', body.map((order) => renderOrder(order)).join(''));
    case 'User':
      return renderUser(body);
    case 'User[]':
      return element('users', body.map((user) => renderUser(user)).join(''));
    case 'ApiResponse':
      return renderApiResponse(body);
    case 'string':
      return element('string', escapeXml(body));
    case 'Error':
      return renderError(body);
    default:
      return renderGeneric(body, root ?? 'value');
  }
}

export function wantsXml(req) {
  return req.accepts(['application/json', 'application/xml']) === 'application/xml';
}

export function send(req, res, status, body, root, options = {}) {
  const allowXml = options.xml !== false;
  if (allowXml && root && wantsXml(req)) {
    res.status(status).type('application/xml').send(serializeXml(body, root));
    return;
  }
  if (body === undefined) {
    res.status(status).end();
    return;
  }
  res.status(status).json(body);
}

export function sendError(req, res, status, payload) {
  if (wantsXml(req)) {
    res.status(status).type('application/xml').send(serializeXml(payload, 'Error'));
    return;
  }
  // Use send directly so error payloads are not subject to success-response validation.
  res
    .status(status)
    .type('application/json')
    .send(JSON.stringify(payload));
}

// parseTagValue/parseAttributeValue are off on purpose: XML arrives as
// strings and type restoration is explicit (NUMERIC_KEYS/BOOLEAN_KEYS and
// normalizePetXml below), so coercion follows the OpenAPI schemas instead
// of parser heuristics.
const xmlParser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name) => name === 'photoUrl' || name === 'tag',
});

function numericValue(value) {
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    return Number(value);
  }
  return value;
}

function coerceValue(value, key) {
  if (Array.isArray(value)) {
    return value.map((item) => coerceValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const result = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      result[childKey] = coerceValue(childValue, childKey);
    }
    return result;
  }
  if (NUMERIC_KEYS.has(key)) {
    return numericValue(value);
  }
  if (BOOLEAN_KEYS.has(key)) {
    if (value === 'true') return true;
    if (value === 'false') return false;
  }
  return value;
}

// Unwraps the spec's xml.wrapped containers (photoUrls.photoUrl, tags.tag)
// into arrays; empty elements ('' / null) become [] so required-field
// validation sees an array, never a string.
function normalizePetXml(raw) {
  const pet = { ...raw };

  if (pet.category && typeof pet.category === 'object') {
    pet.category = { ...pet.category };
  }

  if (pet.photoUrls !== undefined) {
    if (pet.photoUrls && typeof pet.photoUrls === 'object' && 'photoUrl' in pet.photoUrls) {
      pet.photoUrls = pet.photoUrls.photoUrl;
    } else if (pet.photoUrls === '' || pet.photoUrls === null) {
      pet.photoUrls = [];
    }
    if (!Array.isArray(pet.photoUrls)) {
      pet.photoUrls = pet.photoUrls === undefined ? [] : [pet.photoUrls];
    }
  }

  if (pet.tags !== undefined) {
    if (pet.tags && typeof pet.tags === 'object' && 'tag' in pet.tags) {
      pet.tags = pet.tags.tag;
    } else if (pet.tags === '' || pet.tags === null) {
      pet.tags = [];
    }
    if (!Array.isArray(pet.tags)) {
      pet.tags = pet.tags === undefined ? [] : [pet.tags];
    }
  }

  return coerceValue(pet);
}

export function parseXmlBody(xml) {
  if (typeof xml !== 'string' || xml.trim() === '') {
    throw new Error('Invalid XML body');
  }
  const parsed = xmlParser.parse(xml);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid XML body');
  }
  const roots = Object.keys(parsed);
  if (roots.length !== 1) {
    return coerceValue(parsed);
  }
  const [root] = roots;
  const value = parsed[root];
  const objectValue = value && typeof value === 'object' ? value : {};
  if (root === 'pet') {
    return normalizePetXml(objectValue);
  }
  if (root === 'order' || root === 'user') {
    return coerceValue(objectValue);
  }
  return coerceValue(value);
}

export function coerceFormBody(body) {
  return coerceValue(body);
}

export default {
  send,
  sendError,
  serializeXml,
  parseXmlBody,
  coerceFormBody,
  sanitizeUser,
  wantsXml,
};
