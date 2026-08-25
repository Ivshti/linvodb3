var path = require('path');
var _ = require('es-toolkit/compat');
var { Level } = require('level');
var encoding = require('./index-encoding');

var FORMAT_VERSION = 1;
var BATCH_CHUNK_SIZE = 1000;
var SESSION_KEY = 'meta!session';

function prefixRange(prefix) {
  return { gte: prefix, lt: prefix + '\xFF' };
}

function uniqFields(fields) {
  return (fields || []).filter(function (field, index, array) {
    return !!field && array.indexOf(field) === index;
  });
}

function randomId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function IndexStore(filename) {
  this.filename = path.resolve(filename);
  this.db = new Level(this.filename, { valueEncoding: 'json' });
  this.catalog = {};
  this.status = 'new';
}

IndexStore.prototype.open = async function () {
  if (this.status === 'open') return this;
  if (this._opening) return this._opening;

  var self = this;
  this._opening = (async function () {
    var dbOpened = false;

    self.status = 'opening';

    try {
      await self.db.open();
      dbOpened = true;
      await self._ensureFormat();
      await self._loadCatalog();
      var previousSession = await self._beginSession();
      if (!previousSession && Object.keys(self.catalog).length) {
        await self.markStale(Object.keys(self.catalog));
      }
      await self.recover();
      self.status = 'open';
      return self;
    } catch (err) {
      self.catalog = {};
      self.session = null;
      if (dbOpened) {
        await self.db.close().catch(function () {});
      }
      self.status = 'closed';
      throw err;
    }
  })().finally(function () {
    self._opening = null;
  });

  return this._opening;
};

IndexStore.prototype.close = function (cb) {
  var self = this;
  var promise;

  function ignoreNotOpen(err) {
    if (!err) return;
    if (err.code === 'LEVEL_DATABASE_NOT_OPEN') return;
    if (err.message && err.message.indexOf('Database is not open') !== -1) return;
    throw err;
  }

  if (this.status === 'closed') {
    promise = Promise.resolve();
  } else if (this._closing) {
    promise = this._closing;
  } else {
    this._closing = (async function () {
      if (self.status !== 'open') {
        self.status = 'closed';
        return;
      }

      self.status = 'closing';
      await self._endSession().catch(ignoreNotOpen);
      await self.db.close().catch(ignoreNotOpen);
      self.status = 'closed';
      self.session = null;
    })().finally(function () {
      self._closing = null;
    });
    promise = this._closing;
  }

  if (typeof cb === 'function') {
    promise.then(function () { cb(null); }, cb);
  }

  return promise;
};

IndexStore.prototype._ensureFormat = async function () {
  try {
    var current = await this.db.get('meta!format');
    if (current !== FORMAT_VERSION) {
      throw new Error('Unsupported persistent index format ' + current);
    }
  } catch (err) {
    if (err && err.code !== 'LEVEL_NOT_FOUND') throw err;
    await this.db.put('meta!format', FORMAT_VERSION);
  }
};

IndexStore.prototype._loadCatalog = async function () {
  var catalog = {};

  for await (const [key, value] of this.db.iterator(prefixRange('catalog!'))) {
    if (!value.hasOwnProperty('revision')) value.revision = 0;
    catalog[key.slice('catalog!'.length)] = value;
  }

  this.catalog = catalog;
  return catalog;
};

IndexStore.prototype._readSession = async function () {
  try {
    return await this.db.get(SESSION_KEY);
  } catch (err) {
    if (err && err.code !== 'LEVEL_NOT_FOUND') throw err;
    return null;
  }
};

IndexStore.prototype._beginSession = async function () {
  var previousSession = await this._readSession();

  this.session = {
    sessionId: randomId(),
    cleanShutdown: false,
    openedAt: Date.now()
  };

  await this.db.put(SESSION_KEY, this.session);
  return previousSession;
};

IndexStore.prototype._endSession = async function () {
  if (!this.session) return;

  this.session = _.extend({}, this.session, {
    cleanShutdown: true,
    closedAt: Date.now()
  });

  await this.db.put(SESSION_KEY, this.session);
};

