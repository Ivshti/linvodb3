var document = require('./document')
  , schemas = require('./schemas')
  , async = require('async')
  , bagpipe = require('bagpipe')
  , Index = require('./indexes')
  , IndexStore = require('./index-store')
  , IndexImageStore = require('./index-image-store')
  , indexEncoding = require('./index-encoding')
  , util = require('./util')
  , path = require('path')
  , _ = require('es-toolkit/compat')
  , events = require('events')
  , Cursor = require('./cursor')
  , hat = require('hat');
const { Level } = require('level');
var stores = {}; // We have to keep those unique by filename because they're locked
var indexStores = {};
var indexImageStores = {};
var modelInstanceId = 0;

var LEVELUP_RETR_CONCURRENCY = 100; // We'll use that on a bagpipe instance regulating findById

function uniqFields(fields) {
  return (fields || []).filter(function (field, index, array) {
    return !!field && array.indexOf(field) === index;
  });
}

function persistentDebugEnabled() {
  return process && process.env && process.env.LINVODB3_DEBUG_PERSISTENT === '1';
}

function logPersistentDebug(model, event, details) {
  var payload = details || {};
  var line;

  if (!persistentDebugEnabled()) return;

  try {
    line = JSON.stringify({
      ts: new Date().toISOString(),
      event: event,
      model: model && model.filename,
      pid: process.pid,
      memory: process.memoryUsage ? {
        rss: process.memoryUsage().rss,
        heapUsed: process.memoryUsage().heapUsed,
        external: process.memoryUsage().external
      } : null,
      details: payload
    });
  } catch (err) {
    line = JSON.stringify({
      ts: new Date().toISOString(),
      event: event,
      model: model && model.filename,
      pid: process.pid,
      details: {
        loggingError: err && err.message,
        payload: String(payload)
      }
    });
  }

  console.error('[linvodb3-persistent]', line);
}

function createDuplicateInstanceError(resource, targetPath) {
  var err = new Error('linvodb3 does not support multiple open instances for the same ' + resource + ' path: ' + targetPath);
  err.errorType = 'multipleDatastoreInstancesNotSupported';
  err.resource = resource;
  err.path = targetPath;
  return err;
}

function isOwnerStillActive(ownerId) {
  return Object.keys(stores).some(function (key) {
    var store = stores[key];
    return store
      && store.__linvodbOwnerId === ownerId
      && store.status
      && store.status !== 'closed';
  }) || Object.keys(indexStores).some(function (key) {
    var store = indexStores[key];
    return store
      && store.__linvodbOwnerId === ownerId
      && store.status
      && store.status !== 'closed';
  });
}

function openExclusiveStore(ownerId, resolvedPath, filename, options) {
  var store = stores[resolvedPath];
  var openPromise;

  if (store && store.status === 'closing' && store.__linvodbClosing) {
    return store.__linvodbClosing.then(function () {
      if (stores[resolvedPath] === store) delete stores[resolvedPath];
      return openExclusiveStore(ownerId, resolvedPath, filename, options);
    });
  }

  if (store && store.status === 'closed') {
    if (stores[resolvedPath] === store) delete stores[resolvedPath];
    store = null;
  }

  if (store && store.__linvodbOwnerId !== ownerId) {
    return Promise.reject(createDuplicateInstanceError('datastore', resolvedPath));
  }

  if (!store) {
    store = stores[resolvedPath] = new Level(filename, options || {});
    store.__linvodbOwnerId = ownerId;
  }

  if (store.status === 'open') {
    return Promise.resolve(store);
  }

  if (store.__linvodbOpening) {
    return store.__linvodbOpening.then(function () { return store; });
  }

  openPromise = Promise.resolve(store.open()).then(function () {
    return store;
  }, function (err) {
    if (stores[resolvedPath] === store && store.status !== 'open') {
      delete stores[resolvedPath];
    }
    throw err;
  }).finally(function () {
    if (store.__linvodbOpening === openPromise) {
      store.__linvodbOpening = null;
    }
  });

  store.__linvodbOpening = openPromise;
  return openPromise;
}

function openExclusiveIndexStore(ownerId, indexFilename) {
  var store = indexStores[indexFilename];

  if (store && store.status === 'closing' && store._closing) {
    return store._closing.then(function () {
      if (indexStores[indexFilename] === store) delete indexStores[indexFilename];
      return openExclusiveIndexStore(ownerId, indexFilename);
    });
  }

  if (store && store.status === 'closed') {
    if (indexStores[indexFilename] === store) delete indexStores[indexFilename];
    store = null;
  }

  if (store && store.__linvodbOwnerId !== ownerId) {
    return Promise.reject(createDuplicateInstanceError('persistent index', indexFilename));
  }

  if (!store) {
    store = indexStores[indexFilename] = new IndexStore(indexFilename);
    store.__linvodbOwnerId = ownerId;
  }

  return store.open().then(function () { return store; }, async function (err) {
    if (indexStores[indexFilename] === store) {
      delete indexStores[indexFilename];
    }
    await store.close().catch(_.noop);
    throw err;
  });
}

function getExclusiveIndexImageStore(ownerId, imageRoot) {
  if (indexImageStores[imageRoot] && indexImageStores[imageRoot].__linvodbOwnerId !== ownerId) {
    if (!isOwnerStillActive(indexImageStores[imageRoot].__linvodbOwnerId)) {
      delete indexImageStores[imageRoot];
    } else {
      throw createDuplicateInstanceError('persistent index image', imageRoot);
    }
  }

  if (!indexImageStores[imageRoot]) {
    indexImageStores[imageRoot] = new IndexImageStore(imageRoot);
    indexImageStores[imageRoot].__linvodbOwnerId = ownerId;
  }

  return indexImageStores[imageRoot];
}

function isSamePersistentCatalogVersion(left, right) {
  if (!left || !right) return false;

  return left.state === 'ready'
    && right.state === 'ready'
    && left.activeSnapshot === right.activeSnapshot
    && (left.revision || 0) === (right.revision || 0);
}

function consumePromiseRejection(promise) {
  if (promise && typeof promise.then === 'function') {
    promise.catch(_.noop);
  }
  return promise;
}


/**
 * Create a new model
*/
function Model (name, schema, options) {
  if (typeof(name) != "string") throw "model name must be provided and a string";
  if (arguments.length==1) { options = {}; schema = {} };
  if (arguments.length==2) { options = schema; schema = {} };
  if (options && Object.prototype.hasOwnProperty.call(options, 'autoLoad') && options.autoLoad === false) {
    throw new Error('linvodb3 no longer supports autoLoad: false');
  }
  if (options && Object.prototype.hasOwnProperty.call(options, 'autoLoad')) {
    options = Object.assign({}, options);
    delete options.autoLoad;
  }

  var self = function Document(raw) { return document.Document.call(this, self, raw) }; // Call the Document builder
  _.extend(self, Model.prototype); // Ugly but works - we need to return a function but still inherit prototype
  var emitter = new events.EventEmitter();
  emitter.setMaxListeners(0);
  for (var prop in emitter) self[prop] = emitter[prop];

  self.modelName = name;
  self.schema = schemas.normalize(Object.assign({}, schema)); // Normalize to allow for short-hands
  self.filename = path.normalize(options.filename || path.join(Model.dbPath || ".", name+".db"));
  self.options  = _.extend({}, Model.defaults, options);
  self._instanceId = 'model-' + (++modelInstanceId);

  // Indexed by field name, dot notation can be used
  // _id is always indexed and since _ids are generated randomly the underlying
  // binary is always well-balanced
  self.indexes = {};
  self._stateChain = Promise.resolve();
  self._storeReadyPromise = Promise.resolve();
  self._schemaReadyPromise = Promise.resolve();
  self._readyPromise = Promise.resolve();
  self.indexes._id = new Index({ fieldName: '_id', unique: true });

  // Concurrency control for 1) index building and 2) pulling objects from LevelUP
  self._pipe = new bagpipe(1);
  self._pipe.pause();
  self._retrQueue = new bagpipe(LEVELUP_RETR_CONCURRENCY);
  self._retrQueue._locked = {}; self._retrQueue._locks = {}; // Hide those in ._retrQueue
  self._methods = {};
  self._imageDirtyFields = {};
  self._imageFlushTimer = null;
  self._imageFlushMaxTimer = null;
  self._imageFlushPromise = null;
  self._closingWithModelClose = false;
  self._pendingIndexRemovals = {};
  self._pendingIndexConfigurations = {};
  self._untrustedPersistentFields = {};

  self.initStore();

  self._schemaReadyPromise = Promise.all(schemas.indexes(schema).map(function (idx) {
    return self.ensureIndex(idx);
  })).then(function () {});
  consumePromiseRejection(self._schemaReadyPromise);
  consumePromiseRejection(self._refreshReadyPromise());

  return self;
};
Model.defaults = {
  autoIndexing: true,
  persistentIndexes: true,
  persistentIndexImages: true,
  persistentIndexImageImmediatePersistMaxDocCount: 100000,
  persistentIndexImageFlushDebounceMs: 5000,
  persistentIndexImageFlushMaxWaitMs: 30000
};


/**
 * Define a new static method for our Model
 * And then a instance-specific method
 */
Model.prototype.static = function(name, fn) {
  if (!Model.prototype.hasOwnProperty(name) && typeof(fn)=="function") this[name] = fn;
};
Model.prototype.method = function(name, fn) {
  if (!Model.prototype.hasOwnProperty(name) && typeof(fn)=="function") this._methods[name] = fn;
};

/**
 * Load the store for the set filename
 */
