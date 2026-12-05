/* global document */
// Incremental SVG scene for d3-force relationship graphs.
//
// The scene owns the stable business identity of every node and connects the
// ordinary force simulation's node initialization (forceSimulation#nodes) to
// SVG element generation. Each commit is a complete, validated batch:
//
//   * surviving ids reuse their live simulation records, so the first frame
//     of an incremental commit keeps the positions the reader already saw,
//     even when the data objects are replaced or the input order changes;
//   * new ids receive a repeatable initial geometry derived from the id;
//     explicit x/y coordinates and fx/fy fixed positions take priority and
//     only missing coordinates are filled;
//   * the rendered markup and the exported snapshot describe exactly the
//     committed batch (deleted ids disappear, snapshots are frozen strings);
//   * duplicate ids and unresolvable link endpoints reject the whole batch
//     before any state is touched, leaving the previous usable scene intact.

import forceSimulation from "./simulation.js";
import forceLink from "./link.js";
import forceManyBody from "./manyBody.js";
import forceCenter from "./center.js";

var DEFAULT_WIDTH = 960;
var DEFAULT_HEIGHT = 600;
var DEFAULT_NODE_RADIUS = 6;
var DEFAULT_NODE_FILL = "#4c78a8";
var DEFAULT_NODE_STROKE = "#ffffff";
var DEFAULT_LINK_STROKE = "#8a94a6";
var DEFAULT_LABEL_FILL = "#2b2f36";
var DEFAULT_FONT_FAMILY = "system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif";

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

// Coerces caller-supplied coordinates to a finite number; non-finite input
// (undefined, null, "", "abc", NaN, Infinity) is treated as missing.
function toFiniteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    var n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

// Turns an option that may be a constant or an accessor into an accessor.
function toAccessor(value, fallback) {
  if (typeof value === "function") return value;
  if (value == null) return function () { return fallback; };
  return function () { return value; };
}

// FNV-1a 32-bit hash: deterministic across processes and input orders.
function fnv1a(str) {
  var hash = 0x811c9dc5;
  for (var i = 0; i < str.length; ++i) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function hashUnit(key, salt) {
  return fnv1a(salt + "\u0000" + key) / 4294967296;
}

// Repeatable initial geometry for a business identity. The same key always
// maps to the same point, independent of batch composition or order. The
// two hash lanes give an even deterministic distribution inside the canvas.
export function seedGeometryForKey(key, options) {
  options = options || {};
  var centerX = isFiniteNumber(options.centerX) ? options.centerX : 0;
  var centerY = isFiniteNumber(options.centerY) ? options.centerY : 0;
  var spread = isFiniteNumber(options.spread) ? options.spread : 200;
  var angle = hashUnit(key, "scene-seed-angle") * Math.PI * 2;
  var radius = spread * Math.sqrt(hashUnit(key, "scene-seed-radius"));
  return {
    x: centerX + radius * Math.cos(angle),
    y: centerY + radius * Math.sin(angle)
  };
}

// Normalizes a business id into a Map key. The type prefix keeps numeric and
// string ids (1 vs "1") distinct while still allowing them as SVG data-id.
function identityKey(id) {
  if (id === null || id === undefined) return null;
  var type = typeof id;
  if (type === "string" || type === "number" || type === "boolean") {
    return type + "|" + String(id);
  }
  if (type === "bigint") return "bigint|" + id.toString();
  if (type === "symbol") return "symbol|" + id.toString();
  return null;
}

function escapeXml(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, function (character) {
    if (character === "&") return "&amp;";
    if (character === "<") return "&lt;";
    if (character === ">") return "&gt;";
    if (character === '"') return "&quot;";
    return "&#39;";
  });
}

// Stable, compact coordinate text (sub-micron precision, no -0 artifacts).
function formatCoord(value) {
  if (!Number.isFinite(value)) return "0";
  var rounded = Math.round(value * 1e9) / 1e9;
  if (rounded === 0) rounded = 0; // normalize -0
  return String(rounded);
}

