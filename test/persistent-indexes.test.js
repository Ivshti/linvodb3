var should = require('chai').should();
var assert = require('chai').assert;
var fs = require('fs');
var path = require('path');
var rimraf = require('rimraf');
var Model = require('../lib/model');
var Cursor = require('../lib/cursor');
var IndexStore = require('../lib/index-store');
var schemas = require('../lib/schemas');
var encoding = require('../lib/index-encoding');
var { Level } = require('level');
var IMAGE_MAGIC = Buffer.from('LDBIDXIMG1', 'utf8');
var IMAGE_HEADER_LENGTH_BYTES = 4;

describe('Persistent indexes', function () {
  var testDb = 'workspace/persistent-indexes.db';
  var testIdxDb = testDb + '.idx';
  var testImgDb = testIdxDb + '.mem';
  var openDbs = [];

  function cleanup(target) {
    return new Promise(function (resolve, reject) {
      rimraf(target, function (err) {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  function closeDb(db) {
    if (!db) return Promise.resolve();

    function ignoreClosed(err) {
      if (!err) return;
      if (err.code === 'LEVEL_DATABASE_NOT_OPEN') return;
      if (err.message && err.message.indexOf('Database is not open') !== -1) return;
      throw err;
    }

    return Promise.resolve()
      .then(function () {
        if (db.store && typeof db.store.close === 'function') {
          return db.store.close().catch(ignoreClosed);
        }
      })
      .then(function () {
        if (db.indexStore && typeof db.indexStore.close === 'function') {
          return db.indexStore.close().catch(ignoreClosed);
        }
      });
  }

  function closeStoreWithCallback(db) {
    return new Promise(function (resolve, reject) {
      db.store.close(function (err) {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  function insert(db, docs) {
    return new Promise(function (resolve, reject) {
      db.insert(docs, function (err, inserted) {
        if (err) return reject(err);
        resolve(inserted);
      });
    });
  }

  function find(db, query) {
    return new Promise(function (resolve, reject) {
      db.find(query, function (err, docs) {
        if (err) return reject(err);
        resolve(docs);
      });
    });
  }

  function findSorted(db, query, sort) {
    return new Promise(function (resolve, reject) {
      db.find(query).sort(sort).exec(function (err, docs) {
        if (err) return reject(err);
        resolve(docs);
      });
    });
  }

  function findSortedLimited(db, query, sort, limit) {
    return new Promise(function (resolve, reject) {
      var cursor = db.find(query).sort(sort);
      if (limit !== undefined && limit !== null) cursor.limit(limit);
      cursor.exec(function (err, docs) {
        if (err) return reject(err);
        resolve(docs);
      });
    });
  }

  function findSortedWithCount(db, query, sort, limit) {
    return new Promise(function (resolve, reject) {
      var cursor = db.find(query).sort(sort);
      if (limit) cursor.limit(limit);
      cursor.fetchCount().exec(function (err, result) {
        if (err) return reject(err);
        resolve(result);
      });
    });
  }

  function ensureIndex(db, options) {
    return new Promise(function (resolve, reject) {
      db.ensureIndex(options, function (err) {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  function distinctValues(db, field, query) {
    return new Promise(function (resolve, reject) {
      db.distinct(field, query, function (err, values) {
        if (err) return reject(err);
        resolve(values);
      });
    });
  }

  function reload(db) {
    return new Promise(function (resolve, reject) {
      db.reload(function (err) {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  function buildIndexes(db) {
    return new Promise(function (resolve, reject) {
      db.buildIndexes(function (err) {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  function saveDocs(db, docs, quiet) {
    return new Promise(function (resolve, reject) {
      db.save(docs, function (err, saved, meta) {
        if (err) return reject(err);
        resolve({ docs: saved, meta: meta });
      }, quiet);
    });
  }

  function updateDocs(db, query, updateQuery, options) {
    return new Promise(function (resolve, reject) {
      db.update(query, updateQuery, options || {}, function (err, count, doc) {
        if (err) return reject(err);
        resolve({ count: count, doc: doc });
      });
    });
  }

  function removeIndex(db, fieldName) {
    return new Promise(function (resolve, reject) {
      db.removeIndex(fieldName, function (err) {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  function removeDocs(db, query, options) {
    return new Promise(function (resolve, reject) {
      db.remove(query, options || {}, function (err, removed) {
        if (err) return reject(err);
        resolve(removed);
      });
    });
  }

  function wait(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  async function listJournalKeys(indexStore) {
    var keys = [];

    for await (const [key] of indexStore.db.iterator({ gte: 'journal!', lt: 'journal!\xFF' })) {
      keys.push(key);
    }

    return keys;
  }

  async function waitForImageFlush(db, waitMs) {
    await wait(waitMs || 60);
    if (db._imageFlushPromise) await db._imageFlushPromise;
  }

  function getImageFile(fieldName, catalog) {
    return path.join(
      testImgDb,
      encoding.encodeDocId(fieldName),
      catalog.activeSnapshot + '.' + (catalog.revision || 0) + '.img'
    );
  }

  function rewriteImageHeader(imageFile, mutateHeader) {
    var buffer = fs.readFileSync(imageFile);
    var headerLength = buffer.readUInt32BE(IMAGE_MAGIC.length);
    var headerStart = IMAGE_MAGIC.length + IMAGE_HEADER_LENGTH_BYTES;
    var payloadOffset = headerStart + headerLength;
    var header = JSON.parse(buffer.slice(headerStart, payloadOffset).toString('utf8'));
    var nextHeaderBuffer;
    var nextLengthBuffer;

    mutateHeader(header);

    nextHeaderBuffer = Buffer.from(JSON.stringify(header), 'utf8');
    nextLengthBuffer = Buffer.alloc(IMAGE_HEADER_LENGTH_BYTES);
    nextLengthBuffer.writeUInt32BE(nextHeaderBuffer.length, 0);

    fs.writeFileSync(imageFile, Buffer.concat([
      IMAGE_MAGIC,
      nextLengthBuffer,
      nextHeaderBuffer,
      buffer.slice(payloadOffset)
    ]));
  }

  beforeEach(async function () {
    await cleanup(testDb);
    await cleanup(testIdxDb);
    await cleanup(testImgDb);
  });

  afterEach(async function () {
    while (openDbs.length) {
      await closeDb(openDbs.pop());
    }
    await cleanup(testDb);
    await cleanup(testIdxDb);
    await cleanup(testImgDb);
  });

  it('keeps persistent indexes enabled by default and allows explicit opt-out', async function () {
    var defaultDb = new Model('persistentIndexesDefaultOn', {}, { filename: testDb });
    openDbs.push(defaultDb);

    await defaultDb._awaitReady();
    defaultDb.options.persistentIndexes.should.equal(true);
    should.exist(defaultDb.indexStore);
    defaultDb.indexStore.status.should.equal('open');

    await closeDb(defaultDb);
    openDbs.pop();
    await cleanup(testIdxDb);

    fs.writeFileSync(testIdxDb, 'blocked-sidecar');

    var optOutDb = new Model('persistentIndexesExplicitOff', {}, { filename: testDb, persistentIndexes: false });
    openDbs.push(optOutDb);

    await optOutDb._awaitReady();
    optOutDb.options.persistentIndexes.should.equal(false);
    assert.isUndefined(optOutDb.indexStore);
    await insert(optOutDb, [{ planet: 'Earth' }]);
  });

  it('closes the sidecar when callers close the main store directly', async function () {
    var db = new Model('persistentIndexesStoreClose', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Mars' });

    await closeStoreWithCallback(db);
    db.indexStore.status.should.equal('closed');
    openDbs.pop();

    var reopened = new Model('persistentIndexesStoreClose', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    var buildCount = 0;
    reopened.on('indexesBuild', function () {
      buildCount += 1;
    });

    var docs = await find(reopened, { planet: 'Mars' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
    buildCount.should.equal(0);
  });

  it('rejects a second same-path model while the first is still opening', async function () {
    var first = new Model('persistentIndexesConcurrentOpenA', {}, { filename: testDb, persistentIndexes: true });
    var second = new Model('persistentIndexesConcurrentOpenB', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(first);
    openDbs.push(second);
    var err;
    var secondResult = second._awaitReady().catch(function (error) { return error; });

    await first._awaitReady();
    err = await secondResult;

    should.exist(err);
    err.errorType.should.equal('multipleDatastoreInstancesNotSupported');
    err.resource.should.equal('datastore');
  });

  it('rejects a second same-path model when persistent indexes are disabled', async function () {
    var first = new Model('persistentIndexesSharedOptOutA', {}, { filename: testDb, persistentIndexes: false });
    var second = new Model('persistentIndexesSharedOptOutB', {}, { filename: testDb, persistentIndexes: false });
    openDbs.push(first);
    openDbs.push(second);
    var err;
    var secondResult = second._awaitReady().catch(function (error) { return error; });

    await first._awaitReady();
    err = await secondResult;

    should.exist(err);
    err.errorType.should.equal('multipleDatastoreInstancesNotSupported');
    err.resource.should.equal('datastore');
  });

  it('allows reopening the same path after the first persistent model closes', async function () {
    var first = new Model('persistentIndexesReopenAfterCloseA', {}, { filename: testDb, persistentIndexes: true });
    var second = new Model('persistentIndexesReopenAfterCloseB', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(first);
    openDbs.push(second);
    var err;
    var secondResult = second._awaitReady().catch(function (error) { return error; });

    await first._awaitReady();
    err = await secondResult;

    should.exist(err);
    err.errorType.should.equal('multipleDatastoreInstancesNotSupported');

    await first.close();
    openDbs.splice(openDbs.indexOf(first), 1);

    var reopened = new Model('persistentIndexesReopenAfterCloseC', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    await ensureIndex(reopened, { fieldName: 'planet' });
    await insert(reopened, [{ planet: 'Earth' }]);

    var docs = await find(reopened, { planet: 'Earth' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Earth');
  });

  it('cleans up a failed init so later retries on the same path can still open', async function () {
    var blocked = new Model('persistentIndexesFailedInitCleanupBlocked', {}, { filename: testDb, persistentIndexes: true });
    var recovered;
    var err;
    openDbs.push(blocked);

    fs.writeFileSync(testIdxDb, 'blocked-sidecar');

    try {
      await blocked._awaitReady();
    } catch (error) {
      err = error;
    }

    should.exist(err);
    assert.isNull(blocked.store);

    recovered = new Model('persistentIndexesFailedInitCleanupRecovered', {}, { filename: testDb, persistentIndexes: false });
    openDbs.push(recovered);
    await recovered._awaitReady();
    await insert(recovered, [{ planet: 'Earth' }]);

    var docs = await find(recovered, { planet: 'Earth' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Earth');
  });

  it('releases the sidecar handle when persistent index open fails after db.open succeeds', async function () {
    var seed = new Model('persistentIndexesFailedSidecarOpenReleasesHandleSeed', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    var broken;
    var err;
    var rawIndexDb;
    openDbs.push(seed);

    await seed._awaitReady();
    await closeDb(seed);
    openDbs.pop();

    rawIndexDb = new Level(testIdxDb, { valueEncoding: 'json' });
    await rawIndexDb.open();
    await rawIndexDb.put('meta!format', 999);
    await rawIndexDb.close();

    broken = new Model('persistentIndexesFailedSidecarOpenReleasesHandleBroken', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    openDbs.push(broken);

    try {
      await broken._awaitReady();
    } catch (error) {
      err = error;
    }

    should.exist(err);
    err.message.should.contain('Unsupported persistent index format');

    rawIndexDb = new Level(testIdxDb, { valueEncoding: 'json' });
    await rawIndexDb.open();
    await rawIndexDb.close();
  });

  it('does not emit an unhandled rejection when autoLoad init fails before callers await readiness', async function () {
    var db;
    var err;
    var unhandled = null;

    fs.writeFileSync(testIdxDb, 'blocked-sidecar');

    function onUnhandled(reason) {
      unhandled = reason;
    }

    process.on('unhandledRejection', onUnhandled);
    try {
      db = new Model('persistentIndexesInitUnhandledGuard', {}, { filename: testDb, persistentIndexes: true });
      openDbs.push(db);

      await wait(25);
      try {
        await db._awaitReady();
      } catch (error) {
        err = error;
      }
      await wait(25);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }

    should.exist(err);
    assert.isNull(unhandled);
  });

  it('rejects autoLoad false because manual init is no longer supported', function () {
    (function () {
      return new Model('persistentIndexesAutoLoadFalseRejected', {}, {
        filename: testDb,
        persistentIndexes: true,
        autoLoad: false
      });
    }).should.throw(/autoLoad: false/);
  });

  it('rejects readiness when a schema unique index cannot be built from existing duplicate data', async function () {
    var seed = new Model('persistentIndexesSchemaUniqueFailureSeed', {}, { filename: testDb, persistentIndexes: true });
    var reopened;
    var err;
    var unhandled = null;
    var originalIndexes = schemas.indexes;
    openDbs.push(seed);

    await seed._awaitReady();
    await insert(seed, [
      { email: 'dup@example.com' },
      { email: 'dup@example.com' }
    ]);
    await closeDb(seed);
    openDbs.pop();

    function onUnhandled(reason) {
      unhandled = reason;
    }

    process.on('unhandledRejection', onUnhandled);
    try {
      schemas.indexes = function () {
        return [{ fieldName: 'email', unique: true }];
      };

      reopened = new Model('persistentIndexesSchemaUniqueFailureReopen', {}, { filename: testDb, persistentIndexes: true });
      openDbs.push(reopened);

      await wait(25);
      try {
        await reopened._awaitReady();
      } catch (error) {
        err = error;
      }
      await wait(25);
    } finally {
      schemas.indexes = originalIndexes;
      process.removeListener('unhandledRejection', onUnhandled);
    }

    should.exist(err);
    err.errorType.should.equal('uniqueViolated');
    assert.isNull(unhandled);
    assert.isTrue(!reopened.indexStore || !reopened.indexStore.getCatalog('email'));
  });

  it('treats legacy sidecars without session metadata as stale and rebuilds them once', async function () {
    var db = new Model('persistentIndexesLegacySession', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Mars' });

    await closeDb(db);
    openDbs.pop();

    var legacyIdxDb = new Level(testIdxDb, { valueEncoding: 'json' });
    await legacyIdxDb.open();
    await legacyIdxDb.del('meta!session');
    await legacyIdxDb.close();

    var reopened = new Model('persistentIndexesLegacySession', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    var buildCount = 0;
    reopened.on('indexesBuild', function () {
      buildCount += 1;
    });

    var docs = await find(reopened, { planet: 'Mars' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
    assert.isAtLeast(buildCount, 1);
  });

  it('keeps ready persistent indexes usable after an unclean shutdown when no journal recovery is needed', async function () {
    var db = new Model('persistentIndexesDirtySession', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Mars' });
    var originalCatalog = db.indexStore.getCatalog('planet');
    should.exist(originalCatalog);
    originalCatalog.state.should.equal('ready');
    var originalRevision = originalCatalog.revision;
    var originalSnapshot = originalCatalog.activeSnapshot;

    await db.indexStore.db.close();
    db.indexStore.status = 'closed';
    await db.store.__linvodbNativeClose();
    openDbs.pop();

    var reopened = new Model('persistentIndexesDirtySession', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    var buildCount = 0;
    reopened.on('indexesBuild', function () {
      buildCount += 1;
    });

    var reopenedCatalog = reopened.indexStore.getCatalog('planet');
    should.exist(reopenedCatalog);
    reopenedCatalog.state.should.equal('ready');
    reopenedCatalog.revision.should.equal(originalRevision);
    reopenedCatalog.activeSnapshot.should.equal(originalSnapshot);

    var docs = await find(reopened, { planet: 'Mars' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
    buildCount.should.equal(0);
  });

  it('loads a persisted index lazily from its snapshot on the first matching query', async function () {
    var db = new Model('persistentIndexesLazy', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Mars' });

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesLazy', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    var buildCount = 0;
    reopened.on('indexesBuild', function () {
      buildCount += 1;
    });

    should.exist(reopened.indexes.planet);
    reopened.indexes.planet.ready.should.equal(false);
    reopened.indexes._id.ready.should.equal(false);

    var docs = await find(reopened, { planet: 'Mars' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
    reopened.indexes.planet.ready.should.equal(true);
    reopened.indexes._id.ready.should.equal(false);
    buildCount.should.equal(0);
  });

  it('loads _id for logical $or queries that contain an empty branch so cold persistent scans do not collapse to an empty set', async function () {
    var db = new Model('persistentIndexesEmptyLogicalBranch', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await insert(db, [
      { _data_stage: 'normal', name: 'alpha' },
      { name: 'beta' }
    ]);

    await find(db, { _data_stage: { $exists: false } });
    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesEmptyLogicalBranch', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    should.exist(reopened.indexes._id);
    should.exist(reopened.indexes._data_stage);
    reopened.indexes._id.ready.should.equal(false);
    reopened.indexes._data_stage.ready.should.equal(false);

    var docs = await find(reopened, {
      $or: [
        {},
        {
          _data_stage: 'normal'
        }
      ]
    });

    docs.should.have.length(2);
    docs.map(function (doc) { return doc.name; }).sort().should.deep.equal(['alpha', 'beta']);
    reopened.indexes._id.ready.should.equal(true);
    reopened.indexes._data_stage.ready.should.equal(false);
  });

  it('writes an image during persistent rebuild and reloads the index from it on reopen', async function () {
    var db = new Model('persistentIndexImagesRebuild', {}, {
      filename: testDb,
      persistentIndexes: true,
      persistentIndexImageFlushDebounceMs: 20,
      persistentIndexImageFlushMaxWaitMs: 100
    });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Mars' });

    var catalog = db.indexStore.getCatalog('planet');
    var imageFile = getImageFile('planet', catalog);
    assert.isTrue(fs.existsSync(imageFile));

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexImagesRebuild', {}, {
      filename: testDb,
      persistentIndexes: true,
      persistentIndexImageFlushDebounceMs: 20,
      persistentIndexImageFlushMaxWaitMs: 100
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    reopened.indexes.planet.ready.should.equal(false);

    var docs = await find(reopened, { planet: 'Mars' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
    reopened.indexes.planet.ready.should.equal(true);
    Object.keys(reopened._imageDirtyFields).should.have.length(0);
  });

  it('falls back to the sidecar when an image is corrupt and regenerates it immediately', async function () {
    var db = new Model('persistentIndexImagesCorrupt', {}, {
      filename: testDb,
      persistentIndexes: true,
      persistentIndexImageFlushDebounceMs: 20,
      persistentIndexImageFlushMaxWaitMs: 100
    });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Mars' });

    var initialCatalog = db.indexStore.getCatalog('planet');
    var imageFile = getImageFile('planet', initialCatalog);

    await closeDb(db);
    openDbs.pop();

    fs.writeFileSync(imageFile, Buffer.from('broken-image'));

    var reopened = new Model('persistentIndexImagesCorrupt', {}, {
      filename: testDb,
      persistentIndexes: true,
      persistentIndexImageFlushDebounceMs: 20,
      persistentIndexImageFlushMaxWaitMs: 100
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    var docs = await find(reopened, { planet: 'Mars' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
    assert.isTrue(fs.existsSync(imageFile));
    assert.isAbove(fs.statSync(imageFile).size, Buffer.byteLength('broken-image'));
    Object.keys(reopened._imageDirtyFields).should.have.length(0);
  });

  it('recreates a missing image immediately after falling back to the sidecar', async function () {
    var db = new Model('persistentIndexImagesMissing', {}, {
      filename: testDb,
      persistentIndexes: true,
      persistentIndexImageFlushDebounceMs: 20,
      persistentIndexImageFlushMaxWaitMs: 100
    });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Mars' });

    var initialCatalog = db.indexStore.getCatalog('planet');
    var imageFile = getImageFile('planet', initialCatalog);

    await closeDb(db);
    openDbs.pop();

    fs.unlinkSync(imageFile);

    var reopened = new Model('persistentIndexImagesMissing', {}, {
      filename: testDb,
      persistentIndexes: true,
      persistentIndexImageFlushDebounceMs: 20,
      persistentIndexImageFlushMaxWaitMs: 100
    });
    openDbs.push(reopened);
    await reopened._awaitReady();
    reopened.indexes.planet.exportImageEntries = function () {
      throw new Error('immediate image regeneration should stream from the sidecar snapshot');
    };

    var docs = await find(reopened, { planet: 'Mars' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
    assert.isTrue(fs.existsSync(imageFile));
    Object.keys(reopened._imageDirtyFields).should.have.length(0);
  });

  it('keeps loading an image when only the binary-search-tree version changed', async function () {
    var db = new Model('persistentIndexImagesTreeVersionAgnostic', {}, {
      filename: testDb,
      persistentIndexes: true,
      persistentIndexImageFlushDebounceMs: 20,
      persistentIndexImageFlushMaxWaitMs: 100
    });
    var originalLoadIntoIndex;
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Mars' });

    var initialCatalog = db.indexStore.getCatalog('planet');
    var imageFile = getImageFile('planet', initialCatalog);

    await closeDb(db);
    openDbs.pop();

    rewriteImageHeader(imageFile, function (header) {
      header.binarySearchTreeVersion = '0.0.0-test';
    });

    var reopened = new Model('persistentIndexImagesTreeVersionAgnostic', {}, {
      filename: testDb,
      persistentIndexes: true,
      persistentIndexImageFlushDebounceMs: 20,
      persistentIndexImageFlushMaxWaitMs: 100
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    originalLoadIntoIndex = reopened.indexStore.loadIntoIndex.bind(reopened.indexStore);
    reopened.indexStore.loadIntoIndex = async function (index, catalog) {
      if (index && index.fieldName === 'planet') {
        throw new Error('planet image should not fall back to the sidecar on tree-version mismatch');
      }
      return originalLoadIntoIndex(index, catalog);
    };

    var docs = await find(reopened, { planet: 'Mars' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
  });

  it('defers image regeneration for large sidecar fallbacks and flushes it during idle time', async function () {
    var db = new Model('persistentIndexImagesDeferredOnLargeFallback', {}, {
      filename: testDb,
      persistentIndexes: true,
      persistentIndexImageImmediatePersistMaxDocCount: 1,
      persistentIndexImageFlushDebounceMs: 20,
      persistentIndexImageFlushMaxWaitMs: 100
    });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Mars' });

    var initialCatalog = db.indexStore.getCatalog('planet');
    var imageFile = getImageFile('planet', initialCatalog);

    await closeDb(db);
    openDbs.pop();

    fs.unlinkSync(imageFile);

    var reopened = new Model('persistentIndexImagesDeferredOnLargeFallback', {}, {
      filename: testDb,
      persistentIndexes: true,
      persistentIndexImageImmediatePersistMaxDocCount: 1,
      persistentIndexImageFlushDebounceMs: 20,
      persistentIndexImageFlushMaxWaitMs: 100
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    var docs = await find(reopened, { planet: 'Mars' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
    reopened.indexes.planet.exportImageEntries = function () {
      throw new Error('dirty image flush should stream from the sidecar snapshot');
    };
    assert.isFalse(fs.existsSync(imageFile));
    reopened._imageDirtyFields.planet.should.equal(reopened.indexStore.getCatalog('planet').revision || 0);

    await wait(160);
    assert.isTrue(fs.existsSync(imageFile));
    Object.keys(reopened._imageDirtyFields).should.have.length(0);

    await reopened.close();
    openDbs.pop();
  });

  it('auto-indexes a missing field on the first query in persistent mode', async function () {
    var db = new Model('persistentIndexesAutoQuery', {}, { filename: testDb, persistentIndexes: true, autoIndexing: true });
    openDbs.push(db);

    await db._awaitReady();
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    assert.isUndefined(db.indexes.planet);

    var docs = await find(db, { planet: 'Mars' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
    should.exist(db.indexes.planet);
    db.indexes.planet.ready.should.equal(true);

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesAutoQuery', {}, { filename: testDb, persistentIndexes: true, autoIndexing: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    should.exist(reopened.indexes.planet);
    reopened.indexes.planet.ready.should.equal(false);

    var buildCount = 0;
    reopened.on('indexesBuild', function () {
      buildCount += 1;
    });

    docs = await find(reopened, { planet: 'Mars' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
    buildCount.should.equal(0);
  });

  it('makes persistent ensureIndex synchronously observable before async persistence completes', async function () {
    var db = new Model('persistentIndexesEnsureIndexSyncVisible', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    openDbs.push(db);

    var promise = db.ensureIndex({ fieldName: 'planet' });

    should.exist(db.indexes.planet);
    db.indexes.planet.fieldName.should.equal('planet');
    db.indexes.planet.ready.should.equal(false);

    await promise;
    should.exist(db.indexStore.getCatalog('planet'));
  });

  it('fires save hooks before persistent insert, save, and update writes', async function () {
    var db = new Model('persistentIndexesSaveHook', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    db.on('save', function (doc) {
      doc.saveHookCount = (doc.saveHookCount || 0) + 1;
    });

    await db._awaitReady();
    await insert(db, { name: 'earth' });

    var doc = (await find(db, { name: 'earth' }))[0];
    doc.saveHookCount.should.equal(1);

    doc.color = 'blue';
    await saveDocs(db, doc);

    doc = (await find(db, { name: 'earth' }))[0];
    doc.saveHookCount.should.equal(2);
    doc.color.should.equal('blue');

    await updateDocs(db, { name: 'earth' }, { $set: { planet: 'Earth' } });

    doc = (await find(db, { planet: 'Earth' }))[0];
    doc.saveHookCount.should.equal(3);
  });

  it('persists insert hook mutations before persistent insert, save(new), and upsert writes', async function () {
    var db = new Model('persistentIndexesInsertHook', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    db.on('insert', function (doc) {
      doc.fromInsertHook = true;
    });

    await db._awaitReady();
    await insert(db, { name: 'earth' });
    await saveDocs(db, { name: 'mars' });
    await updateDocs(db, { name: 'venus' }, { $set: { name: 'venus' } }, { upsert: true });

    var earth = (await find(db, { name: 'earth' }))[0];
    var mars = (await find(db, { name: 'mars' }))[0];
    var venus = (await find(db, { name: 'venus' }))[0];

    earth.fromInsertHook.should.equal(true);
    mars.fromInsertHook.should.equal(true);
    venus.fromInsertHook.should.equal(true);
  });

  it('stops persistent single-match updates after the first matching batch instead of reading every candidate doc', async function () {
    var db = new Model('persistentIndexesSingleMatchUpdateReadAhead', {}, {
      filename: testDb,
      persistentIndexes: true,
      autoIndexing: false
    });
    var docs = [];
    var totalDocs = 80;
    var originalGet;
    var getCalls = 0;
    var inFlight = 0;
    var maxInFlight = 0;
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'stage' });

    for (var i = 0; i < totalDocs; i += 1) {
      docs.push({
        name: 'doc-' + i,
        stage: i,
        flag: i === 0
      });
    }

    await insert(db, docs);
    await find(db, { stage: { $gte: 0 } });

    originalGet = db.store.get.bind(db.store);
    db.store.get = function (key, callback) {
      getCalls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);

      setTimeout(function () {
        originalGet(key, function (err, value) {
          inFlight -= 1;
          callback(err, value);
        });
      }, 2);
    };

    try {
      var result = await updateDocs(db, { stage: { $gte: 0 }, flag: true }, { $set: { touched: true } });
      result.count.should.equal(1);
      result.doc.name.should.equal('doc-0');
    } finally {
      db.store.get = originalGet;
    }

    assert.isAbove(maxInFlight, 1);
    assert.isBelow(getCalls, totalDocs);

    var updated = await find(db, { touched: true });
    updated.should.have.length(1);
    updated[0].name.should.equal('doc-0');
  });

  it('checks existing docs concurrently during persistent batch save', async function () {
    var db = new Model('persistentIndexesBatchSaveConcurrency', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    var originalGet;
    var getCalls = 0;
    var inFlight = 0;
    var maxInFlight = 0;
    var inserted;
    openDbs.push(db);

    await db._awaitReady();
    inserted = await insert(db, [
      { name: 'doc-0' },
      { name: 'doc-1' },
      { name: 'doc-2' },
      { name: 'doc-3' },
      { name: 'doc-4' },
      { name: 'doc-5' },
      { name: 'doc-6' },
      { name: 'doc-7' }
    ]);

    originalGet = db.store.get.bind(db.store);
    db.store.get = function (key, callback) {
      getCalls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);

      setTimeout(function () {
        originalGet(key, function (err, value) {
          inFlight -= 1;
          callback(err, value);
        });
      }, 2);
    };

    try {
      await saveDocs(db, inserted.map(function (doc, index) {
        return {
          _id: doc._id,
          name: doc.name,
          color: 'c' + index
        };
      }));
    } finally {
      db.store.get = originalGet;
    }

    getCalls.should.equal(inserted.length);
    assert.isAbove(maxInFlight, 1);

    var saved = await find(db, {});
    saved.should.have.length(inserted.length);
    saved.every(function (doc) { return typeof doc.color === 'string'; }).should.equal(true);
  });

  it('does not fire insert/save hooks for persistent writes that fail unique validation', async function () {
    var db = new Model('persistentIndexesFailedWriteHooks', {}, { filename: testDb, persistentIndexes: true });
    var insertCount = 0;
    var saveCount = 0;
    var baselineInsertCount;
    var baselineSaveCount;
    var err;
    openDbs.push(db);

    db.on('insert', function () {
      insertCount += 1;
    });

    db.on('save', function () {
      saveCount += 1;
    });

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'email', unique: true });
    await insert(db, [
      { name: 'earth', email: 'earth@example.com' },
      { name: 'mars', email: 'mars@example.com' }
    ]);

    baselineInsertCount = insertCount;
    baselineSaveCount = saveCount;

    err = null;
    try {
      await insert(db, { name: 'earth-dup', email: 'earth@example.com' });
    } catch (error) {
      err = error;
    }
    should.exist(err);
    err.errorType.should.equal('uniqueViolated');
    insertCount.should.equal(baselineInsertCount);
    saveCount.should.equal(baselineSaveCount);

    err = null;
    try {
      await saveDocs(db, { name: 'save-dup', email: 'earth@example.com' });
    } catch (error) {
      err = error;
    }
    should.exist(err);
    err.errorType.should.equal('uniqueViolated');
    insertCount.should.equal(baselineInsertCount);
    saveCount.should.equal(baselineSaveCount);

    err = null;
    try {
      await updateDocs(db, { name: 'mars' }, { $set: { email: 'earth@example.com' } });
    } catch (error) {
      err = error;
    }
    should.exist(err);
    err.errorType.should.equal('uniqueViolated');
    insertCount.should.equal(baselineInsertCount);
    saveCount.should.equal(baselineSaveCount);
  });

  it('falls back to document distinct when persistent autoIndexing is disabled and the field has no index', async function () {
    var db = new Model('persistentIndexesDistinctFallbackSeed', {}, {
      filename: testDb,
      persistentIndexes: true,
      autoIndexing: false
    });
    var values;
    var byValue = {};
    openDbs.push(db);

    await db._awaitReady();
    await insert(db, [
      { planet: 'Earth' },
      { planet: 'Mars' },
      { planet: 'Earth' }
    ]);
    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesDistinctFallbackReopen', {}, {
      filename: testDb,
      persistentIndexes: true,
      autoIndexing: false
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    values = await distinctValues(reopened, 'planet', {});
    values.forEach(function (entry) {
      byValue[entry.value] = entry.count;
    });

    assert.deepEqual(byValue, {
      Earth: 2,
      Mars: 1
    });
  });

  it('matches multi-key distinct semantics when document fallback is used', async function () {
    var db = new Model('persistentIndexesDistinctMultikeyFallbackSeed', {}, {
      filename: testDb,
      persistentIndexes: true,
      autoIndexing: false
    });
    var values;
    var byValue = {};
    openDbs.push(db);

    await db._awaitReady();
    await insert(db, [
      { tags: ['a', 'b'] },
      { tags: ['a'] }
    ]);
    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesDistinctMultikeyFallbackReopen', {}, {
      filename: testDb,
      persistentIndexes: true,
      autoIndexing: false
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    values = await distinctValues(reopened, 'tags', {});
    values.forEach(function (entry) {
      byValue[entry.value] = entry.count;
    });

    assert.deepEqual(byValue, {
      a: 2,
      b: 1
    });
  });

  it('does not load _id on cold persistent queries when autoIndexing is disabled but an explicit index can seed the result', async function () {
    var db = new Model('persistentIndexesExplicitQueryNoIdWarmup', {}, {
      filename: testDb,
      persistentIndexes: true,
      autoIndexing: false
    });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Mars' });

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesExplicitQueryNoIdWarmup', {}, {
      filename: testDb,
      persistentIndexes: true,
      autoIndexing: false
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    reopened.indexes._id.ready.should.equal(false);
    reopened.indexes.planet.ready.should.equal(false);

    var docs = await find(reopened, { planet: 'Mars' });

    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
    reopened.indexes.planet.ready.should.equal(true);
    reopened.indexes._id.ready.should.equal(false);
  });

  it('loads _id for cold negative-only queries so $ne and $not do not fail', async function () {
    var db = new Model('persistentIndexesNegativeOnlyQueries', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Earth' });

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesNegativeOnlyQueries', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    reopened.indexes._id.ready.should.equal(false);
    reopened.indexes.planet.ready.should.equal(false);

    var notMars = await find(reopened, { planet: { $ne: 'Mars' } });

    notMars.should.have.length(1);
    notMars[0].planet.should.equal('Earth');
    reopened.indexes._id.ready.should.equal(true);
    reopened.indexes.planet.ready.should.equal(true);

    await closeDb(reopened);
    openDbs.pop();

    var reopenedAgain = new Model('persistentIndexesNegativeOnlyQueries', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    openDbs.push(reopenedAgain);
    await reopenedAgain._awaitReady();

    reopenedAgain.indexes._id.ready.should.equal(false);

    var notQuery = await find(reopenedAgain, { $not: { planet: 'Mars' } });

    notQuery.should.have.length(1);
    notQuery[0].planet.should.equal('Earth');
    reopenedAgain.indexes._id.ready.should.equal(true);
  });

  it('does not silently turn cold negative-only remove queries into zero matches', async function () {
    var db = new Model('persistentIndexesNegativeOnlyRemove', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Earth' });

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesNegativeOnlyRemove', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    reopened.indexes._id.ready.should.equal(false);

    var removed = await removeDocs(reopened, { planet: { $ne: 'Mars' } }, { multi: true });

    removed.should.equal(1);
    reopened.indexes._id.ready.should.equal(true);

    var docs = await find(reopened, {});
    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
  });

  it('applies indexed excludes to seeded result sets for find and remove', async function () {
    var db = new Model('persistentIndexesSeededExcludeQueries', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'stage' });
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [
      { name: 'earth', stage: 'normal', planet: 'Earth' },
      { name: 'mars', stage: 'normal', planet: 'Mars' },
      { name: 'venus', stage: 'draft', planet: 'Venus' }
    ]);
    await find(db, { stage: 'normal' });
    await find(db, { planet: 'Mars' });

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesSeededExcludeQueries', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    reopened.indexes.stage.ready.should.equal(false);
    reopened.indexes.planet.ready.should.equal(false);

    var docs = await find(reopened, { stage: 'normal', planet: { $ne: 'Mars' } });

    docs.should.have.length(1);
    docs[0].name.should.equal('earth');

    await closeDb(reopened);
    openDbs.pop();

    var reopenedAgain = new Model('persistentIndexesSeededExcludeQueries', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    openDbs.push(reopenedAgain);
    await reopenedAgain._awaitReady();

    reopenedAgain.indexes.stage.ready.should.equal(false);
    reopenedAgain.indexes.planet.ready.should.equal(false);

    var removed = await removeDocs(reopenedAgain, { stage: 'normal', planet: { $ne: 'Mars' } }, { multi: true });

    removed.should.equal(1);

    var remaining = await find(reopenedAgain, {});
    remaining.map(function (doc) { return doc.planet; }).sort().should.deep.equal(['Mars', 'Venus']);
  });

  it('does not treat partially indexed $not subqueries as exact excludes', async function () {
    var db = new Model('persistentIndexesSeededNotCandidateQueries', {}, {
      filename: testDb,
      persistentIndexes: true,
      autoIndexing: false
    });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'stage' });
    await insert(db, [
      { name: 'earth', stage: 'normal', planet: 'Earth' },
      { name: 'mars', stage: 'normal', planet: 'Mars' },
      { name: 'venus', stage: 'draft', planet: 'Venus' }
    ]);
    await find(db, { stage: 'normal' });

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesSeededNotCandidateQueries', {}, {
      filename: testDb,
      persistentIndexes: true,
      autoIndexing: false
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    reopened.indexes.stage.ready.should.equal(false);
    should.not.exist(reopened.indexes.planet);

    var docs = await find(reopened, { stage: 'normal', $not: { planet: 'Mars' } });

    docs.should.have.length(1);
    docs[0].name.should.equal('earth');

    await closeDb(reopened);
    openDbs.pop();

    var reopenedAgain = new Model('persistentIndexesSeededNotCandidateQueries', {}, {
      filename: testDb,
      persistentIndexes: true,
      autoIndexing: false
    });
    openDbs.push(reopenedAgain);
    await reopenedAgain._awaitReady();

    var removed = await removeDocs(reopenedAgain, { stage: 'normal', $not: { planet: 'Mars' } }, { multi: true });

    removed.should.equal(1);

    var remaining = await find(reopenedAgain, {});
    remaining.map(function (doc) { return doc.planet; }).sort().should.deep.equal(['Mars', 'Venus']);
  });

  it('keeps nested negative logical branches correct on cold persistent find and remove', async function () {
    var db = new Model('persistentIndexesNestedNegativeLogicalBranch', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    var query = {
      $and: [
        { a: 1 },
        {
          $or: [
            { $not: { c: 3 } },
            { b: 2 }
          ]
        }
      ]
    };
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'a' });
    await ensureIndex(db, { fieldName: 'b' });
    await ensureIndex(db, { fieldName: 'c' });
    await insert(db, [
      { name: 'd1', a: 1, c: 1 },
      { name: 'd2', a: 1, b: 2, c: 3 },
      { name: 'd3', a: 1, c: 3 },
      { name: 'd4', a: 2, b: 2, c: 1 }
    ]);

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesNestedNegativeLogicalBranch', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    reopened.indexes._id.ready.should.equal(false);

    var docs = await find(reopened, query);
    docs.should.have.length(2);
    docs.map(function (doc) { return doc.name; }).sort().should.deep.equal(['d1', 'd2']);
    reopened.indexes._id.ready.should.equal(true);

    await closeDb(reopened);
    openDbs.pop();

    var reopenedAgain = new Model('persistentIndexesNestedNegativeLogicalBranch', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    openDbs.push(reopenedAgain);
    await reopenedAgain._awaitReady();

    var removed = await removeDocs(reopenedAgain, query, { multi: true });
    removed.should.equal(2);

    var remaining = await find(reopenedAgain, {});
    remaining.should.have.length(2);
    remaining.map(function (doc) { return doc.name; }).sort().should.deep.equal(['d3', 'd4']);
  });

  it('does not load _id for sorted $and queries whose empty branches are no-ops', async function () {
    var db = new Model('persistentIndexesLogicalEmptyBranch', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'stage' });
    await ensureIndex(db, { fieldName: 'createdAt' });
    await insert(db, [
      { stage: 'normal', createdAt: 1, name: 'first' },
      { stage: 'normal', createdAt: 2, name: 'second' }
    ]);

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesLogicalEmptyBranch', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    reopened.indexes._id.ready.should.equal(false);

    var docs = await findSorted(
      reopened,
      {
        $and: [
          {},
          {
            $or: [
              { stage: { $in: ['normal'] } }
            ]
          }
        ]
      },
      { createdAt: -1 }
    );

    docs.should.have.length(2);
    docs[0].name.should.equal('second');
    docs[1].name.should.equal('first');
    reopened.indexes._id.ready.should.equal(false);
  });

  it('uses the sort index for empty sorted fetchCount queries without loading _id', async function () {
    var db = new Model('persistentIndexesSortedEmptyQuery', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'createdAt' });
    await insert(db, [
      { createdAt: 1, name: 'first' },
      { createdAt: 2, name: 'second' },
      { createdAt: 3, name: 'third' }
    ]);

    await findSorted(db, {}, { createdAt: -1 });
    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesSortedEmptyQuery', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    reopened.indexes._id.ready.should.equal(false);
    reopened.indexes.createdAt.ready.should.equal(false);

    var result = await findSortedWithCount(reopened, {}, { createdAt: -1 }, 2);

    result.count.should.equal(3);
    result.docs.should.have.length(2);
    result.docs[0].name.should.equal('third');
    result.docs[1].name.should.equal('second');
    reopened.indexes._id.ready.should.equal(false);
    reopened.indexes.createdAt.ready.should.equal(true);
  });

  it('loads _id for empty queries sorted by a sparse persistent index', async function () {
    var db = new Model('persistentIndexesSparseEmptySort', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'rank', sparse: true });
    await insert(db, [
      { name: 'missing-rank' },
      { name: 'ranked', rank: 1 }
    ]);

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesSparseEmptySort', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    reopened.indexes._id.ready.should.equal(false);
    reopened.indexes.rank.ready.should.equal(false);

    var docs = await findSorted(reopened, {}, { rank: 1 });

    docs.should.have.length(2);
    docs.map(function (doc) { return doc.name; }).sort().should.deep.equal(['missing-rank', 'ranked']);
    reopened.indexes._id.ready.should.equal(true);
    reopened.indexes.rank.ready.should.equal(true);
  });

  it('does not walk every node for high-cardinality ordered fetchCount queries when total count is known', async function () {
    var db = new Model('persistentIndexesSortedCountFastPath', {}, { filename: testDb, persistentIndexes: true });
    var originalVisitIndexNodes = Cursor.visitIndexNodes;
    var visitedNodes = 0;
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: '_time' });

    var docsToInsert = [];
    for (var i = 0; i < 256; i += 1) {
      docsToInsert.push({ _time: i, name: 'doc-' + i });
    }
    await insert(db, docsToInsert);
    await findSortedWithCount(db, {}, { _time: -1 }, 5);

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesSortedCountFastPath', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    Cursor.visitIndexNodes = function (index, descending, iterator) {
      if (index && index.fieldName === '_time') {
        return originalVisitIndexNodes(index, descending, function (node) {
          visitedNodes += 1;
          return iterator(node);
        });
      }
      return originalVisitIndexNodes(index, descending, iterator);
    };

    try {
      var result = await findSortedWithCount(reopened, {}, { _time: -1 }, 5);
      result.count.should.equal(256);
      result.docs.should.have.length(5);
      result.docs[0].name.should.equal('doc-255');
      result.docs[4].name.should.equal('doc-251');
      reopened.indexes._id.ready.should.equal(false);
      reopened.indexes._time.ready.should.equal(true);
      assert.isBelow(visitedNodes, 32);
    } finally {
      Cursor.visitIndexNodes = originalVisitIndexNodes;
    }
  });

  it('does not overcount ordered fetchCount queries on multi-key indexes with exclusions', async function () {
    var db = new Model('persistentIndexesMultiKeyFetchCount', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'tags' });
    await insert(db, [
      { name: 'a', tags: ['x', 'y'] },
      { name: 'b', tags: ['z'] }
    ]);

    var result = await findSortedWithCount(db, { tags: { $nin: ['x'] } }, { tags: 1 });

    result.count.should.equal(1);
    result.docs.should.have.length(1);
    result.docs[0].name.should.equal('b');
  });

  it('keeps a cold persisted index in sync when writes happen before any query loads it', async function () {
    var db = new Model('persistentIndexesColdWrite', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Mars' });

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesColdWrite', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    should.exist(reopened.indexes.planet);
    reopened.indexes.planet.ready.should.equal(false);

    await insert(reopened, { planet: 'Jupiter' });
    reopened.indexes.planet.ready.should.equal(false);

    await closeDb(reopened);
    openDbs.pop();

    var reopenedAgain = new Model('persistentIndexesColdWrite', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopenedAgain);
    await reopenedAgain._awaitReady();

    var buildCount = 0;
    reopenedAgain.on('indexesBuild', function () {
      buildCount += 1;
    });

    var docs = await find(reopenedAgain, { planet: 'Jupiter' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Jupiter');
    buildCount.should.equal(0);
  });

  it('preserves cold persistent index docCount metadata across writes before first load', async function () {
    var db = new Model('persistentIndexesColdWriteDocCount', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'createdAt' });
    await insert(db, [
      { name: 'one', createdAt: 1 },
      { name: 'two', createdAt: 2 }
    ]);
    await find(db, { createdAt: 2 });

    db.indexStore.getCatalog('createdAt').docCount.should.equal(2);

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesColdWriteDocCount', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    reopened.indexes.createdAt.ready.should.equal(false);

    await insert(reopened, { name: 'three', createdAt: 3 });

    reopened.indexes.createdAt.ready.should.equal(false);
    reopened.indexStore.getCatalog('createdAt').docCount.should.equal(3);

    var result = await findSortedWithCount(reopened, {}, { createdAt: 1 });

    result.docs.should.have.length(3);
    result.count.should.equal(3);
    result.docs.map(function (doc) { return doc.name; }).should.deep.equal(['one', 'two', 'three']);
  });

  it('preserves cold persistent multi-key metadata across writes before first load', async function () {
    var db = new Model('persistentIndexesColdWriteMultiEntry', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'tags' });
    await insert(db, [
      { name: 'a', tags: ['a'] },
      { name: 'b', tags: ['z'] }
    ]);
    await find(db, { tags: 'a' });

    db.indexStore.getCatalog('tags').hasMultipleEntriesPerDoc.should.equal(false);

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesColdWriteMultiEntry', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    reopened.indexes.tags.ready.should.equal(false);

    await insert(reopened, { name: 'c', tags: ['x', 'y'] });

    reopened.indexes.tags.ready.should.equal(false);
    reopened.indexStore.getCatalog('tags').docCount.should.equal(4);
    reopened.indexStore.getCatalog('tags').hasMultipleEntriesPerDoc.should.equal(true);

    var result = await findSortedWithCount(reopened, { tags: { $nin: ['x'] } }, { tags: 1 });

    result.docs.should.have.length(2);
    result.count.should.equal(2);
    result.docs.map(function (doc) { return doc.name; }).should.deep.equal(['a', 'b']);
  });

  it('clears persistent multi-key metadata after removing the last multi-entry document', async function () {
    var db = new Model('persistentIndexesClearMultiEntryMetadata', {}, { filename: testDb, persistentIndexes: true });
    var inserted;
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'tags' });
    inserted = await insert(db, [
      { name: 'multi', tags: ['x', 'y'] },
      { name: 'single', tags: ['z'] }
    ]);
    await find(db, { tags: 'x' });

    db.indexStore.getCatalog('tags').multiEntryDocCount.should.equal(1);
    db.indexStore.getCatalog('tags').hasMultipleEntriesPerDoc.should.equal(true);

    await removeDocs(db, { _id: inserted[0]._id }, {});

    db.indexes.tags.getMultiEntryDocCount().should.equal(0);
    db.indexStore.getCatalog('tags').multiEntryDocCount.should.equal(0);
    db.indexStore.getCatalog('tags').hasMultipleEntriesPerDoc.should.equal(false);

    var result = await findSortedWithCount(db, { tags: { $nin: ['missing'] } }, { tags: 1 });

    result.count.should.equal(1);
    result.docs.should.have.length(1);
    result.docs[0].name.should.equal('single');
  });

  it('keeps cleared multi-key metadata false across cold writes before first load', async function () {
    var db = new Model('persistentIndexesColdWriteAfterMultiEntryRemoval', {}, { filename: testDb, persistentIndexes: true });
    var inserted;
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'tags' });
    inserted = await insert(db, [
      { name: 'multi', tags: ['x', 'y'] },
      { name: 'single', tags: ['z'] }
    ]);
    await find(db, { tags: 'x' });
    await removeDocs(db, { _id: inserted[0]._id }, {});

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesColdWriteAfterMultiEntryRemoval', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    reopened.indexes.tags.ready.should.equal(false);
    reopened.indexStore.getCatalog('tags').multiEntryDocCount.should.equal(0);
    reopened.indexStore.getCatalog('tags').hasMultipleEntriesPerDoc.should.equal(false);

    await insert(reopened, { name: 'later', tags: ['q'] });

    reopened.indexes.tags.ready.should.equal(false);
    reopened.indexStore.getCatalog('tags').docCount.should.equal(2);
    reopened.indexStore.getCatalog('tags').multiEntryDocCount.should.equal(0);
    reopened.indexStore.getCatalog('tags').hasMultipleEntriesPerDoc.should.equal(false);

    var result = await findSortedWithCount(reopened, { tags: { $nin: ['missing'] } }, { tags: 1 });

    result.count.should.equal(2);
    result.docs.should.have.length(2);
    result.docs.map(function (doc) { return doc.name; }).should.deep.equal(['later', 'single']);
  });

  it('flushes dirty ready indexes on close before the debounce timer fires', async function () {
    var db = new Model('persistentIndexImagesCloseFlush', {}, {
      filename: testDb,
      persistentIndexes: true,
      persistentIndexImageFlushDebounceMs: 10000,
      persistentIndexImageFlushMaxWaitMs: 20000
    });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Mars' });

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexImagesCloseFlush', {}, {
      filename: testDb,
      persistentIndexes: true,
      persistentIndexImageFlushDebounceMs: 10000,
      persistentIndexImageFlushMaxWaitMs: 20000
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    await find(reopened, { planet: 'Mars' });
    await insert(reopened, { planet: 'Jupiter' });

    var updatedCatalog = reopened.indexStore.getCatalog('planet');
    var pendingImageFile = getImageFile('planet', updatedCatalog);

    assert.isFalse(fs.existsSync(pendingImageFile));

    await reopened.close();
    openDbs.pop();

    assert.isTrue(fs.existsSync(pendingImageFile));
  });

  it('does not let an older async image flush delete a newer snapshot image', async function () {
    var db = new Model('persistentIndexImagesOutOfOrder', {}, {
      filename: testDb,
      persistentIndexes: true,
      persistentIndexImageFlushDebounceMs: 10000,
      persistentIndexImageFlushMaxWaitMs: 20000
    });
    var originalWriteImageEntriesFromIndexStore;
    var releaseBlockedWrite;
    var writeStarted;

    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Mars' });
    await insert(db, { planet: 'Jupiter' });

    var staleCatalog = db.indexStore.getCatalog('planet');
    var staleRevision = staleCatalog.revision || 0;
    var staleSnapshot = staleCatalog.activeSnapshot;
    var writeStartedResolve;
    var blockedWrite = new Promise(function (resolve) {
      releaseBlockedWrite = resolve;
    });
    writeStarted = new Promise(function (resolve) {
      writeStartedResolve = resolve;
    });

    originalWriteImageEntriesFromIndexStore = db.indexImageStore.writeImageEntriesFromIndexStore.bind(db.indexImageStore);
    db.indexImageStore.writeImageEntriesFromIndexStore = async function (index, catalog, indexStore) {
      if (index.fieldName === 'planet'
        && catalog.activeSnapshot === staleSnapshot
        && (catalog.revision || 0) === staleRevision) {
        writeStartedResolve();
        await blockedWrite;
      }

      return originalWriteImageEntriesFromIndexStore(index, catalog, indexStore);
    };

    try {
      var staleFlush = db._flushDirtyIndexImages(['planet']);
      await writeStarted;

      await db._runExclusive(function () {
        return db._buildPersistentIndexSnapshot(db.indexes.planet, true);
      });

      var currentCatalog = db.indexStore.getCatalog('planet');
      var currentImageFile = getImageFile('planet', currentCatalog);

      assert.isTrue(fs.existsSync(currentImageFile));

      releaseBlockedWrite();
      await staleFlush;

      assert.isTrue(fs.existsSync(currentImageFile));
    } finally {
      db.indexImageStore.writeImageEntriesFromIndexStore = originalWriteImageEntriesFromIndexStore;
      if (releaseBlockedWrite) releaseBlockedWrite();
    }
  });

  it('builds and persists a unique index before ensureIndex resolves', async function () {
    var db = new Model('persistentIndexesUniqueReady', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await insert(db, [{ email: 'earth@example.com' }, { email: 'mars@example.com' }]);
    await ensureIndex(db, { fieldName: 'email', unique: true });

    should.exist(db.indexes.email);
    db.indexes.email.ready.should.equal(false);
    var catalog = db.indexStore.getCatalog('email');
    should.exist(catalog);
    catalog.state.should.equal('ready');

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesUniqueReady', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    var buildCount = 0;
    reopened.on('indexesBuild', function () {
      buildCount += 1;
    });

    var docs = await find(reopened, { email: 'mars@example.com' });
    docs.should.have.length(1);
    docs[0].email.should.equal('mars@example.com');
    buildCount.should.equal(0);
  });

  it('does not serialize an empty unique index image with a ghost undefined key', async function () {
    var db = new Model('persistentIndexesEmptyUniqueImage', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'email', unique: true });
    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesEmptyUniqueImage', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    await insert(reopened, { name: 'first-without-email' });

    var err;
    try {
      await insert(reopened, { name: 'second-without-email' });
    } catch (error) {
      err = error;
    }

    var docs = await find(reopened, {});
    docs.should.have.length(1);
    docs[0].name.should.equal('first-without-email');
    should.exist(err);
    err.errorType.should.equal('uniqueViolated');
  });

  it('does not let autoLoad catalog sync overwrite a pending ensureIndex option upgrade', async function () {
    var seed = new Model('persistentIndexesPendingEnsureIndexUpgradeSeed', {}, {
      filename: testDb,
      persistentIndexes: true
    });
    var originalOpen = IndexStore.prototype.open;
    var releaseOpen;
    var openGate = new Promise(function (resolve) {
      releaseOpen = resolve;
    });
    openDbs.push(seed);

    await seed._awaitReady();
    await insert(seed, [{ email: 'earth@example.com' }, { email: 'mars@example.com' }]);
    await ensureIndex(seed, { fieldName: 'email' });
    await closeDb(seed);
    openDbs.pop();

    IndexStore.prototype.open = async function () {
      var opened = await originalOpen.apply(this, arguments);
      if (this.filename === path.resolve(testIdxDb)) {
        await openGate;
      }
      return opened;
    };

    try {
      var reopened = new Model('persistentIndexesPendingEnsureIndexUpgradeReopen', {}, {
        filename: testDb,
        persistentIndexes: true
      });
      openDbs.push(reopened);

      var upgradePromise = reopened.ensureIndex({ fieldName: 'email', unique: true });

      should.exist(reopened.indexes.email);
      reopened.indexes.email.unique.should.equal(true);

      releaseOpen();
      await upgradePromise;
      await reopened._awaitReady();

      reopened.indexes.email.unique.should.equal(true);
      reopened.indexStore.getCatalog('email').unique.should.equal(true);

      var err;
      try {
        await insert(reopened, [{ email: 'earth@example.com' }]);
      } catch (error) {
        err = error;
      }

      should.exist(err);
      err.errorType.should.equal('uniqueViolated');
    } finally {
      IndexStore.prototype.open = originalOpen;
      if (releaseOpen) releaseOpen();
    }
  });

  it('rebuilds an existing persistent index when ensureIndex changes unique options', async function () {
    var db = new Model('persistentIndexesUniqueUpgrade', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await insert(db, [{ email: 'earth@example.com' }, { email: 'mars@example.com' }]);
    await ensureIndex(db, { fieldName: 'email' });
    await find(db, { email: 'earth@example.com' });

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesUniqueUpgrade', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    await ensureIndex(reopened, { fieldName: 'email', unique: true });

    should.exist(reopened.indexStore.getCatalog('email'));
    reopened.indexStore.getCatalog('email').unique.should.equal(true);
    reopened.indexStore.getCatalog('email').state.should.equal('ready');

    var err;
    try {
      await insert(reopened, [{ email: 'earth@example.com' }]);
    } catch (error) {
      err = error;
    }

    should.exist(err);
    err.errorType.should.equal('uniqueViolated');
  });

  it('rejects ensureIndex(unique) immediately when existing data violates uniqueness', async function () {
    var db = new Model('persistentIndexesUniqueViolation', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await insert(db, [{ email: 'dup@example.com' }, { email: 'dup@example.com' }]);

    var err;
    try {
      await ensureIndex(db, { fieldName: 'email', unique: true });
    } catch (error) {
      err = error;
    }

    should.exist(err);
    err.errorType.should.equal('uniqueViolated');
    assert.isUndefined(db.indexes.email);
    assert.isUndefined(db.indexStore.getCatalog('email'));
  });

  it('rebuilds stale persistent catalogs even when the in-memory index is already ready', async function () {
    var db = new Model('persistentIndexesRepairStaleReadyCatalog', {}, { filename: testDb, persistentIndexes: true });
    var buildCount = 0;
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Mars' });

    db.indexes.planet.ready.should.equal(true);
    db.on('indexesBuild', function () {
      buildCount += 1;
    });

    await db.indexStore.markStale(['planet']);
    db.indexStore.getCatalog('planet').state.should.equal('stale');

    await buildIndexes(db);

    db.indexStore.getCatalog('planet').state.should.equal('ready');
    assert.isAtLeast(buildCount, 1);

    var docs = await find(db, { planet: 'Mars' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
  });

  it('marks journaled indexes stale and rebuilds them instead of using a dirty snapshot', async function () {
    var db = new Model('persistentIndexesRecovery', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    var docs = await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    var marsId = docs[1]._id;
    await find(db, { planet: 'Mars' });

    await closeDb(db);
    openDbs.pop();

    var indexDb = new Level(testIdxDb, { valueEncoding: 'json' });
    await indexDb.open();
    var catalog = await indexDb.get('catalog!planet');
    var entryKey = 'entry!'
      + encoding.encodeDocId('planet')
      + '!'
      + catalog.activeSnapshot
      + '!'
      + encoding.encodeIndexValue('Mars')
      + '!'
      + encoding.encodeDocId(marsId);

    await indexDb.del(entryKey);
    await indexDb.put('journal!manual', {
      txId: 'manual',
      fields: ['planet'],
      createdAt: Date.now()
    });
    await indexDb.close();

    var recovered = new Model('persistentIndexesRecovery', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(recovered);
    await recovered._awaitReady();

    var buildCount = 0;
    recovered.on('indexesBuild', function () {
      buildCount += 1;
    });

    var recoveredDocs = await find(recovered, { planet: 'Mars' });
    recoveredDocs.should.have.length(1);
    recoveredDocs[0].planet.should.equal('Mars');
    assert.isAtLeast(buildCount, 1);
  });

  it('rebuilds persisted indexes on reload so out-of-band store writes become visible', async function () {
    var db = new Model('persistentIndexesReload', {}, { filename: testDb, persistentIndexes: true });
    var buildCount = 0;
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Earth' });

    var initialCatalog = db.indexStore.getCatalog('planet');
    should.exist(initialCatalog);
    initialCatalog.state.should.equal('ready');
    db.on('indexesBuild', function () {
      buildCount += 1;
    });

    var directDoc = new db({ _id: 'direct-jupiter', planet: 'Jupiter' });
    await db.store.put(directDoc._id, directDoc.serialize());

    await reload(db);

    db.indexes.planet.ready.should.equal(true);
    db.indexStore.getCatalog('planet').state.should.equal('ready');
    assert.isAtLeast(buildCount, 1);

    var docs = await find(db, { planet: 'Jupiter' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Jupiter');
  });

  it('keeps the journal when sidecar mutation and stale marking both fail so reopen can rebuild safely', async function () {
    var db = new Model('persistentIndexesJournalRetainedOnStaleFailure', {}, { filename: testDb, persistentIndexes: true });
    var originalApplyMutations;
    var originalMarkStale;
    var journalKeys;
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }]);
    await find(db, { planet: 'Earth' });

    originalApplyMutations = db.indexStore.applyMutations;
    originalMarkStale = db.indexStore.markStale;

    db.indexStore.applyMutations = async function () {
      throw new Error('applyMutations failed');
    };
    db.indexStore.markStale = async function () {
      throw new Error('markStale failed');
    };

    await insert(db, { planet: 'Venus' });

    journalKeys = await listJournalKeys(db.indexStore);
    journalKeys.should.have.length(1);

    db.indexStore.applyMutations = originalApplyMutations;
    db.indexStore.markStale = originalMarkStale;

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesJournalRetainedOnStaleFailure', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(reopened);
    await reopened._awaitReady();

    var buildCount = 0;
    reopened.on('indexesBuild', function () {
      buildCount += 1;
    });

    var docs = await find(reopened, { planet: 'Venus' });

    docs.should.have.length(1);
    docs[0].planet.should.equal('Venus');
    assert.isAtLeast(buildCount, 1);
  });

  it('does not trust a ready sidecar snapshot again in the same process after mutation and stale marking both fail', async function () {
    var db = new Model('persistentIndexesSameProcessStaleSidecar', {}, { filename: testDb, persistentIndexes: true });
    var originalApplyMutations;
    var originalMarkStale;
    var buildCount = 0;
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }]);
    await find(db, { planet: 'Earth' });

    originalApplyMutations = db.indexStore.applyMutations;
    originalMarkStale = db.indexStore.markStale;

    db.indexStore.applyMutations = async function () {
      throw new Error('applyMutations failed');
    };
    db.indexStore.markStale = async function () {
      throw new Error('markStale failed');
    };

    await insert(db, { planet: 'Venus' });

    db.indexStore.applyMutations = originalApplyMutations;
    db.indexStore.markStale = originalMarkStale;

    db.indexes.planet.reset();
    db.on('indexesBuild', function () {
      buildCount += 1;
    });

    var docs = await find(db, { planet: 'Venus' });

    docs.should.have.length(1);
    docs[0].planet.should.equal('Venus');
    assert.isAtLeast(buildCount, 1);
  });

  it('persists removeIndex so the deleted index does not come back after reopen', async function () {
    var db = new Model('persistentIndexesRemove', {}, { filename: testDb, persistentIndexes: true, autoIndexing: false });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'planet' });
    await insert(db, [{ planet: 'Earth' }, { planet: 'Mars' }]);
    await find(db, { planet: 'Earth' });

    should.exist(db.indexStore.getCatalog('planet'));
    await removeIndex(db, 'planet');
    assert.isUndefined(db.indexes.planet);
    assert.isUndefined(db.indexStore.getCatalog('planet'));

    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesRemove', {}, { filename: testDb, persistentIndexes: true, autoIndexing: false });
    openDbs.push(reopened);
    await reopened._awaitReady();

    assert.isUndefined(reopened.indexes.planet);
    assert.isUndefined(reopened.indexStore.getCatalog('planet'));

    var docs = await find(reopened, { planet: 'Mars' });
    docs.should.have.length(1);
    docs[0].planet.should.equal('Mars');
    assert.isUndefined(reopened.indexes.planet);
  });

  it('builds a cold explicit sort index on the first sorted query when persistent indexes are disabled', async function () {
    var db = new Model('persistentIndexesOptOutColdSortIndex', {}, {
      filename: testDb,
      persistentIndexes: false
    });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'stage' });
    await insert(db, [
      { name: 'late', stage: 'normal', createdAt: 3 },
      { name: 'early', stage: 'normal', createdAt: 1 },
      { name: 'middle', stage: 'normal', createdAt: 2 }
    ]);

    await ensureIndex(db, { fieldName: 'createdAt' });
    db.indexes.createdAt.ready.should.equal(false);

    var docs = await findSortedLimited(db, { stage: 'normal' }, { createdAt: 1 }, 2);

    db.indexes.createdAt.ready.should.equal(true);
    docs.should.have.length(2);
    docs.map(function (doc) { return doc.name; }).should.deep.equal(['early', 'middle']);
  });

  it('builds both cold filter and sort indexes on the first sorted query when persistent indexes are disabled', async function () {
    var db = new Model('persistentIndexesOptOutColdFilterAndSortIndexes', {}, {
      filename: testDb,
      persistentIndexes: false
    });
    openDbs.push(db);

    await db._awaitReady();
    await insert(db, [
      { name: 'legacy-normal', _time: 1 },
      { name: 'explicit-normal', _data_stage: 'normal', _time: 3 },
      { name: 'draft', _data_stage: 'draft', _time: 2 }
    ]);

    var docs = await findSortedLimited(db, {
      $or: [
        { _data_stage: 'normal' },
        { _data_stage: { $exists: false } }
      ]
    }, { _time: -1 }, 2);

    should.exist(db.indexes._data_stage);
    should.exist(db.indexes._time);
    db.indexes._data_stage.ready.should.equal(true);
    db.indexes._time.ready.should.equal(true);
    docs.should.have.length(2);
    docs.map(function (doc) { return doc.name; }).should.deep.equal(['explicit-normal', 'legacy-normal']);
  });

  it('does not downgrade an opt-out unique index when cold auto-indexing re-ensures the field', async function () {
    var db = new Model('persistentIndexesOptOutUniquePreserved', {}, {
      filename: testDb,
      persistentIndexes: false
    });
    var err;
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'email', unique: true });
    db.indexes.email.unique.should.equal(true);
    db.indexes.email.ready.should.equal(true);

    await insert(db, [{ email: 'earth@example.com' }]);

    var docs = await find(db, { email: 'earth@example.com' });

    docs.should.have.length(1);
    db.indexes.email.unique.should.equal(true);
    db.indexes.email.ready.should.equal(true);

    try {
      await insert(db, [{ email: 'earth@example.com' }]);
    } catch (error) {
      err = error;
    }

    should.exist(err);
    err.errorType.should.equal('uniqueViolated');
  });

  it('rejects opt-out unique upgrades on duplicate data without leaving a partial index behind', async function () {
    var db = new Model('persistentIndexesOptOutUniqueUpgradeViolation', {}, {
      filename: testDb,
      persistentIndexes: false
    });
    var err;
    openDbs.push(db);

    await db._awaitReady();
    await insert(db, [
      { email: 'dup@example.com', name: 'earth' },
      { email: 'dup@example.com', name: 'mars' }
    ]);
    await ensureIndex(db, { fieldName: 'email' });
    await find(db, { email: 'dup@example.com' });

    db.indexes.email.unique.should.equal(false);
    db.indexes.email.ready.should.equal(true);

    try {
      await ensureIndex(db, { fieldName: 'email', unique: true });
    } catch (error) {
      err = error;
    }

    should.exist(err);
    err.errorType.should.equal('uniqueViolated');
    db.indexes.email.unique.should.equal(false);
    db.indexes.email.sparse.should.equal(false);
    db.indexes.email.ready.should.equal(true);
    db.indexes.email.getMatching('dup@example.com').should.have.length(2);

    var docs = await find(db, { email: 'dup@example.com' });
    docs.should.have.length(2);
  });

  it('does not drop matching documents when reordering filtered results with a sparse sort index', async function () {
    var db = new Model('persistentIndexesSparseSort', {}, { filename: testDb, persistentIndexes: true });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'name' });
    await ensureIndex(db, { fieldName: 'rank', sparse: true });
    await insert(db, [
      { name: 'alpha' },
      { name: 'beta', rank: 2 },
      { name: 'gamma', rank: 1 }
    ]);

    var docs = await findSorted(db, {
      name: { $in: ['alpha', 'beta'] }
    }, { rank: 1 });

    docs.should.have.length(2);
    docs.map(function (doc) { return doc.name; }).should.deep.equal(['alpha', 'beta']);
  });

  it('does not topK-truncate partially indexed sorted queries before document filtering', async function () {
    var db = new Model('persistentIndexesPartialSortTopK', {}, {
      filename: testDb,
      persistentIndexes: true,
      autoIndexing: false
    });
    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'stage' });
    await ensureIndex(db, { fieldName: 'createdAt' });
    await insert(db, [
      { name: 'filtered-out', stage: 'normal', createdAt: 2, flag: false },
      { name: 'kept', stage: 'normal', createdAt: 1, flag: true }
    ]);

    await find(db, { stage: 'normal' });
    await closeDb(db);
    openDbs.pop();

    var reopened = new Model('persistentIndexesPartialSortTopK', {}, {
      filename: testDb,
      persistentIndexes: true,
      autoIndexing: false
    });
    openDbs.push(reopened);
    await reopened._awaitReady();

    var docs = await findSortedLimited(reopened, {
      stage: 'normal',
      flag: true
    }, { createdAt: -1 }, 1);

    docs.should.have.length(1);
    docs[0].name.should.equal('kept');
  });

  it('stops early when top-k reordering uses a non-sparse sort index', async function () {
    var db = new Model('persistentIndexesSortTopKEarlyStop', {}, {
      filename: testDb,
      persistentIndexes: true,
      autoIndexing: false
    });
    var originalVisitIndexNodes = Cursor.visitIndexNodes;
    var visitedNodes = 0;
    var result;

    openDbs.push(db);

    await db._awaitReady();
    await ensureIndex(db, { fieldName: 'stage' });
    await ensureIndex(db, { fieldName: 'createdAt' });
    await insert(db, [
      { name: 'one', stage: 'normal', createdAt: 1 },
      { name: 'two', stage: 'normal', createdAt: 2 },
      { name: 'three', stage: 'normal', createdAt: 3 },
      { name: 'four', stage: 'normal', createdAt: 4 }
    ]);

    Cursor.visitIndexNodes = function (index, descending, iterator) {
      if (index && index.fieldName === 'createdAt') {
        return originalVisitIndexNodes(index, descending, function (node) {
          visitedNodes += 1;
          return iterator(node);
        });
      }

      return originalVisitIndexNodes(index, descending, iterator);
    };

    try {
      result = await findSortedWithCount(db, { stage: 'normal' }, { createdAt: -1 }, 2);
    } finally {
      Cursor.visitIndexNodes = originalVisitIndexNodes;
    }

    result.count.should.equal(4);
    result.docs.map(function (doc) { return doc.name; }).should.deep.equal(['four', 'three']);
    visitedNodes.should.be.below(db.indexes.createdAt.tree.tree.getNumberOfKeys());
  });
});