Model.prototype.initStore = function() {
  var filename = this.filename;
  var self = this;
  var indexFilename;
  var imageRoot;

  if (! filename) {
    this._pipe.pause();
    this._storeReadyPromise = Promise.resolve();
    consumePromiseRejection(this._refreshReadyPromise());
    return this._readyPromise;
  }

  var resolvedPath = path.resolve(filename);
  this._storeReadyPromise = (async function () {
    try {
      self.store = await openExclusiveStore(
        self._instanceId,
        resolvedPath,
        filename,
        self.options.store || {}
      );
      self._wrapStoreClose(resolvedPath);
      self.store.__linvodbModel = self;

      if (self.options.persistentIndexes) {
        indexFilename = path.resolve(self.options.persistentIndexFilename || (filename + '.idx'));
        self._indexFilename = indexFilename;
        self.indexStore = await openExclusiveIndexStore(self._instanceId, indexFilename);
        self.store.__linvodbIndexFilename = indexFilename;

        if (self._persistentImagesEnabled()) {
          imageRoot = path.resolve(self.options.persistentIndexImageFilename || (indexFilename + '.mem'));
          self._indexImageRoot = imageRoot;
          self.indexImageStore = getExclusiveIndexImageStore(self._instanceId, imageRoot);
          self.store.__linvodbIndexImageRoot = imageRoot;
        }

        await self._flushPendingIndexRemovals();
        self._syncIndexesFromPersistentCatalog();
        await self._flushPendingIndexConfigurations();
      }

      self._pipe.resume();
      return self.store;
    } catch (err) {
      await self._cleanupFailedInit(resolvedPath, indexFilename, imageRoot);
      throw err;
    }
  })();

  consumePromiseRejection(this._storeReadyPromise);
  consumePromiseRejection(this._refreshReadyPromise());
  return this._readyPromise;
};

Model.prototype._cleanupFailedInit = async function (resolvedPath, indexFilename, imageRoot) {
  var nativeClose;
  var sidecarStore;

  this._pipe.pause();

  if (indexFilename && indexStores[indexFilename] && indexStores[indexFilename].__linvodbOwnerId === this._instanceId) {
    sidecarStore = this.indexStore || indexStores[indexFilename];
    if (sidecarStore) await sidecarStore.close().catch(_.noop);
    delete indexStores[indexFilename];
  }

  if (imageRoot && indexImageStores[imageRoot] && indexImageStores[imageRoot].__linvodbOwnerId === this._instanceId) {
    delete indexImageStores[imageRoot];
  }

  if (this.store && stores[resolvedPath] === this.store) {
    nativeClose = this.store.__linvodbNativeClose || this.store.close.bind(this.store);
    if (this.store.status === 'open') {
      await nativeClose().catch(_.noop);
    }
    delete stores[resolvedPath];
  }

  this.store = null;
  this.indexStore = null;
  this.indexImageStore = null;
  this._indexFilename = null;
  this._indexImageRoot = null;
};

Model.prototype._wrapStoreClose = function (resolvedPath) {
  var store = this.store;

  if (!store) return;
  if (store.__linvodbCloseWrapped) return;

  var nativeClose = store.close.bind(store);

  store.__linvodbCloseWrapped = true;
  store.__linvodbNativeClose = nativeClose;
  store.close = function (cb) {
    var promise;

    if (store.__linvodbClosing) {
      promise = store.__linvodbClosing;
    } else {
      store.__linvodbClosing = (async function () {
        var model = store.__linvodbModel;
        var indexFilename = store.__linvodbIndexFilename;
        var imageRoot = store.__linvodbIndexImageRoot;
        var indexStore;

        if (model && model._persistentImagesEnabled() && !model._closingWithModelClose) {
          await model._flushDirtyIndexImages().catch(_.noop);
        }

        if (indexFilename) {
          indexStore = indexStores[indexFilename];
          if (indexStore && indexStore.status === 'open') {
            await indexStore.close();
          }
          delete indexStores[indexFilename];
        }

        if (imageRoot) delete indexImageStores[imageRoot];

        if (store.status === 'open') {
          await nativeClose();
        }

        delete stores[resolvedPath];
        store.__linvodbIndexFilename = null;
        store.__linvodbIndexImageRoot = null;
        store.__linvodbModel = null;
      })().finally(function () {
        store.__linvodbClosing = null;
      });
      promise = store.__linvodbClosing;
    }

    if (typeof cb === 'function') {
      promise.then(function () { cb(null); }, cb);
    }

    return promise;
  };
};

Model.prototype._awaitReady = function () {
  return this._readyPromise || Promise.resolve();
};

Model.prototype._awaitStoreReady = function () {
  return this._storeReadyPromise || Promise.resolve();
};

Model.prototype._refreshReadyPromise = function () {
  this._readyPromise = Promise.all([
    this._storeReadyPromise || Promise.resolve(),
    this._schemaReadyPromise || Promise.resolve()
  ]).then(function (results) {
    return results[0];
  });

  return this._readyPromise;
};

Model.prototype._runExclusive = function (task) {
  var run = this._stateChain.then(task, task);
  this._stateChain = run.then(function () {}, function () {});
  return run;
};

Model.prototype._persistentEnabled = function () {
  return !!this.options.persistentIndexes;
};

Model.prototype._persistentImagesEnabled = function () {
  return this._persistentEnabled() && !!this.options.persistentIndexImages;
};

Model.prototype._clearIndexImageFlushTimers = function () {
  if (this._imageFlushTimer) clearTimeout(this._imageFlushTimer);
  if (this._imageFlushMaxTimer) clearTimeout(this._imageFlushMaxTimer);
  this._imageFlushTimer = null;
  this._imageFlushMaxTimer = null;
};

Model.prototype._scheduleIndexImageFlush = function () {
  var self = this;
  var debounceMs;
  var maxWaitMs;

  if (!this._persistentImagesEnabled() || !this.indexImageStore) return;
  if (!Object.keys(this._imageDirtyFields).length) return;

  debounceMs = Math.max(0, Number(this.options.persistentIndexImageFlushDebounceMs) || 0);
  maxWaitMs = Math.max(0, Number(this.options.persistentIndexImageFlushMaxWaitMs) || 0);

  if (this._imageFlushTimer) clearTimeout(this._imageFlushTimer);
  this._imageFlushTimer = setTimeout(function () {
    self._imageFlushTimer = null;
    if (self._imageFlushMaxTimer) {
      clearTimeout(self._imageFlushMaxTimer);
      self._imageFlushMaxTimer = null;
    }
    self._flushDirtyIndexImages().catch(_.noop);
  }, debounceMs);

  if (!this._imageFlushMaxTimer && maxWaitMs > 0) {
    this._imageFlushMaxTimer = setTimeout(function () {
      if (self._imageFlushTimer) {
        clearTimeout(self._imageFlushTimer);
        self._imageFlushTimer = null;
      }
      self._imageFlushMaxTimer = null;
      self._flushDirtyIndexImages().catch(_.noop);
    }, maxWaitMs);
  }

  if (this._imageFlushTimer && typeof this._imageFlushTimer.unref === 'function') {
    this._imageFlushTimer.unref();
  }
  if (this._imageFlushMaxTimer && typeof this._imageFlushMaxTimer.unref === 'function') {
    this._imageFlushMaxTimer.unref();
  }
};

Model.prototype._markIndexImagesDirty = function (fields, options) {
  var self = this;
  var marked = false;

  if (!this._persistentImagesEnabled() || !this.indexImageStore || !this.indexStore) return;

  uniqFields(fields).forEach(function (field) {
    var index = self.indexes[field];
    var catalog = self.indexStore.getCatalog(field);

    if (!index || !index.ready) return;
    if (!catalog || catalog.state !== 'ready' || !catalog.activeSnapshot) return;

    self._imageDirtyFields[field] = catalog.revision || 0;
    marked = true;
  });

  if (marked) {
    logPersistentDebug(this, 'image-dirty-marked', {
      fields: uniqFields(fields),
      dirtyFields: Object.keys(this._imageDirtyFields)
    });
    this._scheduleIndexImageFlush();
  }
};

Model.prototype._captureDirtyIndexImageFlushPlanUnlocked = function (fields) {
  var self = this;

  if (!this._persistentImagesEnabled() || !this.indexImageStore || !this.indexStore) return [];

  return uniqFields(fields || Object.keys(this._imageDirtyFields)).reduce(function (plans, field) {
    var dirtyRevision = self._imageDirtyFields[field];
    var index = self.indexes[field];
    var catalog = self.indexStore.getCatalog(field);

    if (dirtyRevision === undefined) return plans;
    if (!index || !index.ready) return plans;
    if (!catalog || catalog.state !== 'ready' || !catalog.activeSnapshot) return plans;

    plans.push({
      fieldName: field,
      index: {
        fieldName: field,
        unique: !!catalog.unique,
        sparse: !!catalog.sparse
      },
      catalog: _.extend({}, catalog),
      source: 'snapshot'
    });
    return plans;
  }, []);
};

Model.prototype._writeIndexImagePlans = async function (plans) {
  var self = this;

  if (!this._persistentImagesEnabled() || !this.indexImageStore || !plans.length) return [];

  for (var i = 0; i < plans.length; i += 1) {
    var plan = plans[i];
    var latestCatalog;
    var isCurrentPlan;
    var startedAt = Date.now();

    try {
      logPersistentDebug(this, 'image-plan-start', {
        fieldName: plan.fieldName,
        source: plan.source || 'entries',
        revision: plan.catalog && plan.catalog.revision,
        snapshot: plan.catalog && plan.catalog.activeSnapshot
      });
      if (plan.source === 'snapshot') {
        await this.indexImageStore.writeImageEntriesFromIndexStore(plan.index, plan.catalog, this.indexStore);
      } else {
        await this.indexImageStore.writeImageEntries(plan.index, plan.catalog, plan.entries || []);
      }
      latestCatalog = this.indexStore && this.indexStore.getCatalog(plan.fieldName);
      isCurrentPlan = isSamePersistentCatalogVersion(plan.catalog, latestCatalog);

      if (isCurrentPlan) {
        await this.indexImageStore.cleanupField(plan.fieldName, latestCatalog).catch(_.noop);
      }

      if (isCurrentPlan && (self._imageDirtyFields[plan.fieldName] || 0) <= (plan.catalog.revision || 0)) {
        delete self._imageDirtyFields[plan.fieldName];
      }

      logPersistentDebug(this, 'image-plan-done', {
        fieldName: plan.fieldName,
        source: plan.source || 'entries',
        revision: plan.catalog && plan.catalog.revision,
        snapshot: plan.catalog && plan.catalog.activeSnapshot,
        elapsedMs: Date.now() - startedAt
      });
    } catch (err) {
      self._imageDirtyFields[plan.fieldName] = Math.max(
        self._imageDirtyFields[plan.fieldName] || 0,
        plan.catalog.revision || 0
      );
      logPersistentDebug(this, 'image-plan-error', {
        fieldName: plan.fieldName,
        source: plan.source || 'entries',
        revision: plan.catalog && plan.catalog.revision,
        snapshot: plan.catalog && plan.catalog.activeSnapshot,
        elapsedMs: Date.now() - startedAt,
        error: err && err.message,
        stack: err && err.stack
      });
    }
  }

  return plans;
};