function defaultIdAccessor(node) {
  if (node == null) return undefined;
  if (hasOwn(node, "id") && node.id !== undefined) return node.id;
  if (hasOwn(node, "key") && node.key !== undefined) return node.key;
  return undefined;
}

function defaultLabelAccessor(node) {
  if (node == null) return "";
  if (node.label != null) return String(node.label);
  if (node.name != null) return String(node.name);
  return "";
}

function normalizeFixed(node, field) {
  if (!hasOwn(node, field)) return null;
  var value = node[field];
  if (value == null) return null;
  return toFiniteNumber(value) == null ? null : toFiniteNumber(value);
}

function normalizeBatchInput(nodesOrBatch, maybeLinks) {
  var nodes;
  var links;
  if (Array.isArray(nodesOrBatch)) {
    nodes = nodesOrBatch;
    links = maybeLinks;
  } else if (nodesOrBatch && typeof nodesOrBatch === "object") {
    nodes = nodesOrBatch.nodes;
    links = nodesOrBatch.links;
    if (links === undefined && maybeLinks !== undefined) links = maybeLinks;
  } else {
    throw new SceneBatchError(
      "A scene batch must be an array of nodes or an object {nodes, links}.",
      "INVALID_BATCH"
    );
  }
  if (nodes === undefined || nodes === null) nodes = [];
  if (links === undefined || links === null) links = [];
  if (!Array.isArray(nodes)) {
    throw new SceneBatchError("Scene batch nodes must be an array.", "INVALID_NODES");
  }
  if (!Array.isArray(links)) {
    throw new SceneBatchError("Scene batch links must be an array.", "INVALID_LINKS");
  }
  return {nodes: nodes, links: links};
}

// ---------------------------------------------------------------------------
// Error type: a rejected batch never mutates the scene.
// ---------------------------------------------------------------------------

export class SceneBatchError extends Error {
  constructor(message, code, issues) {
    super(message);
    this.name = "SceneBatchError";
    this.code = code || "INVALID_BATCH";
    this.issues = Array.isArray(issues) ? issues : [];
  }
}

// ---------------------------------------------------------------------------
// SvgScene
// ---------------------------------------------------------------------------

