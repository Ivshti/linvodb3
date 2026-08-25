/**
 * Manage access to data, be it to find, update or remove it
 */
var document = require('./document')
  , events = require('events')
  , Index = require('./indexes')
  , indexEncoding = require('./index-encoding')
  , util = require('./util')
  , _ = require('es-toolkit/compat')
  ;


var INDEX_BUILDING_DEBOUNCE = 10;
var LIVE_QUERY_DEBOUNCE = 30;
var AUTO_INDEXING = true;


/**
 * Create a new cursor for this collection
 * @param {Datastore} db - The datastore this cursor is bound to
 * @param {Query} query - The query this cursor will operate on
 * @param {Function} execDn - Handler to be executed after cursor has found the results and before the callback passed to find/findOne/update/remove
 */
function Cursor (db, query, execFn) {
  this.db = db;
  this.query = query || {};
  if (execFn) { this.execFn = execFn; }
}


/**
 * Set a limit to the number of results
 */
Cursor.prototype.limit = function(limit) {
  this._limit = limit;
  return this;
};


/**
 * Skip a the number of results
 */
Cursor.prototype.skip = function(skip) {
  this._skip = skip;
  return this;
};


/**
 * Filter the results of the query - must be a function
 */
Cursor.prototype.filter = function(filter) {
  if (typeof(filter) != "function") return this;
  this._filter = filter;
  return this;
};


/**
 * Re-define the query itself; used for live queries
 */
Cursor.prototype.find = function(query) {
  this.query = query || this.query;
  return this;
};

/**
 * Sort results of the query
 * @param {SortQuery} sortQuery - SortQuery is { field: order }, field can use the dot-notation, order is 1 for ascending and -1 for descending
 */
Cursor.prototype.sort = function(sortQuery) {
  this._sort = sortQuery;
  return this;
};


/**
 * Add the use of a mapping function
 * @param {Function} map - map function, takes the object as the first argument
 */
Cursor.prototype.map = function(map) {
  if (typeof(map)=="function") this._map = map;
  return this;
};

/**
 * Add the use of a reducing function
 * @param {Function} reduce - reduce function, takes the two objects
 */
Cursor.prototype.reduce = function(reduce, initial) {
  if (typeof(reduce)=="function") {
    this._reduce = initial===undefined ? [reduce] : [reduce,initial];
  }
  return this;
};


/**
 * Aggregating function
 */
Cursor.prototype.aggregate = function(aggr) {
  this._aggregate = aggr;
  return this;
};

Cursor.prototype.fetchCount = function() {
  this._fetchCount = true;
  return this;
};

/**
 * Get all matching elements
 * Will return pointers to matched elements (shallow copies), returning full copies is the role of find or findOne
 *
 * @param {Function} callback - Signature: err, results
 */