Model.prototype._flushDirtyIndexImagesUnlocked = async function (fields) {
  var plans;

  if (!this._persistentImagesEnabled() || !this.indexImageStore) return [];

  this._clearIndexImageFlushTimers();
  plans = this._captureDirtyIndexImageFlushPlanUnlocked(fields);
  await this._writeIndexImagePlans(plans);
  return plans;
};

Model.prototype._flushDirtyIndexImages = function (fields, cb) {
  var self = this;
  var callback = cb || function () {};
  var promise;

  if (!this._persistentImagesEnabled() || !this.indexImageStore) {
    promise = Promise.resolve([]);
    if (typeof cb === 'function') promise.then(function (value) { cb(null, value); }, cb);
    return promise;
  }

  promise = Promise.resolve(this._imageFlushPromise).then(function () {
    return self._runExclusive(async function () {
      await self._awaitReady();
      self._clearIndexImageFlushTimers();
      logPersistentDebug(self, 'image-flush-capture', {
        fields: fields || Object.keys(self._imageDirtyFields),
        dirtyFields: Object.keys(self._imageDirtyFields)
      });
      return self._captureDirtyIndexImageFlushPlanUnlocked(fields);
    });
  }).then(function (plans) {
    logPersistentDebug(self, 'image-flush-plans', {
      requestedFields: fields || Object.keys(self._imageDirtyFields),
      planFields: plans.map(function (plan) { return plan.fieldName; })
    });
    return self._writeIndexImagePlans(plans);
  }).finally(function () {
    if (self._imageFlushPromise === promise) self._imageFlushPromise = null;
    if (!self._closingWithModelClose && Object.keys(self._imageDirtyFields).length && !self._imageFlushTimer && !self._imageFlushMaxTimer) {
      self._scheduleIndexImageFlush();
    }
  });

  this._imageFlushPromise = promise;

  if (typeof cb === 'function') {
    promise.then(function (value) { callback(null, value); }, callback);
  }

  return promise;
};

Model.prototype.close = function (cb) {
  var self = this;
  var promise = this._runExclusive(async function () {
    var initTriggeredByClose = false;

    if (self._persistentEnabled() && !self.store && self._hasPendingPersistentIndexChanges()) {
      initTriggeredByClose = true;
      self.initStore();
    }

    if (initTriggeredByClose) await self._awaitReady();
    else await self._awaitStoreReady().catch(_.noop);
    self._closingWithModelClose = true;

    try {
      await self._flushDirtyIndexImagesUnlocked();

      if (self.store && typeof self.store.close === 'function') {
        await self.store.close();
        self.store = null;
        self.indexStore = null;
        self.indexImageStore = null;
        self._indexFilename = null;
        self._indexImageRoot = null;
        return;
      }

      if (self.indexStore && self.indexStore.status === 'open') {
        await self.indexStore.close();
        if (self._indexFilename) delete indexStores[self._indexFilename];
      }

      self.indexStore = null;
      self.indexImageStore = null;
      self._indexFilename = null;
      self._indexImageRoot = null;
    } finally {
      self._closingWithModelClose = false;
    }
  });

  if (typeof cb === 'function') {
    promise.then(function () { cb(null); }, cb);
  }

  return promise;
};

Model.prototype._getUniqueIndexFields = function () {
  var self = this;
  return Object.keys(this.indexes).filter(function (field) {
    return !!self.indexes[field].unique;
  });
};

Model.prototype._getReadyIndexFieldNames = function () {
  var self = this;
  return Object.keys(this.indexes).filter(function (field) {
    return !!self.indexes[field].ready;
  });
};

Model.prototype._ensurePersistentCatalog = async function (index) {
  if (!this.indexStore) return null;
  return this.indexStore.ensureCatalog({
    fieldName: index.fieldName,
    unique: index.unique,
    sparse: index.sparse
  });
};

Model.prototype._createIndexImagePlan = function (index, catalog, entries) {
  return {
    fieldName: index.fieldName,
    index: {
      fieldName: index.fieldName,
      unique: !!index.unique,
      sparse: !!index.sparse
    },
    catalog: _.extend({}, catalog),
    entries: entries
  };
};

Model.prototype._createSnapshotIndexImagePlan = function (index, catalog) {
  return {
    fieldName: index.fieldName,
    index: {
      fieldName: index.fieldName,
      unique: !!index.unique,
      sparse: !!index.sparse
    },
    catalog: _.extend({}, catalog),
    source: 'snapshot'
  };
};

Model.prototype._persistIndexImagePlansNow = async function (plans) {
  if (!this._persistentImagesEnabled() || !this.indexImageStore || !plans.length) return [];
  await this._writeIndexImagePlans(plans);
  if (Object.keys(this._imageDirtyFields).length) {
    this._scheduleIndexImageFlush();
  }
  return plans;
};

Model.prototype._shouldPersistLoadedImageImmediately = function (index, catalog) {
  var configuredMaxDocCount = this.options.persistentIndexImageImmediatePersistMaxDocCount;
  var maxDocCount;
  var docCount;

  if (configuredMaxDocCount === false || configuredMaxDocCount === null) return false;

  maxDocCount = Number(configuredMaxDocCount);
  if (!isFinite(maxDocCount) || maxDocCount < 0) return true;

  docCount = index && typeof index.getDocCount === 'function'
    ? index.getDocCount()
    : catalog && catalog.docCount;

  if (typeof docCount !== 'number') return true;
  return docCount <= maxDocCount;
};

Model.prototype._syncIndexesFromPersistentCatalog = function () {
  var self = this;

  if (!this.indexStore) return;

  Object.keys(this.indexStore.catalog || {}).forEach(function (fieldName) {
    var catalog = self.indexStore.catalog[fieldName];
    var pendingConfiguration = self._pendingIndexConfigurations[fieldName];

    if (self._pendingIndexRemovals[fieldName]) return;

    if (pendingConfiguration) {
      if (!pendingConfiguration.hasExplicitUnique && !pendingConfiguration.hasExplicitSparse) {
        if (!self.indexes[fieldName]) {
          self.indexes[fieldName] = new Index({
            fieldName: fieldName,
            unique: !!catalog.unique,
            sparse: !!catalog.sparse
          });
        } else {
          self.indexes[fieldName].configure({
            unique: !!catalog.unique,
            sparse: !!catalog.sparse
          });
        }
        return;
      }

      if (!self.indexes[fieldName]) {
        self.indexes[fieldName] = new Index({
          fieldName: fieldName,
          unique: !!pendingConfiguration.unique,
          sparse: !!pendingConfiguration.sparse
        });
      } else {
        self.indexes[fieldName].configure({
          unique: !!pendingConfiguration.unique,
          sparse: !!pendingConfiguration.sparse
        });
      }
      return;
    }

    if (!self.indexes[fieldName]) {
      self.indexes[fieldName] = new Index({
        fieldName: fieldName,
        unique: !!catalog.unique,
        sparse: !!catalog.sparse
      });
      return;
    }

    self.indexes[fieldName].configure({
      unique: !!catalog.unique,
      sparse: !!catalog.sparse
    });
  });
};

Model.prototype._clearPendingIndexRemoval = function (fieldName) {
  delete this._pendingIndexRemovals[fieldName];
};

Model.prototype._setPendingIndexConfiguration = function (options) {
  if (!options || !options.fieldName) return;
  this._pendingIndexConfigurations[options.fieldName] = {
    fieldName: options.fieldName,
    unique: !!options.unique,
    sparse: !!options.sparse,
    hasExplicitUnique: !!options.hasExplicitUnique,
    hasExplicitSparse: !!options.hasExplicitSparse
  };
};

Model.prototype._clearPendingIndexConfiguration = function (fieldName) {
  delete this._pendingIndexConfigurations[fieldName];
};

Model.prototype._hasPendingPersistentIndexChanges = function () {
  return !!(Object.keys(this._pendingIndexRemovals || {}).length
    || Object.keys(this._pendingIndexConfigurations || {}).length);
};

Model.prototype._markPersistentFieldsUntrusted = function (fields) {
  var self = this;

  uniqFields(fields).forEach(function (field) {
    if (!field) return;
    self._untrustedPersistentFields[field] = true;
  });
};

Model.prototype._clearPersistentFieldUntrusted = function (field) {
  delete this._untrustedPersistentFields[field];
};

Model.prototype._queuePendingIndexRemoval = function (fieldName) {
  if (!fieldName) return;
  this._pendingIndexRemovals[fieldName] = true;
};

Model.prototype._removePersistentIndexArtifacts = async function (fieldName) {
  delete this._imageDirtyFields[fieldName];
  this._clearPersistentFieldUntrusted(fieldName);

  if (this.indexStore) {
    await this.indexStore.removeIndex(fieldName);
  }

  if (this.indexImageStore) {
    await this.indexImageStore.removeIndex(fieldName).catch(_.noop);
  }
};

Model.prototype._flushPendingIndexRemovals = async function () {
  var self = this;
  var fields = Object.keys(this._pendingIndexRemovals || {});

  if (!fields.length || !this.indexStore) return;

  for (var i = 0; i < fields.length; i += 1) {
    await self._removePersistentIndexArtifacts(fields[i]);
    self._clearPendingIndexRemoval(fields[i]);
  }
};

