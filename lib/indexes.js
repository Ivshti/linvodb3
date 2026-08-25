var BinarySearchTree = require('binary-search-tree').AVLTree
  , document = require('./document')
  , indexEncoding = require('./index-encoding')
  , _ = require('es-toolkit/compat')
  , util = require('./util')
  ;

/**
 * Two indexed pointers are equal iif they point to the same place
 */
function checkValueEquality (a, b) {
  return a === b;
}

/**
 * Type-aware projection
 */
function projectForUnique (elt) {
  if (elt === null) { return '$null'; }
  if (typeof elt === 'string') { return '$string' + elt; }
  if (typeof elt === 'boolean') { return '$boolean' + elt; }
  if (typeof elt === 'number') { return '$number' + elt; }
  if (util.isArray(elt)) { return '$date' + elt.getTime(); }
  
  return elt;   // Arrays and ob
}

/**
 * Get dot values for either a bunch of fields or just one.
 */
function getDotValues (doc, fields) {
  var field, key, i, len;

  if (util.isArray(fields)) {
    key = {};
    for (i = 0, len = fields.length; i < len; i++) {
      field = fields[i];
      key[field] = document.getDotValue(doc, field);
    }
    return key;
  } else {
    return document.getDotValue(doc, fields);
  }
}


/**
 * Create a new index
 * All methods on an index guarantee that either the whole operation was successful and the index changed
 * or the operation was unsuccessful and an error is thrown while the index is unchanged
 * @param {String} options.fieldName On which field should the index apply (can use dot notation to index on sub fields)
 * @param {Boolean} options.unique Optional, enforce a unique constraint (default: false)
 * @param {Boolean} options.sparse Optional, allow a sparse index (we can have documents for which fieldName is undefined) (default: false)
 */
function Index (options) {
  this.fieldName = options.fieldName;
  this.unique = options.unique || false;
  this.sparse = options.sparse || false;

  var compareFunc = util.isArray(this.fieldName) ? document.compoundCompareThings(this.fieldName) : document.compareThings;
  this.treeOptions = { unique: this.unique, compareKeys: compareFunc, checkValueEquality: checkValueEquality };
  
  this.reset();   // No data in the beginning
}

Index.prototype.configure = function (options) {
  var self = this;

  this.unique = !!options.unique;
  this.sparse = !!options.sparse;
  this.treeOptions.unique = this.unique;

  if (this.tree) {
    this.tree.unique = this.unique;

    if (typeof this.tree.executeOnEveryNode === 'function') {
      this.tree.executeOnEveryNode(function (node) {
        node.unique = self.unique;
      });
    }
  }
};

Index.prototype._setMultiEntryDocCount = function (count) {
  this._multiEntryDocCount = Math.max(0, count || 0);
  this._hasMultipleEntriesPerDoc = this._multiEntryDocCount > 0;
};

Index.prototype._adjustMultiEntryDocCount = function (delta) {
  this._setMultiEntryDocCount((this._multiEntryDocCount || 0) + (delta || 0));
};


/**
 * Reset an index
 */
Index.prototype.reset = function () {
  this.tree = new BinarySearchTree(this.treeOptions);
  this._docCount = 0;
  this._setMultiEntryDocCount(0);
  this.ready = false;
  this.loading = false;
};


Index.prototype.getIndexKeys = function (doc) {
  var key;

  key = getDotValues(doc, this.fieldName);

  if ((key === undefined || _.isEmpty(key)) && this.sparse) { return []; }
  if (!util.isArray(key)) { return [key]; }

  return _.uniq(key, projectForUnique);
};


Index.prototype.insertKey = function (key, docId) {
  this.tree.insert(key, docId);
  this._docCount += 1;
};


Index.prototype.insertKeyBatch = function (key, docIds) {
  var matches;
  var i;

  if (!util.isArray(docIds) || !docIds.length) return;

  if (this.unique || docIds.length === 1) {
    for (i = 0; i < docIds.length; i += 1) {
      this.insertKey(key, docIds[i]);
    }
    return;
  }

  this.tree.insert(key, docIds[0]);
  this._docCount += 1;
  matches = this.tree.search(key);

  for (i = 1; i < docIds.length; i += 1) {
    matches.push(docIds[i]);
  }

  this._docCount += docIds.length - 1;
};


Index.prototype.removeKey = function (key, docId) {
  var matches = this.tree.search(key);
  var removedCount;

  if (!matches || !matches.length) {
    this.tree.delete(key, docId);
    return 0;
  }

  if (docId === undefined) {
    removedCount = matches.length;
  } else {
    removedCount = matches.indexOf(docId) === -1 ? 0 : 1;
  }

  this.tree.delete(key, docId);
  if (removedCount) this._docCount = Math.max(0, this._docCount - removedCount);
  return removedCount;
};