Cursor.prototype.exec = function(callback) {
  var res = [], resIds = {}, resById = {}, earlyCount = 0, self = this
    , err = null;
  var db = this.db;

  var sort, sorter;
  if (typeof(this._sort) == "function") sorter = this._sort;
  else sort = this._sort;

  var reducer;
  if (self._reduce) reducer = [].concat(self._reduce);
  if (reducer && reducer[1]) reducer[1] = document.deepCopy(self._reduce[1]);  // we have to copy the initial value, so that we don't inherit old vals

  if (! this._quiet) this.db.emit("query", this.query);

  var topK = (!this._filter && !sorter && this._limit) ? (this._limit + (this._skip || 0)) : 0;
  var stream = Cursor.getMatchesStream(this.db, this.query, sort, this._prefetched, {
    topK: topK,
    requireCount: !!(this._count || this._fetchCount)
  });
  stream.on("error", function(e) { callback(e) });
  stream.removeListener("ids", stream.trigger);
  stream.on("ids", function(ids) {
    if (self._distinct) {
      if (ids._indexed === false) {
        stream.trigger(ids);
        res = new Array(ids.length);

        stream.on("data", function(d) {
          var v = d.val();

          if (!document.match(v, self.query)) return;

          res[d.idx] = d.id;
        });

        stream.on("ready", function() {
          Cursor.distinct(db, self._distinct, res.filter(function(id) {
            return id !== null && id !== undefined;
          }), function(values) {
            res = values;
            ready();
          });
        });
        return;
      }
      Cursor.distinct(db, self._distinct, ids, function (values, distinctErr) {
        if (distinctErr) {
          err = distinctErr;
          return ready();
        }
        res = values;
        ready();
      });
      return;
    }
    earlyCount = ids._count !== undefined ? ids._count : ids.length;
    var indexed = ids._indexed, sorted = ids._sorted; // for some reason we cannot access those in on 'ready' - maybe properties get erased from arrays?
    var earlyLimit = indexed && sorted && !self._filter && !sorter; // query is indexed, sorter and we don't have special filter/sort funcs; TODO: we should also set this to true if there's no limit/skip
    var earlySort = (sorted || !sort) && !sorter; // If ids are already sorted
    var earlyMapReduce = earlyLimit && earlySort && self._map && reducer; // special mode - run the map/reduce directly on data event
    // TODO: earlyMapReduce even without the map

    if (earlyLimit) ids = limit(ids, self._limit || ids.length, self._skip || 0);

    // No need to go further, sort and limits are applied, we only need count
    if (earlyLimit && self._count) { res = ids; return ready(); }

    // Start retrieving the objects for those IDs; res is an array that will hold all results
    stream.trigger(ids);
    res = new Array(ids.length);

    // Special case: res becomes the cursor of reduce if we're running a map/reduce
    if (earlyMapReduce) res = reducer[1] || undefined;

    // Error catcher
    var catcher = function(e) { stream.close(); err = e; res = undefined };

    stream.on("data", function(d) {
      var v = d.val();

      if (!indexed && !document.match(v, self.query)) return; // Check documents for match if query is not full-index

      // WARNING: maybe we can put this entire block in try-catch but then we have to make absolutely sure that we're not going to throw errors
      // and the only place it can come from is _filter, _map or reducer

      try {
      if (self._filter && !self._filter(v)) return; // Apply filter
      } catch(e) { catcher(e) }

      if (self._live) { resById[v._id] = v; resIds[v._id] = true; } // Keep those in a map if we need them for a live query

      if (earlyMapReduce) { // The early map-reduce system, map/reduce-es results on the go if we can (results are pre-sorted and limited)
        try {
          v = self._map(v);
          res = res===undefined ? v : reducer[0](res, v);
        } catch (e) { catcher(e) }
        return;
      }

      if (res) res[d.idx] = v; // res might have been set to undefined because of an error

      if (self._ondata) self._ondata(v);
    });
    stream.on("ready", function() {
      if (err) return ready();

      if (self._live) { self._ids = resIds; } // We need those for the live query
      self._prefetched = resById; // also keep this on a regular cursor; no harm done, it will be released once the cursor is let go

      if (earlyMapReduce) return ready();

      try {
        res = res.filter(function(x) { return x !== null }); // Remove holes left by document.match/filter
        if (!earlyLimit) earlyCount = res.length;
        if (!earlySort) res = res.sort(sorter || Cursor.getSorter(sort));
        if (!earlyLimit) res = limit(res, self._limit || res.length, self._skip || 0);

        if (self._map) res = res.map(function(v) { return self._map(v) });
        if (reducer) res = res.reduce.apply(res, reducer);
      } catch (e) { err = e; res = undefined };

      ready();
    });
  });

  function limit(res, limit, skip) {
    return res.slice(skip, limit + skip);
  };

  function ready() {
    if (self._count) {
      if (typeof res == "number") res = res;
      else if (res && res._count !== undefined) res = res._count;
      else if (res) res = res.length;
    }
    if (res && self._aggregate) res = self._aggregate(res);
    if (res && self._fetchCount) res = {docs: res, count: earlyCount};

    if (typeof(self.execFn)=="function") return self.execFn(err, res, callback);
    else return callback(err, res);
  };
};


Cursor.prototype.count = function(callback) {
  this._count = true;
  if (callback) this.exec(callback);
  return this;
};



// Make the cursor into a live query
Cursor.prototype.live = function(query) {
  var self = this;

  if (query !== undefined) this.query = query;
  if (this._live) { this.refresh(); return this; } // Live query already initialized; refresh

  this._live = true;
  this._ids = {}; this._prefetched = {};
  this.res = undefined;

  // Refresh live query
  var refresh = _.debounce(function(callback) {
    self.exec(function(err, res) {
      if (err) console.error(err); // No other way for now
      self.res = res;
      self.db.emit("liveQueryUpdate", self.query);
      if (typeof(callback)=="function") callback();
    });
  }, self.db.options.liveQueryDebounce || LIVE_QUERY_DEBOUNCE);
  refresh();

  // Watch for changes
  function updated(docs) {
    // Refresh if any of the objects: have an ID which is in our results OR they match our query (this.query)
    var shouldRefresh = false;
    docs.forEach(function(doc) { // Avoid using .some since it would stop iterating after first match and we need to set _prefetched
      var interested = self._count || self._ids[doc._id] || document.match(doc, self.query); // _count queries never set _ids
      if (interested) self._prefetched[doc._id] = doc;
      shouldRefresh = shouldRefresh || interested;
    });
    if (shouldRefresh) refresh();
  };
  function removed(ids) {
    // Refresh if any of the objects: have an ID which is in our results
    if (ids.some(function(id) {
      return self._ids[id];
    })) refresh();
  };
  function stop() {
    self._live = false;
    delete self.refresh;
    delete self.stop;

    this.db.removeListener("updated", updated);
    this.db.removeListener("inserted", updated);
    this.db.removeListener("removed", removed);
    this.db.removeListener("reload", refresh);
    this.db.removeListener("liveQueryRefresh", refresh);
  }

  this.db.on("updated", updated);
  this.db.on("inserted", updated);
  this.db.on("removed", removed);
  this.db.on("reload", refresh); // Refresh on DB reload
  this.db.on("liveQueryRefresh", refresh); // Refresh on this event

  self.refresh = refresh;
  self.stop = stop;

  return this;
};