IndexStore.prototype.getCatalog = function (fieldName) {
  return this.catalog[fieldName];
};

IndexStore.prototype.ensureCatalog = async function (options) {
  var existing = this.catalog[options.fieldName];
  var optionsHash = encoding.hashIndexOptions(options);

  if (existing) {
    if (existing.optionsHash !== optionsHash) {
      existing = _.extend({}, existing, {
        unique: !!options.unique,
        sparse: !!options.sparse,
        optionsHash: optionsHash,
        state: 'stale'
      });
      await this._putCatalog(existing);
    }
    return existing;
  }

  existing = {
    fieldName: options.fieldName,
    unique: !!options.unique,
    sparse: !!options.sparse,
    optionsHash: optionsHash,
    activeSnapshot: null,
    docCount: 0,
    multiEntryDocCount: 0,
    hasMultipleEntriesPerDoc: false,
    revision: 0,
    state: 'missing',
    updatedAt: Date.now()
  };

  await this._putCatalog(existing);
  return existing;
};

IndexStore.prototype._putCatalog = async function (catalog) {
  catalog.updatedAt = Date.now();
  this.catalog[catalog.fieldName] = catalog;
  await this.db.put('catalog!' + catalog.fieldName, catalog);
};

IndexStore.prototype.markStale = async function (fields) {
  fields = uniqFields(fields);
  if (!fields.length) return;

  var ops = [];
  var self = this;
  fields.forEach(function (field) {
    var catalog = self.catalog[field];
    if (!catalog) return;
    self.catalog[field] = _.extend({}, catalog, {
      state: 'stale',
      revision: (catalog.revision || 0) + 1,
      updatedAt: Date.now()
    });
    ops.push({
      type: 'put',
      key: 'catalog!' + field,
      value: self.catalog[field]
    });
  });

  if (ops.length) await this.db.batch(ops);
};

IndexStore.prototype.beginJournal = async function (txId, fields) {
  fields = uniqFields(fields);
  if (!fields.length) return false;

  await this.db.put('journal!' + txId, {
    txId: txId,
    fields: fields,
    createdAt: Date.now()
  });

  return true;
};

IndexStore.prototype.deleteJournal = function (txId) {
  return this.db.del('journal!' + txId).catch(function (err) {
    if (err && err.code !== 'LEVEL_NOT_FOUND') throw err;
  });
};

IndexStore.prototype.recover = async function () {
  var affected = [];
  var journals = [];

  for await (const [key, value] of this.db.iterator(prefixRange('journal!'))) {
    journals.push(key);
    affected = affected.concat(value.fields || []);
  }

  if (affected.length) {
    await this.markStale(affected);
  }

  if (journals.length) {
    await this.db.batch(journals.map(function (key) {
      return { type: 'del', key: key };
    }));
  }

  return uniqFields(affected);
};

IndexStore.prototype._entryPrefix = function (fieldName, snapshotId) {
  return 'entry!' + encoding.encodeDocId(fieldName) + '!' + snapshotId + '!';
};

IndexStore.prototype._entryKey = function (fieldName, snapshotId, key, docId) {
  return this._entryPrefix(fieldName, snapshotId)
    + encoding.encodeIndexValue(key)
    + '!'
    + encoding.encodeDocId(docId);
};

IndexStore.prototype.iterateSnapshot = async function (fieldName, snapshotId, onEntry) {
  var prefix = this._entryPrefix(fieldName, snapshotId);
  var prefixLength = prefix.length;

  for await (const [rawKey] of this.db.iterator(prefixRange(prefix))) {
    var parts = rawKey.slice(prefixLength).split('!');
    onEntry(encoding.decodeIndexValue(parts[0]), encoding.decodeDocId(parts[1]));
  }
};