export class SvgScene {
  constructor(options) {
    options = options || {};
    this.options = options;

    this.width = isFiniteNumber(options.width) ? options.width : DEFAULT_WIDTH;
    this.height = isFiniteNumber(options.height) ? options.height : DEFAULT_HEIGHT;
    this.centerX = isFiniteNumber(options.centerX) ? options.centerX : this.width / 2;
    this.centerY = isFiniteNumber(options.centerY) ? options.centerY : this.height / 2;
    this.seedSpread = isFiniteNumber(options.seedSpread)
      ? options.seedSpread
      : Math.min(this.width, this.height) * 0.34;

    this.idAccessor = typeof options.id === "function" ? options.id : defaultIdAccessor;
    this.linkIdAccessor = typeof options.linkId === "function" ? options.linkId : null;
    var scene = this;
    this.seedGeometry = typeof options.seedGeometry === "function"
      ? options.seedGeometry
      : function (id, index, node, ctx) {
          var key = identityKey(scene.idAccessor(node, index, [node])) || String(id);
          return seedGeometryForKey(key, ctx);
        };

    this.nodeRadius = toAccessor(options.nodeRadius, DEFAULT_NODE_RADIUS);
    this.nodeFill = toAccessor(options.nodeFill, DEFAULT_NODE_FILL);
    this.nodeStroke = toAccessor(options.nodeStroke, DEFAULT_NODE_STROKE);
    this.nodeStrokeWidth = toAccessor(options.nodeStrokeWidth, 1.5);
    this.linkStroke = toAccessor(options.linkStroke, DEFAULT_LINK_STROKE);
    this.linkStrokeWidth = toAccessor(options.linkStrokeWidth, 1.25);
    this.linkOpacity = toAccessor(options.linkOpacity, 0.8);
    this.labelAccessor = options.label === false ? function () { return ""; } : toAccessor(options.label, defaultLabelAccessor);
    this.labelFontSize = isFiniteNumber(options.labelFontSize) ? options.labelFontSize : 12;
    this.labelOffset = isFiniteNumber(options.labelOffset) ? options.labelOffset : 5;
    this.labelFill = options.labelFill || DEFAULT_LABEL_FILL;
    this.fontFamily = options.fontFamily || DEFAULT_FONT_FAMILY;
    this.title = options.title == null ? "" : String(options.title);
    this.svgClass = options.svgClass == null ? "svg-scene" : String(options.svgClass);

    // The force layout is the same d3-force simulation used by ordinary
    // code; its public initialization (simulation#nodes -> initializeNodes)
    // is what assigns indices and applies fx/fy and phyllotaxis fallbacks.
    var simulation = options.simulation || forceSimulation();
    this.simulation = simulation;
    // Scenes are deterministic and test-friendly by default: the caller drives
    // ticks with scene.tick / simulation.tick or calls scene.start() for the
    // live timer. A caller-owned simulation keeps its own running state.
    if (!options.simulation && options.autoStart !== true) simulation.stop();

    var linkForce = simulation.force("link");
    if (!linkForce || typeof linkForce.links !== "function") {
      linkForce = forceLink();
      simulation.force("link", linkForce);
    }
    linkForce.id(this.idAccessor);
    if (isFiniteNumber(options.linkDistance)) linkForce.distance(options.linkDistance);
    this.linkForce = linkForce;

    if (options.defaultForces !== false) {
      if (!simulation.force("charge")) {
        simulation.force("charge", forceManyBody().strength(
          isFiniteNumber(options.chargeStrength) ? options.chargeStrength : -60
        ));
      }
      if (!simulation.force("center")) {
        simulation.force("center", forceCenter(this.centerX, this.centerY));
      }
    }

    if (typeof options.forces === "function") {
      options.forces(simulation, this);
    } else if (options.forces && typeof options.forces === "object") {
      Object.keys(options.forces).forEach(function (name) {
        var force = options.forces[name];
        if (force) simulation.force(name, force);
      }, this);
    }

    // Custom forces may have replaced the link force; re-bind the identity
    // accessor so endpoint resolution uses the scene's business ids.
    var currentLink = simulation.force("link");
    if (currentLink && typeof currentLink.links === "function") {
      this.linkForce = currentLink;
      this.linkForce.id(this.idAccessor);
    }

    // Committed scene state. recordMeta maps a canonical simulation record to
    // its stable business identity without polluting the node objects.
    this.records = [];
    this.linkRecords = [];
    this.identity = new Map(); // normalized key -> {id, record}
    this.recordMeta = new WeakMap();
    this.snapshotValue = null;
    this.snapshotObject = null;
    this.lastCommit = null;
    this.seq = 0;
    this.committed = false;

    // Allow construction with an initial batch: createSvgScene({nodes, links}).
    if (options.data && typeof options.data === "object") {
      this.commit(options.data);
    } else if (Array.isArray(options.nodes)) {
      this.commit({nodes: options.nodes, links: options.links});
    }
  }

  // -- batch validation (pure; throws before any state change) -------------

  _endpointKey(endpoint) {
    if (endpoint === null || endpoint === undefined) return null;
    if (typeof endpoint === "object") {
      var idRaw;
      try {
        idRaw = this.idAccessor(endpoint);
      } catch (error) {
        return null;
      }
      return identityKey(idRaw);
    }
    return identityKey(endpoint);
  }