Index.prototype.getDocCount = function () {
  return this._docCount || 0;
};

Index.prototype.hasMultipleEntriesPerDoc = function () {
  return this.getMultiEntryDocCount() > 0;
};

Index.prototype.getMultiEntryDocCount = function () {
  return this._multiEntryDocCount || 0;
};


/**
 * Insert a new document in the index
 * If an array is passed, we insert all its elements (if one insertion fails the index is not modified)
 * O(log(n))
 */
Index.prototype.insert = function (doc) {
  var keys;
  var i;
  var failingI;
  var error;

  if (util.isArray(doc)) { this.insertMultipleDocs(doc); return; }
  keys = this.getIndexKeys(doc);

  if (!keys.length) { return; }
  if (keys.length === 1) {
    this.insertKey(keys[0], doc._id);
    return;
  }

  for (i = 0; i < keys.length; i += 1) {
    try {
      this.insertKey(keys[i], doc._id);
    } catch (e) {
      error = e;
      failingI = i;
      break;
    }
  }
  
  if (error) {
    for (i = 0; i < failingI; i += 1) {
      this.removeKey(keys[i], doc._id);
    }
    
    throw error;
  }

  this._adjustMultiEntryDocCount(1);
};


/**
 * Insert an array of documents in the index
 * If a constraint is violated, the changes should be rolled back and an error thrown
 *
 * @API private
 */
Index.prototype.insertMultipleDocs = function (docs) {
  var i, error, failingI;

  for (i = 0; i < docs.length; i += 1) {
    try {
      this.insert(docs[i]);
    } catch (e) {
      error = e;
      failingI = i;
      break;
    }
  }

  if (error) {
    for (i = 0; i < failingI; i += 1) {
      this.remove(docs[i]);
    }

    throw error;
  }
};


/**
 * Remove a document from the index
 * If an array is passed, we remove all its elements
 * The remove operation is safe with regards to the 'unique' constraint
 * O(log(n))
 */
Index.prototype.remove = function (doc) {
  var self = this;
  var keys;
  var removedCount = 0;

  if (util.isArray(doc)) { doc.forEach(function (d) { self.remove(d); }); return; }

  keys = this.getIndexKeys(doc);

  if (!keys.length) { return; }

  if (keys.length === 1) {
    this.removeKey(keys[0], doc._id);
    return;
  }

  keys.forEach(function (_key) {
    removedCount += self.removeKey(_key, doc._id);
  });

  if (removedCount) this._adjustMultiEntryDocCount(-1);
};


/**
 * Update a document in the index
 * If a constraint is violated, changes are rolled back and an error thrown
 * Naive implementation, still in O(log(n))
 */
Index.prototype.update = function (oldDoc, newDoc) {
  if (util.isArray(oldDoc)) { this.updateMultipleDocs(oldDoc); return; }

  this.remove(oldDoc);

  try {
    this.insert(newDoc);
  } catch (e) {
    this.insert(oldDoc);
    throw e;
  }
};


/**
 * Update multiple documents in the index
 * If a constraint is violated, the changes need to be rolled back
 * and an error thrown
 * @param {Array of oldDoc, newDoc pairs} pairs
 *
 * @API private
 */
Index.prototype.updateMultipleDocs = function (pairs) {
  var i, failingI, error;

  for (i = 0; i < pairs.length; i += 1) {
    if (pairs[i].oldDoc) this.remove(pairs[i].oldDoc);
  }

  for (i = 0; i < pairs.length; i += 1) {
    try {
      if (pairs[i].newDoc) this.insert(pairs[i].newDoc);
    } catch (e) {
      error = e;
      failingI = i;
      break;
    }
  }

  // If an error was raised, roll back changes in the inverse order
  if (error) {
    for (i = 0; i < failingI; i += 1) {
      // no newDoc scenario might happen with .save on a unique constraint
      if (pairs[i].newDoc) this.remove(pairs[i].newDoc);
    }

    for (i = 0; i < pairs.length; i += 1) {
      if (pairs[i].oldDoc) this.insert(pairs[i].oldDoc);
    }

    throw error;
  }
};


/**
 * Revert an update
 */
Index.prototype.revertUpdate = function (oldDoc, newDoc) {
  var revert = [];

  if (!util.isArray(oldDoc)) {
    this.update(newDoc, oldDoc);
  } else {
    oldDoc.forEach(function (pair) {
      revert.push({ oldDoc: pair.newDoc, newDoc: pair.oldDoc });
    });
    this.update(revert);
  }
};


// Append all elements in toAppend to array
function append (array, toAppend) {
  var i;

  for (i = 0; i < toAppend.length; i += 1) {
    array.push(toAppend[i]);
  }
}


/**
 * Get all documents in index whose key match value (if it is a Thing) or one of the elements of value (if it is an array of Things)
 * @param {Thing} value Value to match the key against
 * @return {Array of documents}
 */