Model.prototype._flushPendingIndexConfigurations = async function () {
  var self = this;
  var fields = Object.keys(this._pendingIndexConfigurations || {});

  if (!fields.length || !this.indexStore) return;

  for (var i = 0; i < fields.length; i += 1) {
    var field = fields[i];
    var index = self.indexes[field];
    var pendingConfiguration = self._pendingIndexConfigurations[field];
    var catalog = self.indexStore.getCatalog(field);

    if (self._pendingIndexRemovals[field]) continue;

    if (!index) {
      self._clearPendingIndexConfiguration(field);
      continue;
    }

    if (catalog && pendingConfiguration && !pendingConfiguration.hasExplicitUnique && !pendingConfiguration.hasExplicitSparse) {
      self._clearPendingIndexConfiguration(field);
      continue;
    }

    if (index.unique) {
      await self._buildPersistentIndexSnapshot(index, false);
    } else {
      await self._ensurePersistentCatalog(index);
    }

    self._clearPendingIndexConfiguration(field);
  }
};

Model.prototype._loadPersistentIndex = async function (index, catalog) {
  var latestCatalog;
  var startedAt = Date.now();

  try {
    logPersistentDebug(this, 'index-load-start', {
      fieldName: index.fieldName,
      revision: catalog && catalog.revision,
      snapshot: catalog && catalog.activeSnapshot,
      unique: !!index.unique,
      sparse: !!index.sparse
    });
    if (this._persistentImagesEnabled() && this.indexImageStore) {
      var loadedFromImage = await this.indexImageStore.loadIntoIndex(index, catalog);
      if (loadedFromImage) {
        logPersistentDebug(this, 'index-load-from-image', {
          fieldName: index.fieldName,
          revision: catalog && catalog.revision,
          snapshot: catalog && catalog.activeSnapshot,
          elapsedMs: Date.now() - startedAt,
          docCount: typeof index.getDocCount === 'function' ? index.getDocCount() : null
        });
        return;
      }
    }

    await this.indexStore.loadIntoIndex(index, catalog);
    latestCatalog = this.indexStore && this.indexStore.getCatalog(index.fieldName) || catalog;
    logPersistentDebug(this, 'index-load-from-snapshot', {
      fieldName: index.fieldName,
      revision: latestCatalog && latestCatalog.revision,
      snapshot: latestCatalog && latestCatalog.activeSnapshot,
      elapsedMs: Date.now() - startedAt,
      docCount: typeof index.getDocCount === 'function' ? index.getDocCount() : null
    });

    if (this._persistentImagesEnabled() && this.indexImageStore && latestCatalog && index.ready) {
      if (this._shouldPersistLoadedImageImmediately(index, latestCatalog)) {
        logPersistentDebug(this, 'index-load-image-backfill-immediate', {
          fieldName: index.fieldName,
          revision: latestCatalog && latestCatalog.revision,
          snapshot: latestCatalog && latestCatalog.activeSnapshot,
          docCount: typeof index.getDocCount === 'function' ? index.getDocCount() : null
        });
        await this._persistIndexImagePlansNow([
          this._createSnapshotIndexImagePlan(index, latestCatalog)
        ]);
      } else {
        logPersistentDebug(this, 'index-load-image-backfill-deferred', {
          fieldName: index.fieldName,
          revision: latestCatalog && latestCatalog.revision,
          snapshot: latestCatalog && latestCatalog.activeSnapshot,
          docCount: typeof index.getDocCount === 'function' ? index.getDocCount() : null
        });
        this._markIndexImagesDirty([index.fieldName]);
      }
    }
  } catch (err) {
    logPersistentDebug(this, 'index-load-error', {
      fieldName: index && index.fieldName,
      revision: catalog && catalog.revision,
      snapshot: catalog && catalog.activeSnapshot,
      elapsedMs: Date.now() - startedAt,
      error: err && err.message,
      stack: err && err.stack
    });
    await this.indexStore.markStale([index.fieldName]);
    throw err;
  }
};

Model.prototype._rebuildPersistentIndexes = async function (fields, loadIntoMemory) {
  var self = this;
  var uniqueFields = uniqFields(fields);
  var indexes = uniqueFields.map(function (field) {
    return self.indexes[field];
  }).filter(Boolean);
  var staging = {};
  var imagePlans = [];

  if (!indexes.length) return [];

  indexes.forEach(function (index) {
    staging[index.fieldName] = new Index({
      fieldName: index.fieldName,
      unique: index.unique,
      sparse: index.sparse
    });
  });

  this.emit('indexesBuild', indexes);

  for await (const [key, value] of this.store.iterator()) {
    var doc = schemas.construct(document.deserialize(value), self.schema);
    self.emit('construct', doc);
    self.emit('indexesConstruct', doc, indexes);

    indexes.forEach(function (index) {
      staging[index.fieldName].insert(doc);
    });
  }

  for (var i = 0; i < indexes.length; i += 1) {
    var index = indexes[i];
    var catalog = await this._ensurePersistentCatalog(index);
    if (this.indexStore) {
      catalog = await this.indexStore.replaceIndex(index, staging[index.fieldName]);
    }
    if (this._persistentImagesEnabled() && this.indexImageStore) {
      imagePlans.push(this._createSnapshotIndexImagePlan(staging[index.fieldName], catalog));
    }
    if (loadIntoMemory !== false) {
      index.tree = staging[index.fieldName].tree;
      index._docCount = staging[index.fieldName].getDocCount();
      index._setMultiEntryDocCount(staging[index.fieldName].getMultiEntryDocCount());
      index.ready = true;
      index.loading = false;
    } else {
      index.reset();
    }
    this._clearPersistentFieldUntrusted(index.fieldName);
  }

  await this._persistIndexImagePlansNow(imagePlans);

  this.emit('indexesReady', indexes);
  return indexes;
};

Model.prototype._buildPersistentIndexSnapshot = async function (index, loadIntoMemory) {
  var self = this;
  var staging = new Index({
    fieldName: index.fieldName,
    unique: index.unique,
    sparse: index.sparse
  });
  var catalog = null;

  this.emit('indexesBuild', [index]);

  for await (const [key, value] of this.store.iterator()) {
    var doc = schemas.construct(document.deserialize(value), self.schema);
    self.emit('construct', doc);
    self.emit('indexesConstruct', doc, [index]);
    staging.insert(doc);
  }

  if (this.indexStore) {
    catalog = await this.indexStore.replaceIndex(index, staging);
  } else {
    catalog = await this._ensurePersistentCatalog(index);
  }

  if (this._persistentImagesEnabled() && this.indexImageStore && catalog) {
    await this._persistIndexImagePlansNow([
      this._createSnapshotIndexImagePlan(staging, catalog)
    ]);
  }

  if (loadIntoMemory !== false) {
    index.tree = staging.tree;
    index._docCount = staging.getDocCount();
    index._setMultiEntryDocCount(staging.getMultiEntryDocCount());
    index.ready = true;
    index.loading = false;
  } else {
    index.reset();
  }

  this._clearPersistentFieldUntrusted(index.fieldName);

  this.emit('indexesReady', [index]);
  return index;
};

Model.prototype._rebuildMemoryIndexes = async function (indexes) {
  var self = this;
  var toBuild = (indexes || []).filter(Boolean);
  var staging = {};

  if (!toBuild.length) return [];

  toBuild.forEach(function (index) {
    staging[index.fieldName] = new Index({
      fieldName: index.fieldName,
      unique: index.unique,
      sparse: index.sparse
    });
  });

  this.emit('indexesBuild', toBuild);

  for await (const [key, value] of this.store.iterator()) {
    var doc = schemas.construct(document.deserialize(value), self.schema);
    self.emit('construct', doc);
    self.emit('indexesConstruct', doc, toBuild);

    toBuild.forEach(function (index) {
      staging[index.fieldName].insert(doc);
    });
  }

  toBuild.forEach(function (index) {
    var built = staging[index.fieldName];

    index.tree = built.tree;
    index._docCount = built.getDocCount();
    index._setMultiEntryDocCount(built.getMultiEntryDocCount());
    index.ready = true;
    index.loading = false;
  });

  this.emit('indexesReady', toBuild);
  return toBuild;
};

Model.prototype._ensureIndexesReadyUnlocked = async function (fields) {
  var self = this;
  var uniqueFields = uniqFields(fields);
  var toLoad = [];
  var toRebuild = [];

  await this._awaitReady();

  uniqueFields.forEach(function (field) {
    if (!field) return;
    if (!self.indexes[field]) {
      if (self.options.autoIndexing) {
        self.indexes[field] = new Index({ fieldName: field });
      } else return;
    }

    var index = self.indexes[field];
    if (!index || index.ready) return;
    toLoad.push(index);
  });

  for (var j = 0; j < toLoad.length; j += 1) {
    await this._ensurePersistentCatalog(toLoad[j]);
  }

  for (var i = 0; i < toLoad.length; i += 1) {
    var index = toLoad[i];
    var catalog = await this._ensurePersistentCatalog(index);

    if (self._untrustedPersistentFields[index.fieldName]) {
      toRebuild.push(index.fieldName);
    } else if (catalog && catalog.state === 'ready' && catalog.activeSnapshot) {
      try {
        await this._loadPersistentIndex(index, catalog);
      } catch (err) {
        index.reset();
        toRebuild.push(index.fieldName);
      }
    } else {
      toRebuild.push(index.fieldName);
    }
  }

  if (toRebuild.length) {
    await this._rebuildPersistentIndexes(toRebuild, true);
  }
};

Model.prototype.ensureIndexesReady = function (fields, cb) {
  var self = this;
  var promise;

  if (!this._persistentEnabled()) {
    promise = new Promise(function (resolve, reject) {
      self.buildIndexes(function (err) {
        if (err) return reject(err);
        resolve();
      });
    });
  } else {
    promise = this._runExclusive(function () {
      return self._ensureIndexesReadyUnlocked(fields);
    });
  }

  if (typeof cb === 'function') {
    promise.then(function () { cb(null); }, cb);
  }

  return promise;
};

Model.prototype._ensureIndexesReadyForQueryUnlocked = function (query, sort, extraFields) {
  var normalizedQuery = Cursor.normalizeQueryForIndexPlanning(query || {});
  var fields = Cursor.collectQueryFields(normalizedQuery, sort, extraFields);
  var needsId = Cursor.queryNeedsFullScan(this, normalizedQuery, sort) || Cursor.queryNeedsIdBase(normalizedQuery);

  if (needsId && fields.indexOf('_id') === -1) fields.push('_id');
  return this._ensureIndexesReadyUnlocked(fields);
};