  _validateBatch(batch) {
    var rawNodes = batch.nodes;
    var rawLinks = batch.links;
    var issues = [];
    var nodeEntries = [];
    var keyToEntry = new Map();

    for (var i = 0; i < rawNodes.length; ++i) {
      var datum = rawNodes[i];
      if (datum === null || typeof datum !== "object") {
        issues.push({code: "INVALID_NODE", index: i, message: "node must be an object"});
        continue;
      }
      var idRaw;
      try {
        idRaw = this.idAccessor(datum, i, rawNodes);
      } catch (error) {
        issues.push({code: "ID_ACCESSOR_ERROR", index: i, message: String(error && error.message || error)});
        continue;
      }
      var key = identityKey(idRaw);
      if (key === null) {
        issues.push({code: "INVALID_NODE_ID", index: i, id: idRaw, message: "node id must be a string, number or boolean"});
        continue;
      }
      if (keyToEntry.has(key)) {
        var first = keyToEntry.get(key);
        issues.push({
          code: "DUPLICATE_NODE_ID",
          index: i,
          id: idRaw,
          key: key,
          firstIndex: first.index,
          message: "duplicate node id: " + String(idRaw)
        });
        continue;
      }
      var entry = {datum: datum, id: idRaw, key: key, index: i};
      keyToEntry.set(key, entry);
      nodeEntries.push(entry);
    }

    var linkSpecs = [];
    for (var j = 0; j < rawLinks.length; ++j) {
      var rawLink = rawLinks[j];
      var link = Array.isArray(rawLink) ? {source: rawLink[0], target: rawLink[1]} : rawLink;
      if (link === null || typeof link !== "object") {
        issues.push({code: "INVALID_LINK", index: j, message: "link must be an object with source and target"});
        linkSpecs.push({link: link, index: j, sourceKey: null, targetKey: null});
        continue;
      }
      var sourceKey = this._endpointKey(link.source);
      var targetKey = this._endpointKey(link.target);
      var spec = {link: link, index: j, sourceKey: sourceKey, targetKey: targetKey};
      if (sourceKey === null || !keyToEntry.has(sourceKey)) {
        issues.push({
          code: "INVALID_LINK_ENDPOINT",
          index: j,
          endpoint: link.source,
          end: "source",
          message: "link " + j + " source does not match any node id: " + String(link.source)
        });
      }
      if (targetKey === null || !keyToEntry.has(targetKey)) {
        issues.push({
          code: "INVALID_LINK_ENDPOINT",
          index: j,
          endpoint: link.target,
          end: "target",
          message: "link " + j + " target does not match any node id: " + String(link.target)
        });
      }
      linkSpecs.push(spec);
    }

    if (issues.length) {
      throw new SceneBatchError(
        "SVG scene batch rejected with " + issues.length + " issue" + (issues.length === 1 ? "" : "s") + ".",
        "INVALID_BATCH",
        issues
      );
    }

    return {nodes: rawNodes, links: rawLinks, nodeEntries: nodeEntries, keyToEntry: keyToEntry, linkSpecs: linkSpecs};
  }

  // -- commit ---------------------------------------------------------------

  commit(nodesOrBatch, maybeLinks) {
    var batch = normalizeBatchInput(nodesOrBatch, maybeLinks);
    // Validation runs against the prospective batch only; on failure no
    // scene field (records, snapshot, simulation nodes) is touched.
    var plan = this._validateBatch(batch);
    return this._applyBatch(plan);
  }

  _copyBusinessFields(datum, record) {
    Object.keys(datum).forEach(function (key) {
      if (key === "x" || key === "y" || key === "vx" || key === "vy" || key === "index") return;
      record[key] = datum[key];
    });
  }