Index.prototype.getMatching = function (value) {
  var res, self = this;

  if (!util.isArray(value)) {
    return this.tree.search(value);
  } else {
    res = [];
    value.forEach(function (v) { append(res, self.getMatching(v)); });
    return res;
  }
};


/**
 * Get all documents in index whose key is between bounds are they are defined by query
 * Documents are sorted by key
 * @param {Query} query
 * @return {Array of documents}
 */
Index.prototype.getBetweenBounds = function (query) {
  return this.tree.betweenBounds(query);
};


/**
 * Get all elements in the index
 * @return {Array of documents}
 */
Index.prototype.getAll = function (matcher) {
  var res = [];

  this.tree.executeOnEveryNode(function (node) {
    if (typeof(matcher)=="function" && !matcher(node)) return;

    var i;

    for (i = 0; i < node.data.length; i += 1) {
      res.push(node.data[i]);
    }
  });

  return res;
};


Index.prototype.getEntries = function () {
  var entries = [];

  this.tree.executeOnEveryNode(function (node) {
    if (!node || !node.data || !node.data.length) return;
    entries.push({
      key: node.key,
      docIds: node.data.slice()
    });
  });

  return entries;
};

Index.prototype.exportImageEntries = function () {
  return this.getEntries().map(function (entry) {
    return {
      key: indexEncoding.cloneIndexValue(entry.key),
      docIds: entry.docIds.slice()
    };
  });
};

Index.prototype.loadFromImageAccessor = function (accessor, options) {
  var self = this;
  var InternalAVL = BinarySearchTree._AVLTree;
  var compareKeys = this.treeOptions.compareKeys;
  var checkValueEquality = this.treeOptions.checkValueEquality;
  var docCount = 0;
  var metadataDocCount;
  var metadataMultiEntryDocCount;
  var seenDocIds;
  var duplicateDocIds;
  var multiEntryDocCount = 0;
  var entryCount = accessor && typeof accessor.length === 'number' ? accessor.length : 0;

  options = options || {};
  metadataDocCount = typeof options.docCount === 'number' ? options.docCount : null;
  metadataMultiEntryDocCount = typeof options.multiEntryDocCount === 'number'
    ? options.multiEntryDocCount
    : null;
  seenDocIds = metadataMultiEntryDocCount === null ? new Set() : null;
  duplicateDocIds = metadataMultiEntryDocCount === null ? new Set() : null;

  function buildTree(start, end, parent) {
    var mid;
    var entry;
    var node;
    var leftHeight = 0;
    var rightHeight = 0;

    if (start > end) return null;

    mid = Math.floor((start + end) / 2);
    entry = accessor.getEntry(mid);
    node = new InternalAVL({
      parent: parent,
      unique: self.unique,
      compareKeys: compareKeys,
      checkValueEquality: checkValueEquality
    });
    node.key = entry.key;
    node.data = entry.docIds.slice();

    if (metadataMultiEntryDocCount === null) {
      node.data.forEach(function (docId) {
        var encodedDocId = indexEncoding.encodeDocId(docId);

        if (seenDocIds.has(encodedDocId)) {
          if (!duplicateDocIds.has(encodedDocId)) {
            duplicateDocIds.add(encodedDocId);
            multiEntryDocCount += 1;
          }
        } else {
          seenDocIds.add(encodedDocId);
        }
      });
    }

    if (metadataDocCount === null) {
      docCount += node.data.length;
    }

    node.left = buildTree(start, mid - 1, node);
    node.right = buildTree(mid + 1, end, node);
    leftHeight = node.left ? node.left.height : 0;
    rightHeight = node.right ? node.right.height : 0;
    node.height = Math.max(leftHeight, rightHeight) + 1;
    return node;
  }

  this.tree = new BinarySearchTree(this.treeOptions);
  this._docCount = 0;
  this._setMultiEntryDocCount(0);

  if (entryCount) {
    this.tree.tree = buildTree(0, entryCount - 1, null);
  }

  this._docCount = metadataDocCount === null ? docCount : metadataDocCount;
  this._setMultiEntryDocCount(metadataMultiEntryDocCount === null ? multiEntryDocCount : metadataMultiEntryDocCount);
  this.ready = true;
  this.loading = false;
};

Index.prototype.loadFromImageEntries = function (entries, options) {
  var filteredEntries = (entries || []).filter(function (entry) {
    return entry && Array.isArray(entry.docIds) && entry.docIds.length > 0;
  });

  return this.loadFromImageAccessor({
    length: filteredEntries.length,
    getEntry: function (idx) {
      var entry = filteredEntries[idx];

      return {
        key: entry.key,
        docIds: entry.docIds.slice()
      };
    }
  }, options);
};



// Interface
module.exports = Index;