Cursor.prototype.stream = function(ondata, callback) {
  this._ondata = ondata;
  this.exec(callback);
};


/* Static methods, we don't want to expose those
 *
 * getMatchesStream - gets an event emitter that streams results from a query, all retrieved through indexes
 *  most queries can be fulfilled only via an index lookup
 *  this function, besides doing the query, makes sure that indexes are built for it before (auto-indexing)
 *
 * prefetched - a hash map of ID->constructed object which we have pre-fetched somehow - previous results from a live query
 */
Cursor.getMatchesStream = function(db, query, sort, prefetched, options) {
  var sort = sort || {};
  options = options || {};

  var stream = new events.EventEmitter();
  stream._closed = false;
  stream._waiting = null;

  stream.close = function() {
    stream._closed = true;
  };

  /* Retrieve IDs of the documents matched by the query; push to the pipe so we wait for existing index building to finish */
  setTimeout(function(cb) {
    if (db.options && db.options.persistentIndexes) {
      return db.ensureIndexesReadyForQuery(query, sort).then(function () {
        try {
          var ids = Cursor.getIdsForQuery(db, query, sort, options);
          if (ids) return stream.emit('ids', ids);
          return stream.emit('error', new Error('getIdsForQuery returned null after persistent index loading'));
        } catch (e) {
          return stream.emit('error', e);
        }
      }, function (err) {
        stream.emit('error', err);
      });
    }

    try { // If the query fails, it will happen now, no need to re-catch it later
      var ids = Cursor.getIdsForQuery(db, query, sort, options);
      if (ids) return stream.emit("ids", ids);
    } catch (e) { return stream.emit("error", e); }

    /* if getIdsForQuery returns null, then we have to re-build indexes
     * Insert a simple timeout if the queue is empty in order to do debouncing */
    if (db._pipe.queue.length==0 && _.some(db.indexes, function(idx) { return !idx.ready }))
      db._pipe.push(function(cb) { setTimeout(cb, db.options.indexBuildingDebounce || INDEX_BUILDING_DEBOUNCE) }, _.noop);

    db._pipe.push(db.buildIndexes.bind(db), function() {
      ids = Cursor.getIdsForQuery(db, query, sort, options);
      if (ids) stream.emit("ids", ids);
      else stream.emit("error", new Error("getIdsForQuery returned null after index building"));
    });
  }, function() { });

  /* Stream the documents themselves: push all to the retriever queue */
  stream.on("ids", stream.trigger = function(ids) {
    stream._waiting = ids.length;
    if (! ids.length) return setTimeout(function() { stream.emit("ready") });

    ids.forEach(function(id, i) {
      db._retrQueue.push(function(cb) {
        Cursor.retriever({ stream: stream, id: id, idx: i, db: db, prefetched: prefetched && prefetched[id] }, function() {
         if (--stream._waiting == 0) stream.emit("ready");
         cb();
        });
      });

    });
  });

  return stream;
};

Cursor.retriever = function(task, cb) {
  var locked = task.db._retrQueue._locked,
      locks = task.db._retrQueue._locks;

  if (task.stream._closed) return cb();

  if (task.prefetched) return setTimeout(function() { task.stream.emit("data", {
    id: task.id, idx: task.idx, val: function() { return task.prefetched },
    lock: _.noop, unlock: _.noop
  }); return cb(); });

  task.db.store.get(task.id, function(err, buf) {
    if (task.stream._closed) return cb();

    // quietly ignore that one for now, since it's possible to do a .remove while a query is happening
    // ugly workaround; TODO: fix 
    if (err && err.code === "LEVEL_NOT_FOUND") return cb();

    if (err) task.stream.emit("error", err);
    else task.stream.emit("data", {
      id: task.id, idx: task.idx,
      val: function() {
        return new task.db(buf);
      },
      lock: function() {
        if (! locks.hasOwnProperty(task.id)) locks[task.id] = 0;
        locks[task.id]++;
        return locked[task.id] = locked[task.id] || this.val();
      },
      unlock: function() {
        locks[task.id]--;
        if (! locks[task.id]) {
          delete locks[task.id];
          delete locked[task.id];
        }
      }
    });

    cb();
  });
};


/*
 * Internal function
 * Run a complex query on indexes and return results
 */