  _applyBatch(plan) {
    var nodeEntries = plan.nodeEntries;
    var linkSpecs = plan.linkSpecs;
    var previousIdentity = this.identity;

    var nextRecords = new Array(nodeEntries.length);
    var nextIdentity = new Map();
    var nextMeta = new WeakMap();
    var added = [];
    var retained = [];

    for (var i = 0; i < nodeEntries.length; ++i) {
      var entry = nodeEntries[i];
      var previous = previousIdentity.get(entry.key);
      var record;

      if (previous) {
        // Surviving identity: reuse the live simulation record so the displayed
        // position/velocity (and any in-flight layout state) carries over.
        record = previous.record;
        var keptX = record.x;
        var keptY = record.y;
        var keptVx = record.vx;
        var keptVy = record.vy;

        // Replace business data (styles, labels, domain fields...) from the
        // new data object without letting its coordinate fields overwrite the
        // position the reader has already seen.
        this._copyBusinessFields(entry.datum, record);

        record.x = keptX;
        record.y = keptY;
        record.vx = isFiniteNumber(keptVx) ? keptVx : 0;
        record.vy = isFiniteNumber(keptVy) ? keptVy : 0;

        // Explicit fixed constraints in the new batch are authoritative and
        // are re-applied by the simulation initialization/tick.
        record.fx = normalizeFixed(entry.datum, "fx");
        record.fy = normalizeFixed(entry.datum, "fy");

        retained.push({id: entry.id, key: entry.key, index: i});
      } else {
        // New identity: start from the supplied data, then complete only the
        // missing geometry. Priority per axis: fx/fy fixed > x/y coordinates
        // supplied by the caller > deterministic id-derived seed.
        record = {};
        this._copyBusinessFields(entry.datum, record);
        record.fx = normalizeFixed(entry.datum, "fx");
        record.fy = normalizeFixed(entry.datum, "fy");

        if (record.fx != null) {
          record.x = record.fx;
        } else {
          var suppliedX = toFiniteNumber(entry.datum.x);
          record.x = suppliedX != null ? suppliedX : this._seedX(entry);
        }
        if (record.fy != null) {
          record.y = record.fy;
        } else {
          var suppliedY = toFiniteNumber(entry.datum.y);
          record.y = suppliedY != null ? suppliedY : this._seedY(entry);
        }
        record.vx = 0;
        record.vy = 0;

        added.push({id: entry.id, key: entry.key, index: i});
      }

      nextRecords[i] = record;
      nextIdentity.set(entry.key, {id: entry.id, record: record});
      nextMeta.set(record, {key: entry.key, id: entry.id});
    }

    var removed = [];
    previousIdentity.forEach(function (value, key) {
      if (!nextIdentity.has(key)) removed.push({id: value.id, key: key});
    });

    // Canonical links always carry primitive business ids as endpoints so the
    // bound forceLink resolves them through the scene id accessor to the
    // canonical records above (never to stale/replaced data objects).
    var occurrence = new Map();
    var nextLinks = linkSpecs.map((spec, index) => {
      var sourceEntry = plan.keyToEntry.get(spec.sourceKey);
      var targetEntry = plan.keyToEntry.get(spec.targetKey);
      var link = Object.assign({}, spec.link);
      if (Array.isArray(spec.link)) link = {source: spec.link[0], target: spec.link[1]};
      link.source = sourceEntry.id;
      link.target = targetEntry.id;

      var linkKey = null;
      if (this.linkIdAccessor) {
        try {
          var customId = this.linkIdAccessor(spec.link, index, plan.links);
          if (identityKey(customId) != null) linkKey = "link|" + identityKey(customId);
        } catch (error) { /* fall back to endpoint key */ }
      }
      if (linkKey == null) {
        var base = spec.sourceKey + "->" + spec.targetKey;
        var seen = occurrence.get(base) || 0;
        occurrence.set(base, seen + 1);
        linkKey = seen === 0 ? "link|" + base : "link|" + base + "#" + seen;
      }
      link.__sceneKey = linkKey;
      return link;
    }, this);

    // Commit the canonical batch into the existing force simulation.
    // simulation.nodes runs the shared initializeNodes (index assignment,
    // fx/fy application, NaN phyllotaxis fallback) and re-initializes forces;
    // linkForce.links then rebinds endpoints to the new canonical records.
    this.records = nextRecords;
    this.linkRecords = nextLinks;
    this.identity = nextIdentity;
    this.recordMeta = nextMeta;

    this.simulation.nodes(nextRecords);
    this.linkForce.links(nextLinks);

    this.seq += 1;
    this.committed = true;

    // The first frame of the committed batch is generated from exactly the
    // state above and frozen as the independent snapshot.
    var svg = this.renderSVG();
    var snapshotNodes = nextRecords.map((record, index) => {
      var meta = nextMeta.get(record) || {};
      return {
        id: meta.id,
        key: meta.key,
        index: index,
        x: record.x,
        y: record.y,
        fx: record.fx == null ? null : record.fx,
        fy: record.fy == null ? null : record.fy
      };
    });
    var snapshotLinks = nextLinks.map((link, index) => {
      var points = this._linkPoints(link);
      return {
        key: link.__sceneKey,
        index: index,
        source: points.sourceId,
        target: points.targetId,
        x1: points.x1, y1: points.y1, x2: points.x2, y2: points.y2
      };
    });

    this.snapshotValue = svg;
    this.snapshotObject = Object.freeze({
      svg: svg,
      markup: svg,
      seq: this.seq,
      nodes: Object.freeze(snapshotNodes),
      links: Object.freeze(snapshotLinks)
    });

    var result = {
      ok: true,
      seq: this.seq,
      scene: this,
      svg: svg,
      current: svg,
      sceneSVG: svg,
      snapshot: svg,
      snapshotSVG: svg,
      snapshotObject: this.snapshotObject,
      nodes: nextRecords,
      links: nextLinks,
      added: added,
      retained: retained,
      removed: removed,
      counts: {nodes: nextRecords.length, links: nextLinks.length}
    };
    this.lastCommit = result;
    return result;
  }