Model.prototype.ensureIndexesReadyForQuery = function (query, sort, extraFields, cb) {
  var self = this;
  var promise;

  if (!this._persistentEnabled()) {
    promise = new Promise(function (resolve, reject) {
      self.buildIndexes(function (err) {
        if (err) return reject(err);
        resolve();
      });
    });
  } else {
    promise = this._runExclusive(function () {
      return self._ensureIndexesReadyForQueryUnlocked(query, sort, extraFields);
    });
  }

  if (typeof cb === 'function') {
    promise.then(function () { cb(null); }, cb);
  }

  return promise;
};

Model.prototype._buildIndexMutations = function (modifications) {
  var self = this;
  var mutations = {};

  Object.keys(this.indexes).forEach(function (field) {
    var index = self.indexes[field];
    mutations[field] = { adds: [], removes: [] };

    modifications.forEach(function (modification) {
      var oldKeys = modification.oldDoc ? index.getIndexKeys(modification.oldDoc) : [];
      var newKeys = modification.newDoc ? index.getIndexKeys(modification.newDoc) : [];
      var oldMap = {};
      var newMap = {};

      oldKeys.forEach(function (key) { oldMap[indexEncoding.encodeIndexValue(key)] = key; });
      newKeys.forEach(function (key) { newMap[indexEncoding.encodeIndexValue(key)] = key; });

      Object.keys(oldMap).forEach(function (encodedKey) {
        if (!newMap.hasOwnProperty(encodedKey)) {
          mutations[field].removes.push({ key: oldMap[encodedKey], docId: modification.oldDoc._id });
        }
      });

      Object.keys(newMap).forEach(function (encodedKey) {
        if (!oldMap.hasOwnProperty(encodedKey)) {
          mutations[field].adds.push({ key: newMap[encodedKey], docId: modification.newDoc._id });
        }
      });
    });

    if (!mutations[field].adds.length && !mutations[field].removes.length) {
      delete mutations[field];
    }
  });

  return mutations;
};

Model.prototype._modificationsMultiEntryDocCountDelta = function (index, modifications) {
  var i;
  var modification;
  var oldKeys;
  var newKeys;
  var delta = 0;

  if (!index || !modifications || !modifications.length) return 0;

  for (i = 0; i < modifications.length; i += 1) {
    modification = modifications[i];
    if (!modification) continue;

    oldKeys = modification.oldDoc ? index.getIndexKeys(modification.oldDoc) : [];
    newKeys = modification.newDoc ? index.getIndexKeys(modification.newDoc) : [];

    if (oldKeys.length > 1) delta -= 1;
    if (newKeys.length > 1) delta += 1;
  }

  return delta;
};

Model.prototype._buildPersistentCatalogUpdate = async function (field, index, catalog, modifications, mutations) {
  var update = {};
  var nextMultiEntryDocCount;
  var nextHasMultipleEntriesPerDoc;
  var multiEntryBase = null;

  if (!index || !catalog || !mutations) return update;

  if (index.ready) {
    update.docCount = typeof index.getDocCount === 'function' ? index.getDocCount() : undefined;
    update.multiEntryDocCount = typeof index.getMultiEntryDocCount === 'function'
      ? index.getMultiEntryDocCount()
      : undefined;
    update.hasMultipleEntriesPerDoc = typeof index.hasMultipleEntriesPerDoc === 'function'
      ? index.hasMultipleEntriesPerDoc()
      : undefined;
    return update;
  }

  if (typeof catalog.docCount === 'number') {
    update.docCount = Math.max(0, catalog.docCount - mutations.removes.length + mutations.adds.length);
  }

  if (typeof catalog.multiEntryDocCount === 'number') {
    multiEntryBase = catalog.multiEntryDocCount;
  } else if (!catalog.hasMultipleEntriesPerDoc) {
    multiEntryBase = 0;
  } else if (this.indexStore && typeof this.indexStore.countMultiEntryDocs === 'function') {
    multiEntryBase = await this.indexStore.countMultiEntryDocs(field, catalog);
  }

  if (multiEntryBase !== null) {
    nextMultiEntryDocCount = Math.max(0, multiEntryBase + this._modificationsMultiEntryDocCountDelta(index, modifications));
    update.multiEntryDocCount = nextMultiEntryDocCount;
    update.hasMultipleEntriesPerDoc = nextMultiEntryDocCount > 0;
    return update;
  }

  nextHasMultipleEntriesPerDoc = !!catalog.hasMultipleEntriesPerDoc;
  update.hasMultipleEntriesPerDoc = nextHasMultipleEntriesPerDoc;

  return update;
};

Model.prototype._applyReadyIndexes = function (modifications, fields) {
  var i;
  var applied = [];

  for (i = 0; i < fields.length; i += 1) {
    try {
      this.indexes[fields[i]].update(modifications);
      applied.push(fields[i]);
    } catch (err) {
      this._rollbackReadyIndexes(modifications, applied);
      throw err;
    }
  }

  return applied;
};

Model.prototype._rollbackReadyIndexes = function (modifications, fields) {
  var i;

  for (i = fields.length - 1; i >= 0; i -= 1) {
    this.indexes[fields[i]].revertUpdate(modifications);
  }
};

Model.prototype._preflightReadyIndexes = function (modifications, fields) {
  var appliedFields = this._applyReadyIndexes(modifications, fields || this._getReadyIndexFieldNames());

  try {
    return appliedFields;
  } finally {
    this._rollbackReadyIndexes(modifications, appliedFields);
  }
};

Model.prototype._storeBatchOperations = function (modifications) {
  var operations = [];

  modifications.forEach(function (modification) {
    if (modification.oldDoc && (!modification.newDoc || modification.oldDoc._id !== modification.newDoc._id)) {
      operations.push({ type: 'del', key: modification.oldDoc._id });
    }
    if (modification.newDoc) {
      operations.push({
        type: 'put',
        key: modification.newDoc._id,
        value: modification.newDoc.serialize()
      });
    }
  });

  return operations;
};

Model.prototype._emitBeforePersistHooks = function (modifications, quiet) {
  var self = this;

  if (quiet) return;

  (modifications || []).forEach(function (modification) {
    if (!modification || !modification.newDoc) return;

    if (!modification.oldDoc) {
      self.emit('insert', modification.newDoc);
    }

    self.emit('save', modification.newDoc);
  });
};

Model.prototype._validateDocsAfterHooks = function (modifications) {
  var self = this;

  (modifications || []).forEach(function (modification) {
    var doc = modification && modification.newDoc;

    if (!doc) return;
    if (modification.oldDoc && modification.oldDoc._id !== doc._id) {
      throw 'save hook cannot change _id';
    }

    if (doc._id === undefined) {
      doc._id = self.createNewId();
    }

    document.checkObject(doc);
  });
};

Model.prototype._markPersistentIndexesStale = async function (fields) {
  if (!this.indexStore || !fields.length) return;
  await this.indexStore.markStale(fields);
};

Model.prototype._applyPersistentModifications = async function (modifications) {
  var self = this;
  var readyFields = this._getReadyIndexFieldNames();
  var sidecarMutations = this._buildIndexMutations(modifications);
  var sidecarCatalogUpdates = {};
  var persistentFields = Object.keys(sidecarMutations).filter(function (field) {
    var catalog = self.indexStore && self.indexStore.getCatalog(field);
    return catalog && catalog.state === 'ready' && catalog.activeSnapshot;
  });
  var txId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  var journalStarted = false;
  var storeCommitted = false;
  var appliedFields;
  var sidecarError;
  var staleMarked = false;

  appliedFields = this._applyReadyIndexes(modifications, readyFields);

  try {
    if (persistentFields.length) {
      journalStarted = await this.indexStore.beginJournal(txId, persistentFields);
    }
  } catch (err) {
    this._rollbackReadyIndexes(modifications, appliedFields);
    throw err;
  }

  try {
    var operations = this._storeBatchOperations(modifications);
    if (operations.length) await this.store.batch(operations);
    storeCommitted = true;
  } catch (err) {
    if (journalStarted) await this.indexStore.deleteJournal(txId).catch(_.noop);
    this._rollbackReadyIndexes(modifications, appliedFields);
    throw err;
  }

  if (!persistentFields.length) return;

  for (var i = 0; i < persistentFields.length; i += 1) {
    var field = persistentFields[i];
    var index = self.indexes[field];
    var catalog = self.indexStore && self.indexStore.getCatalog(field);

    if (!index) continue;
    sidecarCatalogUpdates[field] = await self._buildPersistentCatalogUpdate(
      field,
      index,
      catalog,
      modifications,
      sidecarMutations[field]
    );
  }

  try {
    await this.indexStore.applyMutations(sidecarMutations, sidecarCatalogUpdates);
  } catch (err) {
    sidecarError = err;
  }

  if (!sidecarError && journalStarted) {
    try {
      await this.indexStore.deleteJournal(txId);
    } catch (err) {
      sidecarError = err;
    }
  }

  if (!sidecarError) {
    this._markIndexImagesDirty(persistentFields);
    persistentFields.forEach(this._clearPersistentFieldUntrusted, this);
    return;
  }

  this._markPersistentFieldsUntrusted(persistentFields);

  try {
    await this._markPersistentIndexesStale(persistentFields);
    staleMarked = true;
  } catch (markErr) {
    sidecarError.sidecarMarkStaleError = markErr;
  }

  if (journalStarted && staleMarked) {
    await this.indexStore.deleteJournal(txId).catch(_.noop);
  }

  if (!storeCommitted) {
    this._rollbackReadyIndexes(modifications, appliedFields);
    throw sidecarError;
  }
};

Model.prototype._fetchDocById = async function (id) {
  try {
    var raw = await this.store.get(id);
    return new this(raw);
  } catch (err) {
    if (err && err.code === 'LEVEL_NOT_FOUND') return null;
    throw err;
  }
};

Model.prototype._fetchDocByIdQueued = function (id) {
  var self = this;

  return new Promise(function (resolve, reject) {
    self._retrQueue.push(function (done) {
      self.store.get(id, function (err, raw) {
        if (err && err.code === 'LEVEL_NOT_FOUND') {
          resolve(null);
          done();
          return;
        }

        if (err) {
          reject(err);
          done();
          return;
        }

        resolve(new self(raw));
        done();
      });
    });
  });
};