Cursor.getIdsForQuery = function(db, query, sort, options) {
  query = Cursor.normalizeQueryForIndexPlanning(query || {});

  // Comparison operators: $lt $lte $gt $gte $in $nin $ne $regex $exists - all implemented
  // Logical operators: $or $and $not - all implemented

  // TODO: think about performance, how to minimize calls to _.union and _.intersection
  // best way to go would be lazy evaluation

  var indexed = true; // Is query fully indexed
  var sorted = true; // Query- is sorted
  var needsIdBase = false;
  var sortNeedsBuild = false;

  var res = null, excludes = [], usedOrderedIndexBase = false;

  var push = function(x) { res = res ? _.intersection(res, x) : _.uniq(x) }; // Push to results with _.intersection
  var exclude = function(x) { excludes = _.union(excludes, x) };

  // TODO; change the logic here when we have compound indexes
  var sortKeys = _.keys(sort);
  var firstKey = _.first(sortKeys);
  var sortIndex = firstKey && db.indexes[firstKey];
  sorted = firstKey ? (!!sortIndex && sortIndex.ready && _.keys(sort).length==1) : true;

  if (firstKey && sortKeys.length === 1) {
    if (sortIndex && !sortIndex.ready) {
      sortNeedsBuild = true;
    }

    if (!sortIndex && db.options.autoIndexing) {
      db.ensureIndex({ fieldName: firstKey });
      sortNeedsBuild = true;
    }
  }

  // Match query keys first. Sorting by an indexed field is applied afterwards so we don't
  // seed the result set with the full sort index and then intersect it with filters.
  _.each(query, function(value, key) {
    match(key, value);
  });

  // The matcher itself
  function match(key, val) {
    // Handle logical operators
    if (key[0] == "$") {
      if (key=="$and" || key=="$or") {
        if (!util.isArray(val))  { throw key+" operator used without an array" };

        var i = val.map(function(q) { return Cursor.getIdsForQuery(db, q) });
        var fn = key=="$and" ? _.intersection : _.union; // Merging function

        if (i.indexOf(false) > -1) {
          needsIdBase = true;
        } else if (i.indexOf(null) > -1) indexed = false;
        else {
          var anySubqueryNotIndexed = i.some(function(subResult) {
            return subResult && subResult._indexed === false;
          });
          
          if (anySubqueryNotIndexed) {
            indexed = false;
          }
          
          push(fn.apply(_, i));
        }
      }

      if (key=="$not") {
        var hasUnindexableInNot = false;
        
        function checkForUnindexableInNot(obj) {
          if (typeof(obj) === "object" && obj !== null && !util.isArray(obj)) {
            if (obj.hasOwnProperty("$size")) {
              hasUnindexableInNot = true;
              return;
            }
            _.each(obj, function(value) {
              checkForUnindexableInNot(value);
            });
          }
        }
        
        checkForUnindexableInNot(val);
        
        if (hasUnindexableInNot) {
          indexed = false;
        } else {
          var i = Cursor.getIdsForQuery(db, val);
          if (i === false) {
            needsIdBase = true;
          } else if (i === null) {
            indexed = false;
          } else if (i._indexed === false) {
            indexed = false;
          } else {
            exclude(i);
          }
        }
      }

      // TODO: emit error here on "else"
      return;
    };

    // The query is not fully indexed - set the flag and build the index
    if (! (db.indexes[key] && db.indexes[key].ready)) {
      indexed = false;
      if (db.options.autoIndexing) db.ensureIndex({ fieldName: key });
    };

    // 1) We can utilize this index and 2) we should
    var index = db.indexes[key];
    if (index && (indexed || !db.options.autoIndexing)) {
      if (val===undefined) return push(index.getAll()); // Useful when we invoke match() in sort loop
      if (document.isPrimitiveType(val)) return push(index.getMatching(val));
      if (typeof(val)=="object" && !_.keys(val).some(function(k) { return document.comparators[k] })) return push(index.getMatching(val));

      // Those can be combined
      if (val && val.hasOwnProperty("$ne")) exclude(index.getMatching(val.$ne));
      if (val && val.hasOwnProperty("$in")) push(index.getMatching(val.$in));
      if (val && val.hasOwnProperty("$all")) {
        const allValues = val.$all;
        if (!Array.isArray(allValues)) throw new Error("$all operator expects an array");

        let matches = null;
        for (const v of allValues) {
          const ids = index.getMatching(v);
          matches = matches ? _.intersection(matches, ids) : ids;
        }
        push(matches);
      }
      if (val && val.hasOwnProperty("$nin")) exclude(index.getMatching(val.$nin));
      if (val && val.hasOwnProperty("$lt") || val.hasOwnProperty("$lte") || val.hasOwnProperty("$gt") || val.hasOwnProperty("$gte")) push(index.getBetweenBounds(val));
      if (val && val.hasOwnProperty("$exists") && val.$exists==true) push(index.getAll(function(n) { return n.key!==undefined }));
      if (val && val.hasOwnProperty("$exists") && val.$exists==false) push(index.getAll(function(n) { return n.key===undefined }));
      if (val && val.hasOwnProperty("$regex")) { var r = val.$regex; push(index.getAll(function(n) { return n.key && n.key.match(r) })); }
      if (val && val.hasOwnProperty("$size")) {
        indexed = false;
      }
    };
  };

  if (sortNeedsBuild) return null;
  if (needsIdBase) return false;

  if (!indexed && db.options.autoIndexing) {
    var hasUnindexableOperators = false;
    
    function checkForUnindexableOperators(obj) {
      if (typeof(obj) === "object" && obj !== null && !util.isArray(obj)) {
        if (obj.hasOwnProperty("$size")) {
          hasUnindexableOperators = true;
          return;
        }
        _.each(obj, function(value, key) {
          if (key === "$and" || key === "$or") {
            if (util.isArray(value)) {
              value.forEach(function(subQuery) {
                checkForUnindexableOperators(subQuery);
              });
            }
          } else {
            checkForUnindexableOperators(value);
          }
        });
      }
    }
    
    checkForUnindexableOperators(query);
    
    if (!hasUnindexableOperators) {
      return null;
    }
  }
  if (!res && sorted && firstKey && db.indexes[firstKey] && db.indexes[firstKey].ready && !db.indexes[firstKey].sparse) {
    res = Cursor.collectIdsFromOrderedIndex(
      db.indexes[firstKey],
      sort[firstKey],
      excludes,
      {
        take: indexed ? options && options.topK : null,
        requireCount: !!(options && options.requireCount)
      }
    );
    usedOrderedIndexBase = true;
  }

  if (res && excludes.length && !usedOrderedIndexBase) {
    res = Cursor.excludeIds(res, excludes);
  }

  if (!res && !db.indexes._id.ready) return false;
  res = res || _.difference(db.getAllData(), excludes);
  var totalCount = res._count !== undefined ? res._count : res.length;
  if (!usedOrderedIndexBase && sorted && firstKey && sortIndex && sortIndex.ready && res && res.length) {
    var topK = indexed ? options && options.topK : null;
    res = Cursor.sortIdsByIndex(sortIndex, res, sort[firstKey], topK ? { take: topK } : null);
  }
  if (sorted && firstKey && res && totalCount !== res.length) res._count = totalCount;
  res._indexed = indexed;
  res._sorted = sorted;
  return res;
};