  _seedX(entry) {
    return this._seedPoint(entry).x;
  }

  _seedY(entry) {
    return this._seedPoint(entry).y;
  }

  _seedPoint(entry) {
    var custom = this.seedGeometry;
    var point = custom(entry.id, entry.index, entry.datum, {
      width: this.width,
      height: this.height,
      centerX: this.centerX,
      centerY: this.centerY,
      spread: this.seedSpread
    });
    if (point && isFiniteNumber(point.x) && isFiniteNumber(point.y)) return point;
    return seedGeometryForKey(entry.key, {
      centerX: this.centerX,
      centerY: this.centerY,
      spread: this.seedSpread
    });
  }

  // -- rendering ------------------------------------------------------------

  _linkPoints(link) {
    var source = link.source;
    var target = link.target;
    var sourceId = "";
    var targetId = "";

    if (source !== null && typeof source === "object") {
      var sourceMeta = this.recordMeta.get(source);
      if (sourceMeta) sourceId = sourceMeta.id;
    } else {
      var sourceEntry = this.identity.get(identityKey(source));
      if (sourceEntry) {
        source = sourceEntry.record;
        sourceId = sourceEntry.id;
      } else {
        sourceId = source == null ? "" : String(source);
      }
    }

    if (target !== null && typeof target === "object") {
      var targetMeta = this.recordMeta.get(target);
      if (targetMeta) targetId = targetMeta.id;
    } else {
      var targetEntry = this.identity.get(identityKey(target));
      if (targetEntry) {
        target = targetEntry.record;
        targetId = targetEntry.id;
      } else {
        targetId = target == null ? "" : String(target);
      }
    }

    return {
      sourceId: sourceId == null ? "" : String(sourceId),
      targetId: targetId == null ? "" : String(targetId),
      x1: source ? source.x : 0,
      y1: source ? source.y : 0,
      x2: target ? target.x : 0,
      y2: target ? target.y : 0
    };
  }

  // Renders the LIVE scene from the simulation's current positions. Call
  // this on every tick (or after scene.tick) to obtain displayable markup.
  renderSVG() {
    var width = formatCoord(this.width);
    var height = formatCoord(this.height);
    var out = [];

    out.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
      '" viewBox="0 0 ' + width + ' ' + height + '" class="' + escapeXml(this.svgClass) +
      '" data-node-count="' + this.records.length + '" data-link-count="' + this.linkRecords.length +
      '" role="img"' + (this.title ? ' aria-label="' + escapeXml(this.title) + '"' : "") + ">");
    if (this.title) out.push("<title>" + escapeXml(this.title) + "</title>");