Model.prototype._fetchDocsByIds = async function (ids, options) {
  var self = this;
  var docs = [];
  var batchSize;
  var query;
  var indexed;
  var multi;
  var start;
  var batchIds;
  var batchDocs;
  var i;
  var doc;

  options = options || {};
  batchSize = Math.max(1, Number(options.batchSize) || LEVELUP_RETR_CONCURRENCY);
  query = options.query;
  indexed = !!options.indexed;
  multi = options.multi !== false;

  for (start = 0; start < ids.length; start += batchSize) {
    batchIds = ids.slice(start, start + batchSize);
    batchDocs = await Promise.all(batchIds.map(function (id) {
      return self._fetchDocByIdQueued(id);
    }));

    for (i = 0; i < batchDocs.length; i += 1) {
      doc = batchDocs[i];
      if (!doc) continue;
      if (!indexed && query && !document.match(doc, query)) continue;

      docs.push(doc);
      if (!multi) return docs;
    }
  }

  return docs;
};

Model.prototype._fetchExistingDocsByIds = async function (ids) {
  var existingDocs = {};
  var dedupedIds = [];
  var seen = {};
  var i;
  var batchIds;
  var batchDocs;
  var start;

  for (i = 0; i < ids.length; i += 1) {
    if (ids[i] === undefined || ids[i] === null) continue;
    if (seen[ids[i]]) continue;
    seen[ids[i]] = true;
    dedupedIds.push(ids[i]);
  }

  for (start = 0; start < dedupedIds.length; start += LEVELUP_RETR_CONCURRENCY) {
    batchIds = dedupedIds.slice(start, start + LEVELUP_RETR_CONCURRENCY);
    batchDocs = await Promise.all(batchIds.map(this._fetchDocByIdQueued.bind(this)));

    for (i = 0; i < batchIds.length; i += 1) {
      if (batchDocs[i]) existingDocs[batchIds[i]] = batchDocs[i];
    }
  }

  return existingDocs;
};

Model.prototype._collectQueryMatchesUnlocked = async function (query, options) {
  var multi = !!(options && options.multi);
  var ids;
  var indexed;
  var docs;

  await this._ensureIndexesReadyForQueryUnlocked(query, options && options.sort);
  ids = Cursor.getIdsForQuery(this, query, options && options.sort);
  if (ids === false || ids === null) {
    throw new Error('getIdsForQuery returned no candidate ids after ensuring indexes were ready');
  }
  indexed = ids && ids._indexed;
  docs = await this._fetchDocsByIds(ids || [], {
    indexed: indexed,
    multi: multi,
    query: query,
    batchSize: multi ? LEVELUP_RETR_CONCURRENCY : Math.min(LEVELUP_RETR_CONCURRENCY, 32)
  });

  return docs;
};

/**
 * Re-load the database by rebuilding indexes
 */
Model.prototype.reload = function (cb) {
  var self = this;
  var callback = cb || function () {};

  if (!this._persistentEnabled()) {
    self.emit("reset");
    this.resetIndexes();
    this._pipe.push(this.buildIndexes.bind(this), function() {
      callback(null);
      self.emit("reload");
    });
    return;
  }

  this._runExclusive(async function () {
    await self._awaitReady();
    self.emit('reset');
    self.resetIndexes();
    if (self.indexStore) await self.indexStore._loadCatalog();
    self._syncIndexesFromPersistentCatalog();
    await self._rebuildPersistentIndexes(Object.keys(self.indexes), true);
    self.emit('reload');
  }).then(function () {
    callback(null);
  }, callback);
};

/**
 * Build new indexes from a full scan
 */
Model.prototype.buildIndexes = function (cb) {
  var self = this;
  var callback = cb || function () {};

  if (this._persistentEnabled()) {
    this._runExclusive(async function () {
      await self._awaitReady();
      var fields = Object.keys(self.indexes).filter(function (field) {
        var index = self.indexes[field];
        var catalog = self.indexStore && self.indexStore.getCatalog(field);

        return !index.ready || !catalog || catalog.state !== 'ready';
      });
      if (!fields.length) return;
      await self._rebuildPersistentIndexes(fields, true);
    }).then(function () {
      callback(null);
    }, callback);
    return;
  }

  var toBuild = _.filter(self.indexes, function(idx) { return !idx.ready });
  if (! toBuild.length) return setTimeout(function() { callback(null) });

  this._runExclusive(async function () {
    await self._awaitStoreReady();
    if (!self.store) return;
    await self._rebuildMemoryIndexes(toBuild);
  }).then(function () {
    callback(null);
  }, callback);
};


/**
 * Get an array of all the data in the database
 */
Model.prototype.getAllData = function () {
  return this.indexes._id.getAll();
};


/**
 * Reset all currently defined indexes
 */
Model.prototype.resetIndexes = function () {
  var self = this;
  Object.keys(this.indexes).forEach(function (i) {
    self.indexes[i].reset();
  });
};


/**
 * Ensure an index is kept for this field. Same parameters as lib/indexes
 * For now this function is synchronous, we need to test how much time it takes
 * We use an async API for consistency with the rest of the code
 * @param {String} options.fieldName
 * @param {Boolean} options.unique
 * @param {Boolean} options.sparse
 * @param {Function} cb Optional callback, signature: err
 */
Model.prototype.ensureIndex = function (options, cb) {
  var callback = typeof cb === 'function' ? cb : null;
  var self = this;
  var promise;
  var normalizedOptions;
  var existing;
  var candidate;
  var hasOptionChange;
  var hasExplicitUnique;
  var hasExplicitSparse;
  var requiresImmediateBuild;
  var keepPendingConfiguration = false;

  options = options || {};

  if (!options.fieldName) {
    promise = Promise.reject({ missingFieldName: true });
    if (callback) promise.then(function () { callback(null); }, callback);
    return promise;
  }

  existing = this.indexes[options.fieldName];
  hasExplicitUnique = Object.prototype.hasOwnProperty.call(options, 'unique');
  hasExplicitSparse = Object.prototype.hasOwnProperty.call(options, 'sparse');
  normalizedOptions = {
    fieldName: options.fieldName,
    unique: hasExplicitUnique ? !!options.unique : !!(existing && existing.unique),
    sparse: hasExplicitSparse ? !!options.sparse : !!(existing && existing.sparse)
  };
  hasOptionChange = !!(existing && (
    !!existing.unique !== normalizedOptions.unique
    || !!existing.sparse !== normalizedOptions.sparse
  ));
  candidate = hasOptionChange ? new Index(normalizedOptions) : (existing || new Index(normalizedOptions));
  requiresImmediateBuild = !candidate.ready && (hasOptionChange || hasExplicitUnique || hasExplicitSparse);

  this._clearPendingIndexRemoval(normalizedOptions.fieldName);
  this._setPendingIndexConfiguration({
    fieldName: normalizedOptions.fieldName,
    unique: normalizedOptions.unique,
    sparse: normalizedOptions.sparse,
    hasExplicitUnique: hasExplicitUnique,
    hasExplicitSparse: hasExplicitSparse
  });
  if (!existing || hasOptionChange) {
    this.indexes[normalizedOptions.fieldName] = candidate;
  }

  if (!this._persistentEnabled()) {
    promise = this._runExclusive(async function () {
      await self._awaitStoreReady();
      if (!self.store) return;
      if (self.indexes[normalizedOptions.fieldName] !== candidate) return;
      if (!requiresImmediateBuild) return;
      await self._rebuildMemoryIndexes([candidate]);
    });
  } else {
    promise = this._runExclusive(async function () {
      var canPersist;

      await self._awaitStoreReady();

      canPersist = !!(self.store && self.indexStore);

      if (!canPersist) {
        keepPendingConfiguration = true;
        self.indexes[normalizedOptions.fieldName] = candidate;
        return;
      }

      if (existing) {
        if (hasOptionChange) {
          await self._buildPersistentIndexSnapshot(candidate, false);
          self.indexes[normalizedOptions.fieldName] = candidate;
          return;
        }

        if (self.indexStore && !self.indexStore.getCatalog(normalizedOptions.fieldName)) {
          if (candidate.unique) await self._buildPersistentIndexSnapshot(candidate, false);
          else await self._ensurePersistentCatalog(candidate);
        }
        return;
      }

      if (candidate.unique) await self._buildPersistentIndexSnapshot(candidate, false);
      else await self._ensurePersistentCatalog(candidate);

      self.indexes[normalizedOptions.fieldName] = candidate;
    });
  }

  promise = promise.then(function (value) {
    if (!keepPendingConfiguration) {
      self._clearPendingIndexConfiguration(normalizedOptions.fieldName);
    }
    return value;
  });

  promise = promise.catch(function (err) {
    self._clearPendingIndexConfiguration(normalizedOptions.fieldName);
    if (!existing) {
      if (self.indexes[normalizedOptions.fieldName] === candidate) {
        delete self.indexes[normalizedOptions.fieldName];
      }
    } else if (hasOptionChange && self.indexes[normalizedOptions.fieldName] === candidate) {
      self.indexes[normalizedOptions.fieldName] = existing;
    }

    throw err;
  });

  if (callback) {
    promise.then(function () {
      callback(null);
    }, callback);
  }

  return promise;
};


/**
 * Remove an index
 * @param {String} fieldName
 * @param {Function} cb Optional callback, signature: err 
 */