Cursor.excludeIds = function(ids, excludes) {
  if (!ids || !ids.length || !excludes || !excludes.length) return ids;

  var excludeSet = new Set(excludes);
  var filtered = ids.filter(function (id) {
    return !excludeSet.has(id);
  });

  if (ids._count !== undefined) {
    filtered._count = Math.max(0, ids._count - (ids.length - filtered.length));
  }

  return filtered;
};

Cursor.sortIdsByIndex = function(index, ids, order, options) {
  var ordered = [];
  var descending = order === -1;
  var membership = new Set(ids);
  var seen = new Set();
  var missing = [];
  var take = options && options.take ? options.take : null;
  var canStopEarly = !!(take && index && !index.sparse);
  var stoppedEarly = false;

  Cursor.visitIndexNodes(index, descending, function(node) {
    if (!node || !node.data) return;

    var start = descending ? node.data.length - 1 : 0;
    var end = descending ? -1 : node.data.length;
    var step = descending ? -1 : 1;

    for (var i = start; i != end; i += step) {
      if (!membership.has(node.data[i])) continue;
      if (seen.has(node.data[i])) continue;

      ordered.push(node.data[i]);
      seen.add(node.data[i]);

      if (canStopEarly && ordered.length >= take) {
        stoppedEarly = true;
        return false;
      }
    }

    return true;
  });

  if (!stoppedEarly && seen.size !== membership.size) {
    missing = ids.filter(function (id) {
      return !seen.has(id);
    });
    ordered = descending ? ordered.concat(missing) : missing.concat(ordered);
  }

  if (take && ordered.length > take) {
    ordered = ordered.slice(0, take);
  }

  return ordered;
};

Cursor.collectIdsFromOrderedIndex = function(index, order, excludes, options) {
  var ordered = [];
  var descending = order === -1;
  var excludeSet = excludes && excludes.length ? new Set(excludes) : null;
  var remaining = options && options.take ? options.take : null;
  var requireCount = !!(options && options.requireCount);
  var totalCount = 0;
  var knownTotalCount = null;
  var seen = new Set();
  var canUseKnownTotalCount = requireCount
    && index
    && typeof index.getDocCount === 'function'
    && !(typeof index.hasMultipleEntriesPerDoc === 'function' && index.hasMultipleEntriesPerDoc());

  if (canUseKnownTotalCount) {
    knownTotalCount = Math.max(0, index.getDocCount() - (excludeSet ? excludeSet.size : 0));
    totalCount = knownTotalCount;
  }

  Cursor.visitIndexNodes(index, descending, function(node) {
    if (!node || !node.data) return;

    var start = descending ? node.data.length - 1 : 0;
    var end = descending ? -1 : node.data.length;
    var step = descending ? -1 : 1;

    for (var i = start; i != end; i += step) {
      if (excludeSet && excludeSet.has(node.data[i])) continue;
      if (seen.has(node.data[i])) continue;
      seen.add(node.data[i]);

      if (knownTotalCount === null) totalCount += 1;
      if (remaining === null || remaining > 0) {
        ordered.push(node.data[i]);
        if (remaining !== null) remaining -= 1;
      }
    }

    if (remaining === 0 && (!requireCount || knownTotalCount !== null)) return false;
    return true;
  });

  if (requireCount) ordered._count = totalCount;
  return ordered;
};

Cursor.visitIndexNodes = function(index, descending, iterator) {
  var stopped = false;

  function walk(node) {
    if (!node || stopped) return;

    if (descending) {
      walk(node.right);
      if (stopped) return;
      if (iterator(node) === false) {
        stopped = true;
        return;
      }
      walk(node.left);
      return;
    }

    walk(node.left);
    if (stopped) return;
    if (iterator(node) === false) {
      stopped = true;
      return;
    }
    walk(node.right);
  }

  if (!index || !index.tree) return;
  walk(index.tree.tree);
};

