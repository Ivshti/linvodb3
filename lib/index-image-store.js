var fs = require('fs');
var path = require('path');
var encoding = require('./index-encoding');

var IMAGE_MAGIC = Buffer.from('LDBIDXIMG1', 'utf8');
var HEADER_LENGTH_BYTES = 4;
var IMAGE_RECORD_HEADER_BYTES = 12;
var IMAGE_FORMAT_VERSION = 3;
var IMAGE_WRITE_BATCH_BYTES = 4 * 1024 * 1024;
var IMAGE_KEY_CODEC = 'stable-json-v1';
var IMAGE_DOC_ID_CODEC = 'stable-json-list-v1';
var MAX_UINT32 = 0xFFFFFFFF;

function randomSuffix() {
  return process.pid + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function assertUInt32(value, label) {
  if (value < 0 || value > MAX_UINT32) {
    throw new Error('Persistent index image ' + label + ' exceeds 4GB');
  }
}

function IndexImageStore(rootDir) {
  this.rootDir = path.resolve(rootDir);
}

IndexImageStore.prototype._fieldDir = function (fieldName) {
  return path.join(this.rootDir, encoding.encodeDocId(fieldName));
};

IndexImageStore.prototype._imageFilename = function (fieldName, activeSnapshot, revision) {
  return path.join(this._fieldDir(fieldName), activeSnapshot + '.' + revision + '.img');
};

IndexImageStore.prototype._buildHeader = function (index, catalog, entryCount) {
  return {
    imageFormatVersion: IMAGE_FORMAT_VERSION,
    fieldName: index.fieldName,
    unique: !!index.unique,
    sparse: !!index.sparse,
    optionsHash: encoding.hashIndexOptions(index),
    activeSnapshot: catalog.activeSnapshot,
    revision: catalog.revision || 0,
    docCount: typeof index.getDocCount === 'function'
      ? index.getDocCount()
      : (typeof catalog.docCount === 'number' ? catalog.docCount : null),
    multiEntryDocCount: typeof index.getMultiEntryDocCount === 'function'
      ? index.getMultiEntryDocCount()
      : (typeof catalog.multiEntryDocCount === 'number' ? catalog.multiEntryDocCount : null),
    hasMultipleEntriesPerDoc: typeof index.hasMultipleEntriesPerDoc === 'function'
      ? index.hasMultipleEntriesPerDoc()
      : !!catalog.hasMultipleEntriesPerDoc,
    keyCodec: IMAGE_KEY_CODEC,
    docIdCodec: IMAGE_DOC_ID_CODEC,
    createdAt: Date.now(),
    entryCount: typeof entryCount === 'number' ? entryCount : null
  };
};

IndexImageStore.prototype._readHeader = function (buffer) {
  var headerLength;
  var header;
  var payloadOffset;

  if (!Buffer.isBuffer(buffer) || buffer.length < IMAGE_MAGIC.length + HEADER_LENGTH_BYTES) {
    throw new Error('Invalid persistent index image buffer');
  }

  if (!buffer.slice(0, IMAGE_MAGIC.length).equals(IMAGE_MAGIC)) {
    throw new Error('Invalid persistent index image magic');
  }

  headerLength = buffer.readUInt32BE(IMAGE_MAGIC.length);
  payloadOffset = IMAGE_MAGIC.length + HEADER_LENGTH_BYTES + headerLength;

  if (payloadOffset > buffer.length) {
    throw new Error('Invalid persistent index image header length');
  }

  header = JSON.parse(buffer.slice(IMAGE_MAGIC.length + HEADER_LENGTH_BYTES, payloadOffset).toString('utf8'));

  return {
    header: header,
    payloadOffset: payloadOffset
  };
};

IndexImageStore.prototype._validateHeader = function (header, index, catalog) {
  if (!header) return false;
  if (header.imageFormatVersion !== IMAGE_FORMAT_VERSION) return false;
  if (header.fieldName !== index.fieldName) return false;
  if (!!header.unique !== !!index.unique) return false;
  if (!!header.sparse !== !!index.sparse) return false;
  if (header.optionsHash !== encoding.hashIndexOptions(index)) return false;
  if (header.activeSnapshot !== catalog.activeSnapshot) return false;
  if ((header.revision || 0) !== (catalog.revision || 0)) return false;
  if (header.keyCodec !== IMAGE_KEY_CODEC) return false;
  if (header.docIdCodec !== IMAGE_DOC_ID_CODEC) return false;
  return true;
};

IndexImageStore.prototype._openImageFile = async function (index, catalog, entryCount) {
  var directory;
  var filename;
  var tempFilename;
  var header;
  var headerBuffer;
  var lengthBuffer;
  var handle;

  if (!catalog || catalog.state !== 'ready' || !catalog.activeSnapshot) return null;

  directory = this._fieldDir(index.fieldName);
  filename = this._imageFilename(index.fieldName, catalog.activeSnapshot, catalog.revision || 0);
  tempFilename = filename + '.tmp-' + randomSuffix();
  header = this._buildHeader(index, catalog, entryCount);
  headerBuffer = Buffer.from(JSON.stringify(header), 'utf8');
  lengthBuffer = Buffer.alloc(HEADER_LENGTH_BYTES);
  lengthBuffer.writeUInt32BE(headerBuffer.length, 0);

  await fs.promises.mkdir(directory, { recursive: true });

  if (fs.existsSync(filename)) {
    return { filename: filename, exists: true };
  }

  handle = await fs.promises.open(tempFilename, 'w');

  try {
    await handle.writeFile(IMAGE_MAGIC);
    await handle.writeFile(lengthBuffer);
    await handle.writeFile(headerBuffer);
  } catch (err) {
    await handle.close().catch(function () {});
    await fs.promises.unlink(tempFilename).catch(function () {});
    throw err;
  }

  return {
    filename: filename,
    tempFilename: tempFilename,
    handle: handle,
    exists: false
  };
};

IndexImageStore.prototype._encodeDocIds = function (docIds) {
  var ids = Array.isArray(docIds) ? docIds : [];
  var docIdBuffers = new Array(ids.length);
  var totalBytes = 0;
  var i;
  var cursor;
  var encoded;
  var output;

  for (i = 0; i < ids.length; i += 1) {
    encoded = encoding.serializeStableValueBuffer(ids[i]);
    assertUInt32(encoded.length, 'docId length');
    docIdBuffers[i] = encoded;
    totalBytes += 4 + encoded.length;
    assertUInt32(totalBytes, 'docIds payload length');
  }

  output = Buffer.allocUnsafe(totalBytes);
  cursor = 0;

  for (i = 0; i < docIdBuffers.length; i += 1) {
    encoded = docIdBuffers[i];
    output.writeUInt32BE(encoded.length, cursor);
    cursor += 4;
    encoded.copy(output, cursor);
    cursor += encoded.length;
  }

  return {
    count: ids.length,
    buffer: output
  };
};

IndexImageStore.prototype._encodeEntryRecord = function (key, docIds) {
  var keyBuffer = encoding.serializeStableValueBuffer(key);
  var encodedDocIds = this._encodeDocIds(docIds);
  var totalBytes;
  var output;
  var cursor;

  assertUInt32(keyBuffer.length, 'key length');
  assertUInt32(encodedDocIds.count, 'docIds count');

  totalBytes = IMAGE_RECORD_HEADER_BYTES + keyBuffer.length + encodedDocIds.buffer.length;
  assertUInt32(totalBytes, 'record length');

  output = Buffer.allocUnsafe(totalBytes);
  output.writeUInt32BE(keyBuffer.length, 0);
  output.writeUInt32BE(encodedDocIds.count, 4);
  output.writeUInt32BE(encodedDocIds.buffer.length, 8);
  cursor = IMAGE_RECORD_HEADER_BYTES;
  keyBuffer.copy(output, cursor);
  cursor += keyBuffer.length;
  encodedDocIds.buffer.copy(output, cursor);
  return output;
};

IndexImageStore.prototype._createEntryBatchWriter = function (handle) {
  var self = this;
  var buffers = [];
  var bufferedBytes = 0;

  async function flush() {
    var output;

    if (!bufferedBytes) return;
    output = buffers.length === 1 ? buffers[0] : Buffer.concat(buffers, bufferedBytes);
    buffers = [];
    bufferedBytes = 0;
    await handle.writeFile(output);
  }

  async function pushRecord(key, docIds) {
    var entryBuffer;

    if (!Array.isArray(docIds) || !docIds.length) return;

    entryBuffer = self._encodeEntryRecord(key, docIds);
    buffers.push(entryBuffer);
    bufferedBytes += entryBuffer.length;

    if (bufferedBytes >= IMAGE_WRITE_BATCH_BYTES) {
      await flush();
    }
  }

  return {
    push: async function (entry) {
      if (!entry) return;
      await pushRecord(entry.key, entry.docIds);
    },
    pushKeyDocIds: pushRecord,
    flush: flush
  };
};

IndexImageStore.prototype._finalizeImageFile = async function (state) {
  if (!state || state.exists) return state && state.filename;

  try {
    await state.handle.close();
  } catch (err) {
    await fs.promises.unlink(state.tempFilename).catch(function () {});
    throw err;
  }

  try {
    await fs.promises.rename(state.tempFilename, state.filename);
  } catch (err) {
    await fs.promises.unlink(state.tempFilename).catch(function () {});
    if (err && (err.code === 'EEXIST' || err.code === 'EPERM') && fs.existsSync(state.filename)) {
      return state.filename;
    }
    throw err;
  }

  return state.filename;
};

IndexImageStore.prototype._abortImageFile = async function (state) {
  if (!state || state.exists) return;
  if (state.handle) {
    await state.handle.close().catch(function () {});
  }
  if (state.tempFilename) {
    await fs.promises.unlink(state.tempFilename).catch(function () {});
  }
};

IndexImageStore.prototype.writeImageEntries = async function (index, catalog, entries) {
  var state;
  var i;
  var batchWriter;
  var validEntryCount;

  entries = entries || [];
  validEntryCount = (entries || []).filter(function (entry) {
    return entry && Array.isArray(entry.docIds) && entry.docIds.length > 0;
  }).length;

  try {
    state = await this._openImageFile(index, catalog, validEntryCount);
    if (!state || state.exists) return state && state.filename;
    batchWriter = this._createEntryBatchWriter(state.handle);

    for (i = 0; i < entries.length; i += 1) {
      await batchWriter.push(entries[i]);
    }
    await batchWriter.flush();

    return await this._finalizeImageFile(state);
  } catch (err) {
    await this._abortImageFile(state);
    throw err;
  }
};

IndexImageStore.prototype.writeImageEntriesFromIndexStore = async function (index, catalog, indexStore) {
  var state;
  var batchWriter;

  if (!catalog || catalog.state !== 'ready' || !catalog.activeSnapshot) return null;
  if (!indexStore || typeof indexStore.iterateSnapshotGroups !== 'function') {
    throw new Error('Index store does not support snapshot image export');
  }

  try {
    state = await this._openImageFile(index, catalog, null);
    if (!state || state.exists) return state && state.filename;
    batchWriter = this._createEntryBatchWriter(state.handle);

    await indexStore.iterateSnapshotGroups(index.fieldName, catalog.activeSnapshot, async function (key, docIds) {
      await batchWriter.pushKeyDocIds(key, docIds);
    });
    await batchWriter.flush();

    return await this._finalizeImageFile(state);
  } catch (err) {
    await this._abortImageFile(state);
    throw err;
  }
};

IndexImageStore.prototype._countEntryDescriptors = function (buffer, payloadOffset) {
  var cursor = payloadOffset;
  var keyLength;
  var docIdsCount;
  var docIdsByteLength;
  var entryCount = 0;

  while (cursor < buffer.length) {
    if (cursor + IMAGE_RECORD_HEADER_BYTES > buffer.length) {
      throw new Error('Invalid persistent index image record header');
    }

    keyLength = buffer.readUInt32BE(cursor);
    docIdsCount = buffer.readUInt32BE(cursor + 4);
    docIdsByteLength = buffer.readUInt32BE(cursor + 8);
    cursor += IMAGE_RECORD_HEADER_BYTES;

    if (cursor + keyLength + docIdsByteLength > buffer.length) {
      throw new Error('Invalid persistent index image record payload');
    }

    if (docIdsCount > 0) entryCount += 1;
    cursor += keyLength + docIdsByteLength;
  }

  return entryCount;
};

IndexImageStore.prototype._buildEntryAccessor = function (buffer, payloadOffset, compareKeys) {
  var self = this;
  var entryCount = this._countEntryDescriptors(buffer, payloadOffset);
  var keyOffsets;
  var keyLengths;
  var docIdsOffsets;
  var docIdsByteLengths;
  var docIdsCounts;
  var keys;
  var order;
  var i;
  var cursor = payloadOffset;
  var keyLength;
  var docIdsCount;
  var docIdsByteLength;
  var idx = 0;

  keyOffsets = new Uint32Array(entryCount);
  keyLengths = new Uint32Array(entryCount);
  docIdsOffsets = new Uint32Array(entryCount);
  docIdsByteLengths = new Uint32Array(entryCount);
  docIdsCounts = new Uint32Array(entryCount);
  keys = new Array(entryCount);

  while (cursor < buffer.length) {
    keyLength = buffer.readUInt32BE(cursor);
    docIdsCount = buffer.readUInt32BE(cursor + 4);
    docIdsByteLength = buffer.readUInt32BE(cursor + 8);
    cursor += IMAGE_RECORD_HEADER_BYTES;

    if (docIdsCount > 0) {
      keyOffsets[idx] = cursor;
      keyLengths[idx] = keyLength;
      docIdsOffsets[idx] = cursor + keyLength;
      docIdsByteLengths[idx] = docIdsByteLength;
      docIdsCounts[idx] = docIdsCount;
      keys[idx] = encoding.deserializeStableValueBuffer(
        buffer.subarray(cursor, cursor + keyLength)
      );
      idx += 1;
    }

    cursor += keyLength + docIdsByteLength;
  }

  if (entryCount > 1 && typeof compareKeys === 'function') {
    order = new Array(entryCount);

    for (i = 0; i < entryCount; i += 1) {
      order[i] = i;
    }

    order.sort(function (leftIdx, rightIdx) {
      return compareKeys(keys[leftIdx], keys[rightIdx]);
    });
  } else {
    order = null;
  }

  return {
    length: entryCount,
    getEntry: function (entryIdx) {
      var actualIdx = order ? order[entryIdx] : entryIdx;

      return {
        key: keys[actualIdx],
        docIds: self._decodeDocIds(
          buffer,
          docIdsOffsets[actualIdx],
          docIdsByteLengths[actualIdx],
          docIdsCounts[actualIdx]
        )
      };
    }
  };
};

IndexImageStore.prototype._decodeDocIds = function (buffer, offset, byteLength, count) {
  var cursor = offset;
  var end = offset + byteLength;
  var docIds = new Array(count);
  var i;
  var valueLength;

  for (i = 0; i < count; i += 1) {
    if (cursor + 4 > end) {
      throw new Error('Invalid persistent index image docId length');
    }

    valueLength = buffer.readUInt32BE(cursor);
    cursor += 4;

    if (cursor + valueLength > end) {
      throw new Error('Invalid persistent index image docId payload');
    }

    docIds[i] = encoding.deserializeStableValueBuffer(buffer.subarray(cursor, cursor + valueLength));
    cursor += valueLength;
  }

  if (cursor !== end) {
    throw new Error('Invalid persistent index image docId payload length');
  }

  return docIds;
};

IndexImageStore.prototype.loadIntoIndex = async function (index, catalog) {
  var filename;
  var imageBuffer;
  var parsedHeader;
  var entryAccessor;

  if (!catalog || catalog.state !== 'ready' || !catalog.activeSnapshot) return false;

  filename = this._imageFilename(index.fieldName, catalog.activeSnapshot, catalog.revision || 0);

  try {
    imageBuffer = await fs.promises.readFile(filename);
    parsedHeader = this._readHeader(imageBuffer);
    if (!this._validateHeader(parsedHeader.header, index, catalog)) {
      await fs.promises.unlink(filename).catch(function () {});
      return false;
    }
    entryAccessor = this._buildEntryAccessor(imageBuffer, parsedHeader.payloadOffset, index.treeOptions && index.treeOptions.compareKeys);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    await fs.promises.unlink(filename).catch(function () {});
    return false;
  }

  index.loadFromImageAccessor(entryAccessor, {
    docCount: typeof parsedHeader.header.docCount === 'number' ? parsedHeader.header.docCount : null,
    multiEntryDocCount: typeof parsedHeader.header.multiEntryDocCount === 'number'
      ? parsedHeader.header.multiEntryDocCount
      : null,
    hasMultipleEntriesPerDoc: typeof parsedHeader.header.hasMultipleEntriesPerDoc === 'boolean'
      ? parsedHeader.header.hasMultipleEntriesPerDoc
      : null
  });
  return true;
};

IndexImageStore.prototype.cleanupField = async function (fieldName, keepCatalog) {
  var directory = this._fieldDir(fieldName);
  var keepPrefix;
  var entries;

  try {
    entries = await fs.promises.readdir(directory, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }

  keepPrefix = keepCatalog && keepCatalog.activeSnapshot
    ? keepCatalog.activeSnapshot + '.' + (keepCatalog.revision || 0) + '.'
    : null;

  await Promise.all(entries.map(function (entry) {
    var fullPath = path.join(directory, entry.name);
    if (keepPrefix && entry.name.indexOf(keepPrefix) === 0) return Promise.resolve();
    return fs.promises.rm(fullPath, { recursive: true, force: true });
  }));
};

IndexImageStore.prototype.removeIndex = function (fieldName) {
  return fs.promises.rm(this._fieldDir(fieldName), { recursive: true, force: true });
};

module.exports = IndexImageStore;
module.exports.IMAGE_FORMAT_VERSION = IMAGE_FORMAT_VERSION;