Model.prototype.removeIndex = function (fieldName, cb) {
  var callback = cb || function () {};
  var self = this;
  var removedIndex = this.indexes[fieldName];
  var promise;

  delete this.indexes[fieldName];
  this._queuePendingIndexRemoval(fieldName);
  this._clearPendingIndexConfiguration(fieldName);

  if (!this._persistentEnabled()) {
    this._clearPendingIndexRemoval(fieldName);
    callback(null);
    return Promise.resolve();
  }

  if (!this.indexStore) {
    promise = this._runExclusive(async function () {
      await self._awaitStoreReady();
      await self._removePersistentIndexArtifacts(fieldName);
      self._clearPendingIndexRemoval(fieldName);
    });

    promise.then(function () {
      callback(null);
    }, function (err) {
      self._clearPendingIndexRemoval(fieldName);
      if (removedIndex) self.indexes[fieldName] = removedIndex;
      callback(err);
    });
    return promise;
  }

  promise = this._runExclusive(function () {
    return self._awaitReady().then(function () {
      return self._removePersistentIndexArtifacts(fieldName).then(function () {
        self._clearPendingIndexRemoval(fieldName);
      });
    });
  });

  promise.then(function () {
    callback(null);
  }, function (err) {
    self._clearPendingIndexRemoval(fieldName);
    if (removedIndex) self.indexes[fieldName] = removedIndex;
    callback(err);
  });

  return promise;
};


/**
 * Add one or several document(s) to all indexes
 */
Model.prototype.addToIndexes = function (doc) {
  var i, failingIndex, error
    , keys = Object.keys(this.indexes)
    ;

  for (i = 0; i < keys.length; i += 1) {
    try {
      this.indexes[keys[i]].insert(doc);
    } catch (e) {
      failingIndex = i;
      error = e;
      break;
    }
  }

  // If an error happened, we need to rollback the insert on all other indexes
  if (error) {
    for (i = 0; i < failingIndex; i += 1) {
      this.indexes[keys[i]].remove(doc);
    }

    throw error;
  }
};


/**
 * Remove one or several document(s) from all indexes
 */
Model.prototype.removeFromIndexes = function (doc) {
  var self = this;

  Object.keys(this.indexes).forEach(function (i) {
    self.indexes[i].remove(doc);
  });
};


/**
 * Update one or several documents in all indexes
 * To update multiple documents, oldDoc must be an array of { oldDoc, newDoc } pairs
 * If one update violates a constraint, all changes are rolled back
 */
Model.prototype.updateIndexes = function (oldDoc, newDoc) {
  var i, failingIndex, error
    , keys = Object.keys(this.indexes)
    ;

  var skipId = (oldDoc && oldDoc._id) === (newDoc && newDoc._id);

  for (i = 0; i < keys.length; i += 1) {
    try {
     // if (! (skipId && keys[i] == '_id')) this.indexes[keys[i]].update(oldDoc, newDoc);
       this.indexes[keys[i]].update(oldDoc, newDoc);
    } catch (e) {
      failingIndex = i;
      error = e;
      break;
    }
  }

  // If an error happened, we need to rollback the update on all other indexes
  if (error) {
    for (i = 0; i < failingIndex; i += 1) {
      this.indexes[keys[i]].revertUpdate(oldDoc, newDoc);
    }

    throw error;
  }
};



/**
 * Insert a new document
 * @param {Function} cb Optional callback, signature: err, insertedDoc
 *
 */
Model.prototype.insert = function (newDoc, cb) {
  var multiDoc = util.isArray(newDoc);
  var callback = cb || function () {}
    , self = this
    ;

  if (this._persistentEnabled()) {
    return this._insertPersistent(newDoc, callback);
  }

  newDoc = (util.isArray(newDoc) ? newDoc : [newDoc]).map(function(d) {
    return new self(d);
  });

  // This is a suboptimal way to do it, but wait for indexes to be up to date in order to avoid mid-insert index reset
  // We also have to ensure indexes are up-to-date
  self._pipe.push(this.buildIndexes.bind(this), function() {
    try {
      self._insertInIdx(newDoc);
    } catch (e) {
      return callback(e);
    }

    // Persist the document
    async.map(newDoc, function(d, cb) { 
      self.emit("insert", d);
      d._persist(cb);
    }, function(err, docs) {
      self.emit("inserted", docs);
      callback(err || null, err ? undefined : (multiDoc ? docs : docs[0]));
    });
  });

};

/**
 * Create a new _id that's not already in use
 */
Model.prototype.createNewId = function () {
  var tentativeId = hat(64);
  if (this.indexes._id.getMatching(tentativeId).length > 0) {
    tentativeId = this.createNewId();
  }
  return tentativeId;
};

/**
 * Prepare a document (or array of documents) to be inserted in a database - add _id and check them
 * @api private
 */
Model.prototype.prepareDocumentForInsertion = function (newDoc) {
  var self = this;

  (util.isArray(newDoc) ? newDoc : [newDoc]).forEach(function(doc) {
    if (doc._id === undefined) doc._id = self.createNewId();
    document.checkObject(doc);
  });

  return newDoc;
};

/**
 * If newDoc is an array of documents, this will insert all documents in the cache
 * @api private
 */
Model.prototype._insertInIdx = function (newDoc) {
  if (util.isArray(newDoc)) {
    this._insertMultipleDocsInIdx(newDoc);
  } else {
    this.addToIndexes(this.prepareDocumentForInsertion(newDoc));  
  }
};

/**
 * If one insertion fails (e.g. because of a unique constraint), roll back all previous
 * inserts and throws the error
 * @api private
 */
Model.prototype._insertMultipleDocsInIdx = function (newDocs) {
  var i, failingI, error
    , preparedDocs = this.prepareDocumentForInsertion(newDocs)
    ;

  for (i = 0; i < preparedDocs.length; i += 1) {
    try {
      this.addToIndexes(preparedDocs[i]);
    } catch (e) {
      error = e;
      failingI = i;
      break;
    }
  }
  
  if (error) {
    for (i = 0; i < failingI; i += 1) {
      this.removeFromIndexes(preparedDocs[i]);
    }
    
    throw error;
  }
};

Model.prototype._insertPersistent = function (newDoc, cb) {
  var self = this;
  var multiDoc = util.isArray(newDoc);
  var callback = cb || function () {};

  this._runExclusive(async function () {
    await self._awaitReady();
    await self._ensureIndexesReadyUnlocked(self._getUniqueIndexFields());

    var docs = (util.isArray(newDoc) ? newDoc : [newDoc]).map(function (d) {
      return new self(d);
    });
    var modifications;

    self.prepareDocumentForInsertion(docs);
    modifications = docs.map(function (doc) {
      return { oldDoc: null, newDoc: doc };
    });
    self._preflightReadyIndexes(modifications);
    self._emitBeforePersistHooks(modifications, false);
    self._validateDocsAfterHooks(modifications);
    await self._applyPersistentModifications(modifications);

    self.emit('inserted', docs);

    return multiDoc ? docs : docs[0];
  }).then(function (result) {
    callback(null, result);
  }, callback);
};

Model.prototype._savePersistent = function (docs, cb, quiet) {
  var self = this;
  var callback = cb || function () {};

  this._runExclusive(async function () {
    await self._awaitReady();
    await self._ensureIndexesReadyUnlocked(self._getUniqueIndexFields());

    docs = (Array.isArray(docs) ? docs : [docs]).map(function (d) {
      return (d.constructor.modelName == self.modelName) ? d : new self(d);
    });

    self.prepareDocumentForInsertion(docs);

    var existingDocs = await self._fetchExistingDocsByIds(docs.map(function (doc) {
      return doc._id;
    }));

    var modifications = docs.map(function (doc) {
      return { oldDoc: existingDocs[doc._id], newDoc: doc };
    });

    self._preflightReadyIndexes(modifications);
    self._emitBeforePersistHooks(modifications, quiet);
    self._validateDocsAfterHooks(modifications);
    await self._applyPersistentModifications(modifications);

    var inserted = modifications.filter(function (x) { return !x.oldDoc; }).map(function (x) { return x.newDoc; });
    var updated = modifications.filter(function (x) { return x.oldDoc; }).map(function (x) { return x.newDoc; });

    if (inserted.length) self.emit('inserted', inserted, quiet);
    if (updated.length) self.emit('updated', updated, quiet);

    return {
      docs: docs.length <= 1 ? docs[0] : docs,
      meta: { inserted: inserted.length, updated: updated.length }
    };
  }).then(function (result) {
    callback(null, result.docs, result.meta);
  }, callback);
};

Model.prototype._updatePersistent = function (query, updateQuery, options, cb) {
  var self = this;
  var callback;
  var multi;
  var upsert;

  if (typeof options === 'function') { cb = options; options = {}; }
  callback = _.once(cb || function () {});
  multi = options.multi !== undefined ? options.multi : false;
  upsert = options.upsert !== undefined ? options.upsert : false;

  this._runExclusive(async function () {
    await self._awaitReady();
    await self._ensureIndexesReadyUnlocked(self._getUniqueIndexFields());

    var matches = await self._collectQueryMatchesUnlocked(query, { multi: multi });

    if (upsert && !matches.length) {
      var toBeInserted;

      if (typeof(updateQuery) == 'function') {
        toBeInserted = new self(document.deepCopy(query, true));
        updateQuery(toBeInserted);
      } else {
        try {
          document.checkObject(updateQuery);
          toBeInserted = updateQuery;
        } catch (e) {
          toBeInserted = document.modify(document.deepCopy(query, true), updateQuery);
        }
      }

      var inserted = new self(toBeInserted);
      var insertModification;
      self.prepareDocumentForInsertion(inserted);
      insertModification = [{ oldDoc: null, newDoc: inserted }];
      self._preflightReadyIndexes(insertModification);
      self._emitBeforePersistHooks(insertModification, false);
      self._validateDocsAfterHooks(insertModification);
      await self._applyPersistentModifications(insertModification);
      self.emit('inserted', [inserted]);

      return { count: 1, doc: inserted };
    }

    var modifications = matches.map(function (oldDoc) {
      var mutable = oldDoc.copy();
      if (typeof(updateQuery) == 'function') {
        updateQuery(mutable);
        if (oldDoc._id !== mutable._id) throw 'update function cannot change _id';
      } else {
        mutable = document.modify(mutable, updateQuery);
      }

      return {
        oldDoc: oldDoc,
        newDoc: new self(mutable)
      };
    });

    if (!modifications.length) return { count: 0, doc: undefined };

    self._preflightReadyIndexes(modifications);
    self._emitBeforePersistHooks(modifications, false);
    self._validateDocsAfterHooks(modifications);
    await self._applyPersistentModifications(modifications);

    var docs = modifications.map(function (entry) { return entry.newDoc; });
    if (docs.length) self.emit('updated', docs);

    return {
      count: docs.length,
      doc: docs.length ? docs[0] : undefined
    };
  }).then(function (result) {
    callback(null, result.count, result.doc);
  }, callback);
};