Cursor.distinctFromDocuments = function (db, key, ids, callback) {
  var values = [];
  var valuesByKey = {};
  var fallbackIndex = db.indexes[key] || new Index({ fieldName: key });
  var pending = ids.length;
  var settled = false;

  function finish() {
    pending -= 1;
    if (!pending && !settled) {
      callback(values.sort(function (left, right) {
        return left._order - right._order;
      }).map(function (entry) {
        delete entry._order;
        return entry;
      }));
    }
  }

  if (!ids.length) {
    callback([]);
    return;
  }

  ids.forEach(function (id, idx) {
    db._retrQueue.push(function (done) {
      db.store.get(id, function (err, buf) {
        var doc;
        var keys;
        var value;
        var encodedKey;
        var existing;
        var i;

        if (settled) return done();
        if (err && err.code === 'LEVEL_NOT_FOUND') {
          finish();
          return done();
        }
        if (err) {
          settled = true;
          callback(undefined, err);
          return done();
        }

        doc = new db(buf);
        keys = fallbackIndex.getIndexKeys(doc);

        for (i = 0; i < keys.length; i += 1) {
          value = keys[i];
          encodedKey = indexEncoding.encodeIndexValue(value);
          existing = valuesByKey[encodedKey];

          if (existing) {
            existing.count += 1;
            if (idx < existing._order) {
              existing._order = idx;
              existing._id = id;
            }
          } else {
            existing = { value: value, count: 1, _id: id, _order: idx };
            valuesByKey[encodedKey] = existing;
            values.push(existing);
          }
        }

        finish();
        done();
      });
    });
  });
};

Cursor.distinct = function(db, key, ids, callback) {
  var indexReady = ()=>{
    var index = db.indexes[key];
    var idsMap = new Map();
    for (var i = 0; i < ids.length; i++) {
      idsMap.set(ids[i], i);
    }
    var values = [];
    index.getAll((node)=>{
      let count = 0;
      let firstId;
      for (var i = 0; i < node.data.length; i += 1) {
        if (idsMap.has(node.data[i])) {
          if (count === 0) {
            firstId = node.data[i];
          }
          count++;
        }
      }
      if (count > 0) {
        values.push({value: node.key, count, _id: firstId});
      }
    });
    callback(values.sort((a,b)=>idsMap.get(a._id)-idsMap.get(b._id)));
  };
  var readyOrFallback = function (distinctErr) {
    if (distinctErr) return callback(undefined, distinctErr);
    if (!db.indexes[key] || !db.indexes[key].ready) {
      return Cursor.distinctFromDocuments(db, key, ids, callback);
    }
    return indexReady();
  };
  if (db.options && db.options.persistentIndexes) {
    return db.ensureIndexesReady([key]).then(function () {
      readyOrFallback();
    }, function (err) {
      readyOrFallback(err);
    });
  }
  // The query is not fully indexed - set the flag and build the index
  if (! (db.indexes[key] && db.indexes[key].ready)) {
    indexed = false;
    if (db.options.autoIndexing) db.ensureIndex({ fieldName: key });
    /* if getIdsForQuery returns null, then we have to re-build indexes
     * Insert a simple timeout if the queue is empty in order to do debouncing */
    if (db._pipe.queue.length==0 && _.some(db.indexes, function(idx) { return !idx.ready }))
      db._pipe.push(function(cb) { setTimeout(cb, db.options.indexBuildingDebounce || INDEX_BUILDING_DEBOUNCE) }, _.noop);

    db._pipe.push(db.buildIndexes.bind(db), function() {
      readyOrFallback();
    });
  } else {
    readyOrFallback();
  }
};

Cursor.collectQueryFields = function (query, sort, extraFields) {
  var fields = {};

  function visit(node) {
    if (typeof node !== 'object' || node === null) return;

    _.each(node, function (value, key) {
      if (key[0] === '$') {
        if (util.isArray(value)) value.forEach(visit);
        else visit(value);
        return;
      }

      fields[key] = true;
    });
  }

  visit(query || {});

  if (sort && typeof sort === 'object') {
    _.each(sort, function (_value, key) {
      fields[key] = true;
    });
  }

  [].concat(extraFields || []).forEach(function (field) {
    if (field) fields[field] = true;
  });

  return Object.keys(fields);
};

Cursor.isEmptyQueryObject = function (query) {
  return typeof query === 'object'
    && query !== null
    && !util.isArray(query)
    && Object.keys(query).length === 0;
};

