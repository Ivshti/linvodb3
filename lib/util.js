function isDate(value) {
  return value instanceof Date;
}

function isRegExp(value) {
  return value instanceof RegExp;
}

module.exports.isArray = Array.isArray;
module.exports.isDate = isDate;
module.exports.isRegExp = isRegExp;