IndexStore.prototype.iterateSnapshotGroups = async function (fieldName, snapshotId, onGroup) {
  var prefix = this._entryPrefix(fieldName, snapshotId);
  var prefixLength = prefix.length;
  var currentEncodedKey = null;
  var currentKey = null;
  var currentDocIds = [];

  async function flushCurrentGroup() {
    if (currentEncodedKey === null || !currentDocIds.length) return;
    await onGroup(currentKey, currentDocIds);
  }

  for await (const [rawKey] of this.db.iterator(prefixRange(prefix))) {
    var suffix = rawKey.slice(prefixLength);
    var delimiterIndex = suffix.lastIndexOf('!');
    var encodedKey = suffix.slice(0, delimiterIndex);
    var docId = encoding.decodeDocId(suffix.slice(delimiterIndex + 1));

    if (currentEncodedKey !== encodedKey) {
      await flushCurrentGroup();
      currentEncodedKey = encodedKey;
      currentKey = encoding.decodeIndexValue(encodedKey);
      currentDocIds = [docId];
    } else {
      currentDocIds.push(docId);
    }
  }

  await flushCurrentGroup();
};

IndexStore.prototype.countMultiEntryDocs = async function (fieldName, catalog) {
  var snapshotId = catalog && catalog.state === 'ready' && catalog.activeSnapshot;
  var seenDocIds;
  var duplicateDocIds;
  var multiEntryDocCount = 0;

  if (!snapshotId) return 0;

  seenDocIds = new Set();
  duplicateDocIds = new Set();

  await this.iterateSnapshotGroups(fieldName, snapshotId, function (_key, docIds) {
    docIds.forEach(function (docId) {
      var encodedDocId = encoding.encodeDocId(docId);

      if (seenDocIds.has(encodedDocId)) {
        if (!duplicateDocIds.has(encodedDocId)) {
          duplicateDocIds.add(encodedDocId);
          multiEntryDocCount += 1;
        }
      } else {
        seenDocIds.add(encodedDocId);
      }
    });
  });

  return multiEntryDocCount;
};