Cursor.normalizeQueryForIndexPlanning = function (query) {
  if (!Cursor.isEmptyQueryObject(query) && (typeof query !== 'object' || query === null || util.isArray(query))) {
    return query;
  }

  var normalized = {};
  var changed = false;

  _.each(query, function (value, key) {
    if (key === '$and') {
      if (!util.isArray(value)) {
        normalized[key] = value;
        return;
      }

      var normalizedAndBranches = value.map(function (branch) {
        return Cursor.normalizeQueryForIndexPlanning(branch);
      }).filter(function (branch) {
        return !Cursor.isEmptyQueryObject(branch);
      });

      if (!normalizedAndBranches.length) {
        changed = true;
        return;
      }

      normalized[key] = normalizedAndBranches;
      if (!changed && (normalizedAndBranches.length !== value.length
        || normalizedAndBranches.some(function (branch, index) { return branch !== value[index]; }))) {
        changed = true;
      }
      return;
    }

    if (key === '$or') {
      if (!util.isArray(value)) {
        normalized[key] = value;
        return;
      }

      var normalizedOrBranches = value.map(function (branch) {
        return Cursor.normalizeQueryForIndexPlanning(branch);
      });

      if (normalizedOrBranches.some(Cursor.isEmptyQueryObject)) {
        changed = true;
        return;
      }

      normalized[key] = normalizedOrBranches;
      if (!changed && normalizedOrBranches.some(function (branch, index) { return branch !== value[index]; })) {
        changed = true;
      }
      return;
    }

    if (key === '$not') {
      var normalizedNot = Cursor.normalizeQueryForIndexPlanning(value);
      normalized[key] = normalizedNot;
      if (!changed && normalizedNot !== value) changed = true;
      return;
    }

    normalized[key] = value;
  });

  return changed ? normalized : query;
};

Cursor.hasUnindexableOperators = function (query) {
  var hasUnindexable = false;

  function visit(node) {
    if (hasUnindexable || typeof node !== 'object' || node === null) return;

    _.each(node, function (value, key) {
      if (key === '$size') {
        hasUnindexable = true;
        return;
      }

      if (util.isArray(value)) value.forEach(visit);
      else visit(value);
    });
  }

  visit(query || {});
  return hasUnindexable;
};

Cursor.hasEmptyLogicalBranch = function (query, inLogicalBranch) {
  if (typeof query !== 'object' || query === null || util.isArray(query)) return false;

  var keys = Object.keys(query);
  if (!keys.length) return !!inLogicalBranch;

  return keys.some(function (key) {
    var value = query[key];

    if (key === '$and' || key === '$or') {
      return util.isArray(value) && value.some(function (subQuery) {
        return Cursor.hasEmptyLogicalBranch(subQuery, true);
      });
    }

    if (key === '$not') {
      return Cursor.hasEmptyLogicalBranch(value, true);
    }

    return false;
  });
};

Cursor.canUseSortIndexAsSeed = function (db, sort) {
  var sortKeys = _.keys(sort || {});
  var firstKey = _.first(sortKeys);
  var index = firstKey && db.indexes[firstKey];

  return !!(firstKey
    && sortKeys.length === 1
    && ((!index && db.options.autoIndexing) || (index && !index.sparse)));
};

Cursor.fieldConditionCanSeedWithoutFullScan = function (db, field, value) {
  var index = db.indexes[field];

  if (!index) return false;
  if (value === undefined) return true;
  if (document.isPrimitiveType(value)) return true;

  if (typeof value === 'object' && value !== null && !util.isArray(value)) {
    if (!_.keys(value).some(function (key) { return document.comparators[key]; })) {
      return true;
    }

    if (value.hasOwnProperty('$in')) return true;
    if (value.hasOwnProperty('$all')) return true;
    if (value.hasOwnProperty('$lt')) return true;
    if (value.hasOwnProperty('$lte')) return true;
    if (value.hasOwnProperty('$gt')) return true;
    if (value.hasOwnProperty('$gte')) return true;
    if (value.hasOwnProperty('$exists')) return true;
    if (value.hasOwnProperty('$regex')) return true;
  }

  return false;
};

Cursor.valueHasPositiveSeedShape = function (value) {
  if (value === undefined) return true;
  if (document.isPrimitiveType(value)) return true;

  if (typeof value === 'object' && value !== null && !util.isArray(value)) {
    if (!_.keys(value).some(function (key) { return document.comparators[key]; })) {
      return true;
    }

    if (value.hasOwnProperty('$in')) return true;
    if (value.hasOwnProperty('$all')) return true;
    if (value.hasOwnProperty('$lt')) return true;
    if (value.hasOwnProperty('$lte')) return true;
    if (value.hasOwnProperty('$gt')) return true;
    if (value.hasOwnProperty('$gte')) return true;
    if (value.hasOwnProperty('$exists')) return true;
    if (value.hasOwnProperty('$regex')) return true;
  }

  return false;
};

Cursor.queryHasPositiveSeedShape = function (query) {
  if (typeof query !== 'object' || query === null || util.isArray(query)) return false;

  var keys = Object.keys(query);
  if (!keys.length) return false;

  return keys.some(function (key) {
    var value = query[key];

    if (key === '$and') {
      return util.isArray(value) && value.some(function (subQuery) {
        return Cursor.queryHasPositiveSeedShape(subQuery);
      });
    }

    if (key === '$or') {
      return util.isArray(value) && value.length > 0 && value.every(function (subQuery) {
        return Cursor.queryHasPositiveSeedShape(subQuery);
      });
    }

    if (key === '$not') return false;
    return Cursor.valueHasPositiveSeedShape(value);
  });
};