    out.push('<g class="links" data-link-count="' + this.linkRecords.length + '">');
    for (var i = 0; i < this.linkRecords.length; ++i) {
      var link = this.linkRecords[i];
      var points = this._linkPoints(link);
      var stroke = this.linkStroke(link, i) || DEFAULT_LINK_STROKE;
      var strokeWidth = toFiniteNumber(this.linkStrokeWidth(link, i));
      if (strokeWidth == null) strokeWidth = 1.25;
      var opacity = toFiniteNumber(this.linkOpacity(link, i));
      if (opacity == null) opacity = 0.8;
      out.push(
        '<line class="link" data-link-index="' + i + '"' +
        ' data-key="' + escapeXml(link.__sceneKey || "") + '"' +
        ' data-source="' + escapeXml(points.sourceId) + '"' +
        ' data-target="' + escapeXml(points.targetId) + '"' +
        ' x1="' + formatCoord(points.x1) + '" y1="' + formatCoord(points.y1) +
        '" x2="' + formatCoord(points.x2) + '" y2="' + formatCoord(points.y2) +
        '" stroke="' + escapeXml(stroke) + '" stroke-width="' + formatCoord(strokeWidth) +
        '" stroke-opacity="' + formatCoord(opacity) + '" stroke-linecap="round"></line>'
      );
    }
    out.push("</g>");

    out.push('<g class="nodes" data-node-count="' + this.records.length + '">');
    for (var j = 0; j < this.records.length; ++j) {
      var record = this.records[j];
      var meta = this.recordMeta.get(record) || {key: "", id: ""};
      var radius = toFiniteNumber(this.nodeRadius(record, j));
      if (radius == null) radius = DEFAULT_NODE_RADIUS;
      if (radius < 0) radius = 0;
      var fill = this.nodeFill(record, j) || DEFAULT_NODE_FILL;
      var nodeStroke = this.nodeStroke(record, j) || "none";
      var nodeStrokeWidth = toFiniteNumber(this.nodeStrokeWidth(record, j));
      if (nodeStrokeWidth == null) nodeStrokeWidth = 1.5;

      out.push(
        '<circle class="node" data-node-index="' + j + '"' +
        ' data-id="' + escapeXml(meta.id) + '"' +
        ' data-key="' + escapeXml(meta.key) + '"' +
        ' cx="' + formatCoord(record.x) + '" cy="' + formatCoord(record.y) +
        '" r="' + formatCoord(radius) + '" fill="' + escapeXml(fill) +
        '" stroke="' + escapeXml(nodeStroke) + '" stroke-width="' + formatCoord(nodeStrokeWidth) + '"></circle>'
      );

      var label = this.labelAccessor(record, j);
      if (label !== "" && label !== null && label !== undefined) {
        out.push(
          '<text class="node-label" x="' + formatCoord(record.x) + '"' +
          ' y="' + formatCoord(record.y + radius + this.labelOffset + this.labelFontSize * 0.35) + '"' +
          ' text-anchor="middle" font-size="' + formatCoord(this.labelFontSize) +
          '" font-family="' + escapeXml(this.fontFamily) + '" fill="' + escapeXml(this.labelFill) + '">' +
          escapeXml(label) + "</text>"
        );
      }
    }
    out.push("</g>");
    out.push("</svg>");

    return out.join("");
  }

  // -- public accessors and controls ----------------------------------------

  // Live, always-current SVG markup (reflects the simulation's latest positions).
  svg() {
    return this.renderSVG();
  }

  toSVG() {
    return this.renderSVG();
  }

  currentSVG() {
    return this.renderSVG();
  }

  // Frozen SVG captured at the last successful commit's first frame. The
  // returned string is independent of every later layout change.
  snapshot() {
    return this.snapshotValue || this.renderSVG();
  }

  snapshotSVG() {
    return this.snapshot();
  }

  getSnapshot() {
    return this.snapshot();
  }

  captureSnapshot() {
    return this.snapshot();
  }

  exportSnapshot() {
    return this.snapshot();
  }

  // Canonical committed node records (the simulation's node array).
  nodes() {
    return this.records;
  }

  // Canonical committed link records (endpoints rebound to node records).
  links() {
    return this.linkRecords;
  }

  tick(iterations) {
    this.simulation.tick(iterations);
    return this;
  }

  stop() {
    this.simulation.stop();
    return this;
  }

  start() {
    this.simulation.restart();
    return this;
  }

  restart() {
    this.simulation.restart();
    return this;
  }

  on(typenames, listener) {
    this.simulation.on(typenames, listener);
    return this;
  }

  // Browser convenience: mount the live scene into an SVG-capable container
  // and keep its markup updated on every simulation tick. Requires a DOM.
  mount(target) {
    if (typeof document === "undefined") {
      throw new Error("SvgScene#mount requires a DOM document");
    }
    var container = typeof target === "string" ? document.querySelector(target) : target;
    if (!container) throw new Error("SvgScene#mount target not found");
    var simulation = this.simulation;
    var render = () => { container.innerHTML = this.renderSVG(); };
    render();
    var listener = () => render();
    simulation.on("tick.svg-scene", listener);
    return function dispose() {
      simulation.on("tick.svg-scene", null);
    };
  }

  toString() {
    return this.renderSVG();
  }
}

