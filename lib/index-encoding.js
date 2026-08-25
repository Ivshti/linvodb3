var util = require('./util');

function encodePart(value) {
  return Buffer.from(String(value), 'utf8').toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function decodePart(value) {
  var normalized = String(value).replace(/-/g, '+').replace(/_/g, '/');
  while (normalized.length % 4 !== 0) normalized += '=';
  return Buffer.from(normalized, 'base64').toString('utf8');
}

function stableValue(value) {
  var keys;

  if (value === undefined) return { t: 'u' };
  if (value === null) return { t: 'n' };
  if (typeof value === 'string') return { t: 's', v: value };
  if (typeof value === 'number') return { t: 'd', v: value };
  if (typeof value === 'boolean') return { t: 'b', v: value };
  if (util.isDate(value)) return { t: 'D', v: value.getTime() };
  if (typeof value === 'function') return { t: 'f' };
  if (typeof value === 'object' && value && typeof value.test === 'function') {
    return { t: 'r', v: value.toString() };
  }
  if (util.isArray(value)) return { t: 'a', v: value.map(stableValue) };

  keys = Object.keys(value || {}).sort();
  return {
    t: 'o',
    v: keys.map(function (key) {
      return [key, stableValue(value[key])];
    })
  };
}

function unstableValue(value) {
  switch (value && value.t) {
    case 'u': return undefined;
    case 'n': return null;
    case 's':
    case 'd':
    case 'b': return value.v;
    case 'D': return new Date(value.v);
    case 'r':
      return deserializeRegex(value.v);
    case 'a':
      return (value.v || []).map(unstableValue);
    case 'o':
      return (value.v || []).reduce(function (acc, pair) {
        acc[pair[0]] = unstableValue(pair[1]);
        return acc;
      }, {});
    case 'f':
      return undefined;
    default:
      return value;
  }
}

function deserializeRegex(raw) {
  var spl = raw.split('/');
  var flags = spl.pop();
  var regex = spl.slice(1).join('/');
  return new RegExp(regex, flags);
}

function encodeIndexValue(value) {
  return encodePart(JSON.stringify(stableValue(value)));
}

function decodeIndexValue(value) {
  return unstableValue(JSON.parse(decodePart(value)));
}

function encodeDocId(value) {
  return encodePart(JSON.stringify(value));
}

function decodeDocId(value) {
  return JSON.parse(decodePart(value));
}

function serializeStableValueBuffer(value) {
  return Buffer.from(JSON.stringify(stableValue(value)), 'utf8');
}

function deserializeStableValueBuffer(value) {
  var raw = Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
  return unstableValue(JSON.parse(raw));
}

function hashIndexOptions(options) {
  return JSON.stringify({
    fieldName: options.fieldName,
    unique: !!options.unique,
    sparse: !!options.sparse
  });
}

function cloneIndexValue(value) {
  return unstableValue(stableValue(value));
}

module.exports.encodeIndexValue = encodeIndexValue;
module.exports.decodeIndexValue = decodeIndexValue;
module.exports.encodeDocId = encodeDocId;
module.exports.decodeDocId = decodeDocId;
module.exports.hashIndexOptions = hashIndexOptions;
module.exports.cloneIndexValue = cloneIndexValue;
module.exports.serializeStableValueBuffer = serializeStableValueBuffer;
module.exports.deserializeStableValueBuffer = deserializeStableValueBuffer;