Cursor.queryContainsNegativeOperators = function (query) {
  var hasNegative = false;

  function visit(node) {
    if (hasNegative || typeof node !== 'object' || node === null) return;

    if (util.isArray(node)) {
      node.forEach(visit);
      return;
    }

    _.each(node, function (value, key) {
      if (key === '$not' || key === '$ne' || key === '$nin') {
        hasNegative = true;
        return;
      }

      visit(value);
    });
  }

  visit(query || {});
  return hasNegative;
};

Cursor.queryBranchNeedsIdBase = function (query, inLogicalBranch) {
  if (typeof query !== 'object' || query === null || util.isArray(query)) return false;

  var keys = Object.keys(query);
  var hasNegative = false;
  var hasPositiveSeed = false;

  if (!keys.length) return false;

  for (var i = 0; i < keys.length; i += 1) {
    var key = keys[i];
    var value = query[key];

    if (key === '$and' || key === '$or') {
      if (util.isArray(value) && value.some(function (subQuery) {
        return Cursor.queryBranchNeedsIdBase(subQuery, true);
      })) return true;
      continue;
    }

    if (key === '$not') {
      hasNegative = true;
      if (Cursor.queryBranchNeedsIdBase(value, true)) return true;
      continue;
    }

    if (value && typeof value === 'object' && !util.isArray(value)) {
      if (value.hasOwnProperty('$ne') || value.hasOwnProperty('$nin')) {
        hasNegative = true;
      }
    }

    if (Cursor.valueHasPositiveSeedShape(value)) {
      hasPositiveSeed = true;
    }
  }

  return hasNegative && !hasPositiveSeed;
};

Cursor.queryNeedsIdBase = function (query) {
  return Cursor.queryBranchNeedsIdBase(query, false);
};

Cursor.queryCanSeedWithoutFullScan = function (db, query) {
  var keys;
  var hasPositiveSeed = false;

  if (typeof query !== 'object' || query === null || util.isArray(query)) return false;

  keys = Object.keys(query);
  if (!keys.length) return false;

  for (var i = 0; i < keys.length; i += 1) {
    var key = keys[i];
    var value = query[key];

    if (key[0] === '$') {
      if (key === '$and' || key === '$or') {
        if (!util.isArray(value) || !value.length) return false;
        if (!value.every(function (subQuery) {
          return Cursor.queryCanSeedWithoutFullScan(db, subQuery);
        })) return false;

        hasPositiveSeed = true;
        continue;
      }

      if (key === '$not') {
        if (!Cursor.queryCanSeedWithoutFullScan(db, value)) return false;
        continue;
      }

      return false;
    }

    if (Cursor.fieldConditionCanSeedWithoutFullScan(db, key, value)) {
      hasPositiveSeed = true;
    }
  }

  return hasPositiveSeed;
};

Cursor.queryCanResolveLogicalBranchesWithoutFullScan = function (db, query) {
  var keys;

  if (typeof query !== 'object' || query === null || util.isArray(query)) return false;

  keys = Object.keys(query);
  if (!keys.length) return true;

  for (var i = 0; i < keys.length; i += 1) {
    var key = keys[i];
    var value = query[key];

    if (key === '$and' || key === '$or') {
      if (!util.isArray(value) || !value.length) return false;
      if (!value.every(function (subQuery) {
        return Cursor.queryCanSeedWithoutFullScan(db, subQuery);
      })) return false;
      continue;
    }

    if (key === '$not') {
      if (!Cursor.queryCanSeedWithoutFullScan(db, value)) return false;
      continue;
    }
  }

  return true;
};

Cursor.queryNeedsFullScan = function (db, query, sort) {
  var hasQueryFields = !!Cursor.collectQueryFields(query).length;
  var hasSortFields = sort && typeof sort === 'object' && !!Object.keys(sort).length;

  if (Cursor.hasUnindexableOperators(query)) return true;
  if (Cursor.hasEmptyLogicalBranch(query, false)) return true;
  if (!hasQueryFields && hasSortFields && !Cursor.canUseSortIndexAsSeed(db, sort)) return true;
  if (!hasQueryFields && !hasSortFields) return true;
  if (!db.options.autoIndexing) {
    if (!Cursor.queryCanResolveLogicalBranchesWithoutFullScan(db, query)) return true;
    if (Cursor.queryCanSeedWithoutFullScan(db, query)) return false;
    if (Cursor.canUseSortIndexAsSeed(db, sort)) return false;
    return true;
  }

  return false;
};

/*
 * Internal function to help sorting in case getIdsForQuery doesn't return sorted results
 */
Cursor.getSorter = function(sort) {
  var criteria = _.map(sort, function(val, key) { return { key: key, direction: val } });
  return function(a, b) {
    var criterion, compare, i;
    for (i = 0; i < criteria.length; i++) {
      criterion = criteria[i];
      compare = criterion.direction * document.compareThings(document.getDotValue(a, criterion.key), document.getDotValue(b, criterion.key));
      if (compare !== 0) {
        return compare;
      }
    }
    return 0;
  };
};

// Interface
module.exports = Cursor;