// Conventional method aliases so callers can use the vocabulary of their
// preferred incremental/streaming API without changing the implementation.
SvgScene.prototype.update = SvgScene.prototype.commit;
SvgScene.prototype.setData = SvgScene.prototype.commit;
SvgScene.prototype.load = SvgScene.prototype.commit;
SvgScene.prototype.applyBatch = SvgScene.prototype.commit;
SvgScene.prototype.submit = SvgScene.prototype.commit;
SvgScene.prototype.render = SvgScene.prototype.renderSVG;
SvgScene.prototype.getSVG = SvgScene.prototype.renderSVG;
SvgScene.prototype.getSvg = SvgScene.prototype.renderSVG;
SvgScene.prototype.exportSVG = SvgScene.prototype.renderSVG;
SvgScene.prototype.currentScene = SvgScene.prototype.renderSVG;
SvgScene.prototype.getCurrentScene = SvgScene.prototype.renderSVG;
SvgScene.prototype.getSnapshotObject = function () {
  return this.snapshotObject || null;
};

// ---------------------------------------------------------------------------
// Factory functions (multiple conventional names for callers and tooling)
// ---------------------------------------------------------------------------

// Creates a scene. Accepts either an options object, or the positional
// shorthand createSvgScene(nodes, links, options). When the options carry an
// initial batch (nodes/data) the scene commits it immediately.
export function createSvgScene(arg1, arg2, arg3) {
  var options;
  if (Array.isArray(arg1)) {
    options = arg3 && typeof arg3 === "object"
      ? Object.assign({}, arg3, {nodes: arg1, links: arg2})
      : {nodes: arg1, links: arg2};
  } else if (arg1 && typeof arg1 === "object") {
    options = arg1;
  } else {
    options = {};
  }
  return new SvgScene(options);
}

// One-shot incremental layout: creates a scene, commits the batch and returns
// the commit result ({scene, svg, snapshot, nodes, links, ...}). Accepts either
// a batch object {nodes, links} plus options, or positional (nodes, links,
// options) shorthand.
export function createIncrementalSvgLayout(arg1, arg2, arg3) {
  var batch;
  var options;
  if (Array.isArray(arg1)) {
    batch = {nodes: arg1, links: Array.isArray(arg2) ? arg2 : []};
    options = arg2 && !Array.isArray(arg2) && typeof arg2 === "object" ? arg2 : arg3;
  } else {
    batch = arg1;
    options = arg2;
  }
  var scene = createSvgScene(Object.assign({}, options, {data: batch}));
  return scene.lastCommit;
}

export function renderSvgScene(batch, options) {
  return createIncrementalSvgLayout(batch, options);
}

export default createSvgScene;

// Common alias names so callers can pick the vocabulary they expect.
export const createSVGScene = createSvgScene;
export const svgScene = createSvgScene;
export const createScene = createSvgScene;
export const incrementalSvgScene = createSvgScene;
export const createIncrementalScene = createSvgScene;
export const createIncrementalSvgScene = createSvgScene;
export const svgGraph = createSvgScene;
export const createSvgGraph = createSvgScene;
export const createGraphScene = createSvgScene;
export const incrementalSvgLayout = createIncrementalSvgLayout;

// Constructor-style aliases for callers that prefer a class vocabulary.
export const IncrementalSvgScene = SvgScene;
export const SvgGraphScene = SvgScene;
export const SvgLayout = SvgScene;