Model.prototype._removePersistent = function (query, options, cb) {
  var self = this;
  var callback;
  var multi;

  if (typeof options === 'function') { cb = options; options = {}; }
  callback = cb || function () {};
  multi = options.multi !== undefined ? options.multi : false;

  this._runExclusive(async function () {
    await self._awaitReady();
    var matches = await self._collectQueryMatchesUnlocked(query, { multi: multi });
    if (!matches.length) return [];

    var modifications = matches.map(function (doc) {
      return { oldDoc: doc, newDoc: null };
    });

    matches.forEach(function (doc) {
      self.emit('remove', doc);
    });

    await self._applyPersistentModifications(modifications);
    return matches.map(function (doc) { return doc._id; });
  }).then(function (removed) {
    if (removed.length) self.emit('removed', removed);
    callback(null, removed.length);
  }, callback);
};


/* 
 * Beginning of the public functions
 * 
 * Find a document by ID
 * This function is also used internally after looking up indexes to retrieve docs
 * @param {Object} ID 
 */
Model.prototype.findById = function(id, callback) {
  return this.findOne({ _id: id }, callback);
}

/**
 * Count all documents matching the query
 * @param {Object} query MongoDB-style query
 */
Model.prototype.count = function(query, callback, quiet) {
  var cursor = new Cursor(this, query);
  cursor._quiet = quiet; // Used in special circumstances, such as sync  
  if (typeof callback === 'function') cursor.count(callback);
  return cursor;
};


Model.prototype.distinct = function(field, query, callback, quiet) {
  var cursor = new Cursor(this, query, function(err, values, callback) {
    return callback(err ? err : null, err ? undefined : values);
  });
  cursor._distinct = field;
  cursor._quiet = quiet;
  if (typeof callback === 'function') cursor.exec(callback);
  return cursor;
};


/**
 * Find all documents matching the query
 * If no callback is passed, we return the cursor so that user can limit, skip and finally exec
 * @param {Object} query MongoDB-style query
 */
Model.prototype.find = function (query, callback, quiet) {
  var cursor = new Cursor(this, query, function(err, docs, callback) {
    return callback(err ? err : null, err ? undefined : docs);
  });

  cursor._quiet = quiet; // Used in special circumstances, such as sync

  if (typeof callback === 'function') cursor.exec(callback);
  return cursor;
};


/**
 * Find one document matching the query
 * @param {Object} query MongoDB-style query
 */
Model.prototype.findOne = function (query, callback) {
  var cursor = new Cursor(this, query, function(err, docs, callback) {
    if (err) { return callback(err); }
    return callback(null, docs.length ? docs[0] : null);
  });

  if (typeof callback === 'function') cursor.exec(callback);
  return cursor;
};

/**
 * Live query shorthand
 * @param {Object} query MongoDB-style query
 */
Model.prototype.live = function (query) {
  return this.find(query).live();
};

/**
 * Update all docs matching query
 * @param {Object} query
 * @param {Object} updateQuery
 * @param {Object} options Optional options
 *                 options.multi If true, can update multiple documents (defaults to false)
 *                 options.upsert If true, document is inserted if the query doesn't match anything
 * @param {Function} cb Optional callback, signature: err, numReplaced, upsert (set to true if the update was in fact an upsert)
 *
 * @api private Use Model.update which has the same signature
 * 
 * NOTE things are a bit wonky here with atomic updating and lock/unlock mechanisms; I'm not sure how it will fare with deep object
 * updating, since constructing a new document instance via the constructor does shallow copy; but seems it will be OK, since
 * we only do that at the end, when everything is successful
 */
Model.prototype.update = function (query, updateQuery, options, cb) {
  var callback
    , self = this
    , multi, upsert
    , err
    ;

  if (this._persistentEnabled()) {
    return this._updatePersistent(query, updateQuery, options, cb);
  }

  if (typeof options === 'function') { cb = options; options = {}; }
  callback = _.once(cb || function () {});
  multi = options.multi !== undefined ? options.multi : false;
  upsert = options.upsert !== undefined ? options.upsert : false;

  var stream = Cursor.getMatchesStream(self, query);
  stream.on("error", function(e) { err = e; stream.close(); callback(err) });
  stream.on("ids", function(ids) {
    var indexed = ids._indexed;

    // Special case - upsert and no found docs, which means we do an insert
    if (upsert && !ids.length) {
      var toBeInserted;

      if (typeof(updateQuery) == "function") {
        // updateQuery is a function, we have to initialize schema from query
        toBeInserted = new self(document.deepCopy(query, true));
        updateQuery(toBeInserted);
      } else {
        try {
          document.checkObject(updateQuery);
          // updateQuery is a simple object with no modifier, use it as the document to insert
          toBeInserted = updateQuery;
        } catch (e) {
          // updateQuery contains modifiers, use the find query as the base,
          // strip it from all operators and update it according to updateQuery
          try {
            toBeInserted = document.modify(document.deepCopy(query, true), updateQuery);
          } catch(e) { stream.close(); callback(e) }
        }        
      };

      return self.insert(toBeInserted, function (err, newDoc) {
        if (err) { return callback(err); }
        return callback(null, 1, newDoc);
      });
    };

    // Go on with our update; treat the error handling gingerly
    var modifications = [];
    stream.on("data", function(data) {
      try {
        if (!indexed && !document.match(data.val(), query)) return; // Not a match, ignore
      } catch(e) { err = e; stream.close(); return; }

      try {
        var val = data.lock(); // we're doing a modification, grab the lock - ensures we get the safe reference to the object until it's unlocked
        
        if (typeof(updateQuery) == "function") {
          updateQuery(val); if (data.id != val._id) throw "update function cannot change _id";
          data.newDoc = val;
        } else 
          data.newDoc = document.modify(val, updateQuery);
        
        data.oldDoc = val.copy();
        _.extend(val, data.newDoc); // IMPORTANT: don't update on .modify, in case we emit an error while modifying
        modifications.push(data);

        if (!multi) stream.close(); // Not a multi update, close after one valid modification
      } catch (e) { err = e; stream.close(); data.unlock(); return }
    });

    stream.on("ready", function() {
      if (err) return callback(err);
      
      // Change the docs in memory
      try { self.updateIndexes(modifications); } 
      catch (e) { return callback(e); }

      // Persist document
      async.map(modifications, function(d, cb) {
        (new self(d.newDoc))._persist(function(e, doc) { d.unlock(); cb(e, doc) });
      }, function(e, docs) {
        if (docs) self.emit("updated", docs);

        callback(e || null, 
          e ? undefined : docs.length,
          (!e && docs.length) ? docs[0] : undefined
        );
      });
    });
  });
};



/**
 * Save a document - insert it into the DB or update in-place
 * @param {Object} document
 */
Model.prototype.save = function (docs, cb, quiet) {
  var self = this;
  cb = cb || function () {};

  if (this._persistentEnabled()) {
    return this._savePersistent(docs, cb, quiet);
  }

  docs = (Array.isArray(docs) ? docs : [docs]).map(function(d) {
    return (d.constructor.modelName == self.modelName) ? d : new self(d);
  });
  this.prepareDocumentForInsertion(docs);

  var existingDocs = { };
  var stream = Cursor.getMatchesStream(this, { _id: { $in: docs.map(function (doc) { return doc._id; }).filter(function (id) { return id !== undefined && id !== null; }) } });
  stream.on("error", function(err) { stream.close(); cb(err) });
  stream.on("data", function(d) { existingDocs[d.id] = d.val() });
  stream.on("ready", function() {
    var insert = [];
    var modifications = [];
    docs.forEach(function(d) {
      modifications.push({ oldDoc: existingDocs[d._id], newDoc: d });
    });

    try { self.updateIndexes(modifications); } 
    catch (err) { return cb(err); }

    async.each(modifications, function(m, cb) {
      if (!m.oldDoc && !quiet) self.emit("insert", m.newDoc);
      m.newDoc._persist(cb, quiet);
    }, function(err) {
      if (err) return cb(err);

      var inserted = modifications.filter(function(x) { return !x.oldDoc }).map(function(x) { return x.newDoc }),
          updated = modifications.filter(function(x) { return x.oldDoc }).map(function(x) { return x.newDoc });
      if (inserted.length) self.emit("inserted", inserted, quiet);
      if (updated.length) self.emit("updated", updated, quiet);

      cb(null, docs.length<=1 ? docs[0] : docs, { inserted: inserted.length, updated: updated.length });
    });
  });
};


/**
 * Remove all docs matching the query
 * For now very naive implementation (similar to update)
 * @param {Object} query
 * @param {Object} options Optional options
 *                 options.multi If true, can update multiple documents (defaults to false)
 * @param {Function} cb Optional callback, signature: err, numRemoved
 *
 * @api private Use Model.remove which has the same signature
 */
Model.prototype.remove = function (query, options, cb) {
  var callback
    , self = this
    , removed = []
    , err
    ;

  if (this._persistentEnabled()) {
    return this._removePersistent(query, options, cb);
  }

  if (typeof options === 'function') { cb = options; options = {}; }
  callback = cb || function () {};
  var multi = options.multi !== undefined ? options.multi : false;

  var stream = Cursor.getMatchesStream(this, query), indexed;
  stream.on("ids", function(ids) { indexed = ids._indexed });
  stream.on("data", function(d) {
    try {
      var v = d.val();
      if ((indexed || document.match(v, query)) && (multi || removed.length === 0)) {
        removed.push(v._id);
        self.removeFromIndexes(v);
        self.emit("remove", v);        
      };
    } catch(e) { err = e };
  });
  stream.on("ready", function() {
    if (err) return callback(err);
    
    // Persist in LevelUP; do this after error check
    async.each(removed, function(id, cb) {
      self.store.del(id, cb);
    }, function(e) {
      self.emit("removed", removed);
      callback(e || null, e ? undefined : removed.length);
    });
  });
  stream.on("error", function(e) {
    stream.close();
    callback(e);
  });
};



Model.Cursor = Cursor;
module.exports = Model;