IndexStore.prototype.loadIntoIndex = async function (index, catalog) {
  var seenDocIds;
  var duplicateDocIds;
  var docCount = 0;
  var multiEntryDocCount = 0;
  var knownMultiEntryDocCount;

  index.reset();
  if (!catalog || catalog.state !== 'ready' || !catalog.activeSnapshot) return;
  knownMultiEntryDocCount = typeof catalog.multiEntryDocCount === 'number'
    ? catalog.multiEntryDocCount
    : (catalog.hasMultipleEntriesPerDoc ? null : 0);
  seenDocIds = knownMultiEntryDocCount === null ? new Set() : null;
  duplicateDocIds = knownMultiEntryDocCount === null ? new Set() : null;

  await this.iterateSnapshotGroups(index.fieldName, catalog.activeSnapshot, function (key, docIds) {
    if (knownMultiEntryDocCount === null) {
      docIds.forEach(function (docId) {
        var encodedDocId = encoding.encodeDocId(docId);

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

    index.insertKeyBatch(key, docIds);
    docCount += docIds.length;
  });

  index._docCount = typeof catalog.docCount === 'number' ? catalog.docCount : docCount;
  index._setMultiEntryDocCount(knownMultiEntryDocCount === null ? multiEntryDocCount : knownMultiEntryDocCount);

  index.ready = true;
};

IndexStore.prototype.replaceIndex = async function (index, nextIndex) {
  var oldCatalog = await this.ensureCatalog(index);
  var newSnapshot = randomId();
  var ops = [];
  var self = this;
  var oldSnapshot = oldCatalog.activeSnapshot;
  var catalog = _.extend({}, oldCatalog, {
    fieldName: index.fieldName,
    unique: !!index.unique,
    sparse: !!index.sparse,
    state: 'ready',
    activeSnapshot: newSnapshot,
    docCount: nextIndex.getDocCount(),
    multiEntryDocCount: typeof nextIndex.getMultiEntryDocCount === 'function'
      ? nextIndex.getMultiEntryDocCount()
      : (nextIndex.hasMultipleEntriesPerDoc() ? 1 : 0),
    hasMultipleEntriesPerDoc: nextIndex.hasMultipleEntriesPerDoc(),
    revision: (oldCatalog.revision || 0) + 1,
    optionsHash: encoding.hashIndexOptions(index)
  });

  nextIndex.getEntries().forEach(function (entry) {
    entry.docIds.forEach(function (docId) {
      ops.push({
        type: 'put',
        key: self._entryKey(index.fieldName, newSnapshot, entry.key, docId),
        value: 1
      });
    });
  });

  await this._writeOpsInChunks(ops);
  await this._putCatalog(catalog);

  if (oldSnapshot && oldSnapshot !== newSnapshot) {
    this.deleteSnapshot(index.fieldName, oldSnapshot).catch(_.noop);
  }

  return catalog;
};

IndexStore.prototype.deleteSnapshot = async function (fieldName, snapshotId) {
  var prefix = this._entryPrefix(fieldName, snapshotId);
  var ops = [];

  for await (const [key] of this.db.iterator(prefixRange(prefix))) {
    ops.push({ type: 'del', key: key });
    if (ops.length >= BATCH_CHUNK_SIZE) {
      await this.db.batch(ops.splice(0, ops.length));
    }
  }

  if (ops.length) await this.db.batch(ops);
};

IndexStore.prototype.applyMutations = async function (mutationsByField, catalogUpdatesByField) {
  var ops = [];
  var self = this;

  Object.keys(mutationsByField || {}).forEach(function (field) {
    var catalog = self.catalog[field];
    var snapshotId = catalog && catalog.state === 'ready' && catalog.activeSnapshot;
    var mutations = mutationsByField[field];
    var catalogUpdates = catalogUpdatesByField && catalogUpdatesByField[field] || {};
    var nextDocCount;
    var nextMultiEntryDocCount;

    if (!snapshotId || !mutations) return;
    if (!mutations.removes.length && !mutations.adds.length) return;

    mutations.removes.forEach(function (entry) {
      ops.push({
        type: 'del',
        key: self._entryKey(field, snapshotId, entry.key, entry.docId)
      });
    });

    mutations.adds.forEach(function (entry) {
      ops.push({
        type: 'put',
        key: self._entryKey(field, snapshotId, entry.key, entry.docId),
        value: 1
      });
    });

    if (typeof catalogUpdates.docCount === 'number') {
      nextDocCount = catalogUpdates.docCount;
    } else if (typeof catalog.docCount === 'number') {
      nextDocCount = Math.max(0, catalog.docCount - mutations.removes.length + mutations.adds.length);
    }

    if (typeof catalogUpdates.multiEntryDocCount === 'number') {
      nextMultiEntryDocCount = catalogUpdates.multiEntryDocCount;
    } else if (typeof catalog.multiEntryDocCount === 'number') {
      nextMultiEntryDocCount = catalog.multiEntryDocCount;
    }

    self.catalog[field] = _.extend({}, catalog, {
      docCount: nextDocCount,
      multiEntryDocCount: nextMultiEntryDocCount,
      hasMultipleEntriesPerDoc: typeof catalogUpdates.hasMultipleEntriesPerDoc === 'boolean'
        ? catalogUpdates.hasMultipleEntriesPerDoc
        : (typeof nextMultiEntryDocCount === 'number' ? nextMultiEntryDocCount > 0 : catalog.hasMultipleEntriesPerDoc),
      revision: (catalog.revision || 0) + 1,
      updatedAt: Date.now()
    });
    ops.push({
      type: 'put',
      key: 'catalog!' + field,
      value: self.catalog[field]
    });
  });

  await this._writeOpsInChunks(ops);
};

IndexStore.prototype.removeIndex = async function (fieldName) {
  var catalog = this.catalog[fieldName];
  delete this.catalog[fieldName];

  if (catalog && catalog.activeSnapshot) {
    await this.deleteSnapshot(fieldName, catalog.activeSnapshot);
  }

  await this.db.del('catalog!' + fieldName).catch(function (err) {
    if (err && err.code !== 'LEVEL_NOT_FOUND') throw err;
  });
};

IndexStore.prototype._writeOpsInChunks = async function (ops) {
  while (ops.length) {
    await this.db.batch(ops.splice(0, BATCH_CHUNK_SIZE));
  }
};

module.exports = IndexStore;
