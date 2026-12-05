// Concentric-ring scene geometry.
//
// A ring scene assigns nodes to categories ("rings"). Each ring has a center
// ⟨x,y⟩ and a radius. Given a transition progress t in [0,1], every ring’s
// center and radius move linearly from a source geometry to a target geometry,
// and each node keeps the azimuth (angle) it had relative to its ring’s center.
// The node’s radial distance is expressed as a fraction of the ring radius, so
// a ring that collapses to its center carries its nodes with it and expanding
// it again restores their bearings.
//
// The scene is deliberately separate from the radial force: the radial force
// relaxes nodes towards a circle over many ticks, whereas this scene computes
// the exact position of the rings, nodes and links at a caller-supplied
// progress. Both can be used together (see scene.force), but forceRadial’s
// interface is untouched.
//
// Retargeting mid-transition rebases the source geometry onto whatever is
// currently visible, so there is never a jump: the new transition starts at
// the frame the viewer is looking at.

import * as transforms from "./transform.js";

var epsilon = 1e-9,
    goldenAngle = Math.PI * (3 - Math.sqrt(5));

function finite(value, name) {
  var n = +value;
  if (!isFinite(n)) throw new TypeError(name + " must be a finite number");
  return n;
}

function nonNegative(value, name) {
  var n = finite(value, name);
  if (n < 0) throw new TypeError(name + " must be non-negative");
  return n;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function idOf(value) {
  return value == null ? null : "" + value;
}

function escapeAttribute(value) {
  return ("" + value)
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
}

function angleOf(dx, dy, fallback) {
  if (dx === 0 && dy === 0) return fallback;
  var angle = Math.atan2(dy, dx);
  return isFinite(angle) ? angle : fallback;
}

// Normalizes one complete ring configuration. Only fields that are present are
// read when `partial` is true, so the same function can validate a complete
// ring set and a retarget configuration.
function normalizeRing(config, partial) {
  if (config == null || typeof config !== "object") {
    throw new TypeError("ring configuration must be an object");
  }

  var ring = config,
      id = ring.id;

  if (id == null) id = ring.category;
  if (id == null) id = ring.name;

  if (id == null) {
    if (ring.index == null) throw new Error("ring configuration is missing an id");
    id = ring.index;
  }

  id = idOf(id);
  if (id === "null" || id === "undefined") throw new Error("ring configuration is missing an id");

  var center = Array.isArray(ring.center) ? ring.center : null,
      hasX = ring.x != null || ring.cx != null || center != null,
      hasY = ring.y != null || ring.cy != null || (center != null && center.length > 1),
      out = {id: id};

  if (hasX) out.x = finite(ring.x != null ? ring.x : ring.cx != null ? ring.cx : center[0], "ring " + id + " x");
  if (hasY) out.y = finite(ring.y != null ? ring.y : ring.cy != null ? ring.cy : center[1], "ring " + id + " y");
  if (ring.radius != null) out.radius = nonNegative(ring.radius, "ring " + id + " radius");

  if (!partial) {
    if (!hasX) out.x = 0;
    if (!hasY) out.y = 0;
    if (ring.radius == null) out.radius = 0;
  }

  return out;
}

// Coerces an array of configurations or an object keyed by ring id into a map
// of partial configurations. The whole batch is validated before the caller
// commits anything, so an invalid orbit configuration cannot leave a
// half-applied update behind.
function normalizeTargets(target) {
  var map = new Map(), i, n, ring, key, value;

  if (Array.isArray(target)) {
    for (i = 0, n = target.length; i < n; ++i) {
      ring = normalizeRing(target[i], true);
      if (map.has(ring.id)) throw new Error("duplicate ring in target: " + ring.id);
      map.set(ring.id, ring);
    }
  } else if (target != null && typeof target === "object") {
    for (key in target) if (Object.prototype.hasOwnProperty.call(target, key)) {
      value = target[key];
      if (value == null || typeof value === "number") {
        // A bare number is interpreted as the new radius.
        map.set(idOf(key), {id: idOf(key), radius: nonNegative(value, "ring " + key + " radius")});
      } else {
        ring = normalizeRing(Object.assign({}, value, {id: key}), true);
        ring.id = idOf(key);
        map.set(ring.id, ring);
      }
    }
  } else {
    throw new TypeError("target must be an array or an object of ring configurations");
  }

  return map;
}

export default function(rings) {
  var nodes = [],
      links = [],
      ringAccessor = defaultRing,
      ringMap = new Map(),
      entries = [],
      matrix = null,
      progress = 0;

  function defaultRing(d) {
    return d.ring != null ? d.ring : d.category;
  }

  function assignmentOf(node, i, nodeList) {
    var value = ringAccessor(node, i, nodeList);

    if (value == null) return null;
    if (typeof value === "object") {
      var id = value.id != null ? value.id : value.ring != null ? value.ring : value.category;
      if (id == null) return null;
      return {id: idOf(id), angle: value.angle};
    }
    return {id: idOf(value), angle: node.angle};
  }

  function visibleRing(ring, t) {
    return {
      x: lerp(ring.fromX, ring.toX, t),
      y: lerp(ring.fromY, ring.toY, t),
      radius: lerp(ring.fromRadius, ring.toRadius, t)
    };
  }

  // A node’s visible position is the visible ring center plus an azimuth and a
  // radial fraction. At radius zero every node sits exactly on the center,
  // which is also why the angle and fraction must be stored rather than
  // recomputed from the (now degenerate) position.
  function visibleNode(entry, t, map) {
    if (entry.id == null) return {x: entry.node.x, y: entry.node.y, active: false};
    var ring = map.get(entry.id);
    if (!ring) return {x: entry.node.x, y: entry.node.y, active: false, pending: true};
    var center = visibleRing(ring, t),
        radius = center.radius * entry.fraction;
    return {
      x: center.x + radius * Math.cos(entry.angle),
      y: center.y + radius * Math.sin(entry.angle),
      active: true,
      radius: radius
    };
  }

  // Builds node entries from the current node list and ring map. `previous`
  // supplies azimuths and radial fractions for the same node (matched by
  // object identity, then by index), so a collapsed ring remembers its
  // bearings and a pending transition keeps its exact visible geometry.
  function previousEntryFor(node, i, previous) {
    if (!previous) return null;
    if (previous.nodeByObject && previous.nodeByObject.has(node)) return previous.nodeByObject.get(node);
    // A replaced data object keeps its bearing when it carries the same
    // business id.
    if (previous.idByNode && node != null && node.id != null && previous.idByNode.has(idOf(node.id))) {
      return previous.idByNode.get(idOf(node.id));
    }
    var entry = previous[i];
    return entry && entry.node === node ? entry : null;
  }

  function buildEntries(nodeList, map, t, previous) {
    var next = new Array(nodeList.length),
        counts = new Map(),
        nodeByObject = new Map(),
        i, n, node, assignment, previousEntry, ring, center, dx, dy, distance, fallback, fraction;

    for (i = 0, n = nodeList.length; i < n; ++i) {
      node = nodeList[i];
      assignment = assignmentOf(node, i, nodeList);
      previousEntry = previousEntryFor(node, i, previous);

      if (assignment == null) {
        next[i] = {node: node, index: i, id: null, angle: 0, fraction: 0};
        nodeByObject.set(node, next[i]);
        continue;
      }
      if (!map.has(assignment.id)) {
        // A ring not yet supplied: remember the requested category and keep
        // the node where it is until the ring appears.
        next[i] = {
          node: node,
          index: i,
          id: assignment.id,
          angle: isFinite(assignment.angle) ? +assignment.angle : (previousEntry && isFinite(previousEntry.angle) ? previousEntry.angle : i * goldenAngle),
          fraction: previousEntry && isFinite(previousEntry.fraction) ? previousEntry.fraction : 1,
          pending: true
        };
        nodeByObject.set(node, next[i]);
        continue;
      }

      ring = map.get(assignment.id);
      center = visibleRing(ring, t);
      fallback = isFinite(assignment.angle) ? +assignment.angle : i * goldenAngle;
      if (previousEntry && previousEntry.id === assignment.id && isFinite(previousEntry.angle)) {
        fallback = previousEntry.angle;
      }

      // The same node object already mapped to the same ring: keep the stored
      // bearing and radial fraction, which may encode the exact visible
      // geometry of a collapsed or mid-transition frame. Re-deriving them from
      // the node’s possibly stale position would re-scatter the layout on
      // re-adoption (for example when the force adapter is initialized). The
      // exception is an entry that was waiting for its ring: now that the ring
      // exists, the node’s actual position determines its bearing.
      if (previousEntry && previousEntry.node === node && previousEntry.id === assignment.id
          && !previousEntry.pending
          && isFinite(previousEntry.angle) && isFinite(previousEntry.fraction)) {
        next[i] = {
          node: node,
          index: i,
          id: assignment.id,
          angle: previousEntry.angle,
          fraction: previousEntry.fraction,
          count: counts.get(assignment.id) || 0
        };
        counts.set(assignment.id, next[i].count + 1);
        nodeByObject.set(node, next[i]);
        continue;
      }

      if (node.x != null && node.y != null) {
        dx = +node.x - center.x;
        dy = +node.y - center.y;
        distance = Math.sqrt(dx * dx + dy * dy);
        fraction = center.radius > epsilon ? distance / center.radius : (previousEntry && isFinite(previousEntry.fraction) ? previousEntry.fraction : 1);
        next[i] = {
          node: node,
          index: i,
          id: assignment.id,
          angle: distance < epsilon ? fallback : angleOf(dx, dy, fallback),
          fraction: fraction,
          count: counts.get(assignment.id) || 0
        };
      } else {
        next[i] = {
          node: node,
          index: i,
          id: assignment.id,
          angle: fallback,
          fraction: previousEntry && isFinite(previousEntry.fraction) ? previousEntry.fraction : 1,
          count: counts.get(assignment.id) || 0
        };
      }
      counts.set(assignment.id, next[i].count + 1);
      nodeByObject.set(node, next[i]);
    }

    next.nodeByObject = nodeByObject;
    var idByNode = new Map();
    for (i = 0, n = next.length; i < n; ++i) {
      node = next[i].node;
      if (node != null && node.id != null && !idByNode.has(idOf(node.id)) && next[i].id != null) {
        idByNode.set(idOf(node.id), next[i]);
      }
    }
    next.idByNode = idByNode;
    return next;
  }

  function linkEndpoint(link, endpoint, nodeFrames, nodeByObject, nodeById) {
    var candidate = endpoint;
    if (typeof candidate === "string" || typeof candidate === "number") {
      // Numeric indices address the node array; other scalars are business
      // identifiers resolved against the same id used by the ring accessor.
      var index = typeof candidate === "number" ? candidate : +candidate;
      if (index >= 0 && index < nodes.length && (typeof candidate === "number" || "" + index === candidate)) {
        candidate = nodes[index];
      }
      if (typeof candidate !== "object" || candidate == null) candidate = nodeById.get(idOf(endpoint));
    }
    if (candidate == null) throw new Error("link endpoint does not resolve to a node");
    var frame = nodeByObject.get(candidate);
    if (frame) return frame;
    if (candidate.x != null && candidate.y != null) {
      return {x: +candidate.x, y: +candidate.y, ring: candidate.ring == null ? candidate.category : candidate.ring};
    }
    throw new Error("link endpoint does not resolve to a positioned node");
  }

  function frameAt(t) {
    var frameRings = [],
        frameNodes = new Array(entries.length),
        frameLinks = new Array(links.length),
        nodeByObject = new Map(),
        i, n, entry, visible, nodeFrame, link, source, target;

    ringMap.forEach(function(ring, id) {
      var current = visibleRing(ring, t);
      frameRings.push({
        id: id,
        x: current.x,
        y: current.y,
        radius: current.radius,
        from: {x: ring.fromX, y: ring.fromY, radius: ring.fromRadius},
        to: {x: ring.toX, y: ring.toY, radius: ring.toRadius}
      });
    });

    // Map business identifiers to their nodes so links may use either the
    // node object or its id.
    var nodeById = new Map();
    for (i = 0, n = entries.length; i < n; ++i) {
      entry = entries[i];
      visible = visibleNode(entry, t, ringMap);
      nodeFrame = {
        node: entry.node,
        index: i,
        ring: entry.id,
        x: visible.x,
        y: visible.y,
        active: visible.active,
        angle: entry.angle,
        radius: visible.active ? visible.radius : null
      };
      frameNodes[i] = nodeFrame;
      nodeByObject.set(entry.node, nodeFrame);
      var nodeId = entry.node != null && entry.node.id != null ? idOf(entry.node.id) : null;
      if (nodeId != null && !nodeById.has(nodeId)) nodeById.set(nodeId, entry.node);
    }

    // The reported frame carries both scene-space coordinates and their
    // geometric image under the scene's transform chain, so a caller can ask
    // for either without re-deriving the nesting.
    if (matrix) {
      var m = transforms.compose(matrix);
      for (i = 0, n = frameRings.length; i < n; ++i) {
        var worldRing = transforms.apply(m, frameRings[i].x, frameRings[i].y);
        frameRings[i].worldX = worldRing.x;
        frameRings[i].worldY = worldRing.y;
        // A circle of radius r maps to an ellipse whose semi-axis magnitudes
        // are r·|(a,b)| and r·|(c,d)| (the images of the unit basis vectors).
        frameRings[i].worldRadius = frameRings[i].radius * Math.sqrt(m.a * m.a + m.b * m.b);
        frameRings[i].worldRadiusX = frameRings[i].radius * Math.sqrt(m.a * m.a + m.b * m.b);
        frameRings[i].worldRadiusY = frameRings[i].radius * Math.sqrt(m.c * m.c + m.d * m.d);
      }
      for (i = 0, n = frameNodes.length; i < n; ++i) {
        var worldNode = transforms.apply(m, frameNodes[i].x, frameNodes[i].y);
        frameNodes[i].worldX = worldNode.x;
        frameNodes[i].worldY = worldNode.y;
      }
    }

    for (i = 0, n = links.length; i < n; ++i) {
      link = links[i];
      source = linkEndpoint(link, link.source, frameNodes, nodeByObject, nodeById);
      target = linkEndpoint(link, link.target, frameNodes, nodeByObject, nodeById);
      frameLinks[i] = {
        link: link,
        source: source.node,
        target: target.node,
        x1: source.x,
        y1: source.y,
        x2: target.x,
        y2: target.y
      };
      if (matrix) {
        var worldSource = transforms.apply(m, source.x, source.y),
            worldTarget = transforms.apply(m, target.x, target.y);
        frameLinks[i].worldX1 = worldSource.x;
        frameLinks[i].worldY1 = worldSource.y;
        frameLinks[i].worldX2 = worldTarget.x;
        frameLinks[i].worldY2 = worldTarget.y;
      }
    }

    return {
      progress: t,
      rings: frameRings,
      nodes: frameNodes,
      links: frameLinks
    };
  }

  function scene() {}

  scene.progress = function(_) {
    if (!arguments.length) return progress;
    progress = Math.max(0, Math.min(1, finite(_, "progress")));
    return scene;
  };

  scene.rings = function(_) {
    if (!arguments.length) {
      var current = [];
      ringMap.forEach(function(ring, id) {
        current.push({id: id, x: ring.toX, y: ring.toY, radius: ring.toRadius});
      });
      return current;
    }

    if (!Array.isArray(_)) throw new TypeError("rings must be an array");

    // Validate the complete batch before mutating any state.
    var nextMap = new Map(),
        normalized = new Array(_.length),
        i, n, ring, nextEntries;

    for (i = 0, n = _.length; i < n; ++i) {
      ring = normalizeRing(_[i], false);
      if (nextMap.has(ring.id)) throw new Error("duplicate ring id: " + ring.id);
      nextMap.set(ring.id, ring);
      normalized[i] = ring;
    }

    // Nodes are validated against the new ring set before state changes. A
    // node may name a ring that is not in this batch if that ring is pending
    // (for example a scene constructed before any rings are supplied, or a
    // ring withheld from the batch); such entries remain inactive until the
    // ring exists, so a caller can declare rings incrementally.
    var nextRingMap = new Map();
    for (i = 0, n = normalized.length; i < n; ++i) {
      ring = normalized[i];
      nextRingMap.set(ring.id, {
        id: ring.id,
        fromX: ring.x, fromY: ring.y, fromRadius: ring.radius,
        toX: ring.x, toY: ring.y, toRadius: ring.radius
      });
    }

    nextEntries = buildEntries(nodes, nextRingMap, 0, entries);

    ringMap = nextRingMap;
    entries = nextEntries;
    progress = 0;
    return scene;
  };

  scene.target = function(target) {
    if (!arguments.length) {
      var result = {};
      ringMap.forEach(function(ring, id) {
        result[id] = {x: ring.toX, y: ring.toY, radius: ring.toRadius};
      });
      return result;
    }

    var targets = normalizeTargets(target),
        nextRings = new Map(),
        nextEntries = new Array(entries.length),
        nodeByObject = new Map(),
        idByNode = new Map(),
        i, n, entry, ring, visible, center, dx, dy, distance, angle, fraction;

    // Validate ids before touching the scene.
    targets.forEach(function(value, key) {
      if (!ringMap.has(key)) throw new Error("unknown ring in target: " + key);
    });

    // Freeze the currently visible geometry. The new transition starts from
    // exactly this frame, so a retarget never re-scatters the nodes.
    for (i = 0, n = entries.length; i < n; ++i) {
      entry = entries[i];
      if (entry.id == null) {
        nextEntries[i] = entry;
        nodeByObject.set(entry.node, entry);
        continue;
      }
      ring = ringMap.get(entry.id);
      if (!ring) {
        // The ring is not present yet; keep the pending entry as-is.
        nextEntries[i] = entry;
        nodeByObject.set(entry.node, entry);
        continue;
      }
      center = visibleRing(ring, progress);
      visible = visibleNode(entry, progress, ringMap);
      dx = visible.x - center.x;
      dy = visible.y - center.y;
      distance = Math.sqrt(dx * dx + dy * dy);
      angle = distance < epsilon ? entry.angle : angleOf(dx, dy, entry.angle);
      fraction = center.radius > epsilon
          ? distance / center.radius
          : (isFinite(entry.fraction) ? entry.fraction : 1);
      nextEntries[i] = {
        node: entry.node,
        index: entry.index,
        id: entry.id,
        angle: angle,
        fraction: fraction,
        count: entry.count
      };
      nodeByObject.set(entry.node, nextEntries[i]);
      if (entry.node != null && entry.node.id != null) idByNode.set(idOf(entry.node.id), nextEntries[i]);
    }

    ringMap.forEach(function(ring, key) {
      var current = visibleRing(ring, progress),
          update = targets.get(key);
      // Unspecified components keep the ring’s previous *target*, not the
      // instantaneous visible value: the visible value becomes the new source,
      // so reusing it would silently cancel a transition that is under way.
      nextRings.set(key, {
        id: key,
        fromX: current.x,
        fromY: current.y,
        fromRadius: current.radius,
        toX: update != null && update.x != null ? update.x : ring.toX,
        toY: update != null && update.y != null ? update.y : ring.toY,
        toRadius: update != null && update.radius != null ? update.radius : ring.toRadius
      });
    });

    nextEntries.nodeByObject = nodeByObject;
    nextEntries.idByNode = idByNode;
    ringMap = nextRings;
    entries = nextEntries;
    progress = 0;
    return scene;
  };

  scene.ringCenter = function(id, x, y) {
    id = idOf(id);
    if (arguments.length !== 2 && arguments.length !== 3 && !ringMap.has(id)) throw new Error("unknown ring: " + id);
    if (arguments.length === 1) {
      var current = visibleRing(ringMap.get(id), progress);
      return [current.x, current.y];
    }
    if (arguments.length === 2) {
      if (Array.isArray(x)) {
        if (x.length < 2) throw new TypeError("center must have an x and y");
        return scene.ringCenter(id, x[0], x[1]);
      }
      throw new TypeError("ringCenter expects x and y");
    }
    var change = {};
    change[id] = {x: finite(x, "ring " + id + " x"), y: finite(y, "ring " + id + " y")};
    scene.target(change);
    return scene;
  };

  scene.ringRadius = function(id, _) {
    id = idOf(id);
    if (arguments.length === 1 && !ringMap.has(id)) throw new Error("unknown ring: " + id);
    if (arguments.length === 1) return visibleRing(ringMap.get(id), progress).radius;
    if (arguments.length !== 2) throw new TypeError("ringRadius expects one radius");
    var change = {};
    change[id] = {radius: nonNegative(_, "ring " + id + " radius")};
    scene.target(change);
    return scene;
  };

  scene.node = function(_) {
    if (!arguments.length) return ringAccessor;
    var savedAccessor = ringAccessor,
        accessor = ringAccessor;
    if (_ == null) accessor = defaultRing;
    else if (typeof _ === "function") accessor = _;
    else if (typeof _ === "string" || typeof _ === "number") {
      var key = _;
      accessor = function(d) { return d[key]; };
    } else throw new TypeError("node accessor must be a function or a property name");

    // Build against the candidate accessor first; an invalid mapping (for
    // example a node naming an unknown category) must not replace the
    // currently visible scene.
    var nextEntries;
    ringAccessor = accessor;
    try {
      nextEntries = buildEntries(nodes, ringMap, progress, entries);
    } catch (error) {
      ringAccessor = savedAccessor;
      throw error;
    }
    entries = nextEntries;
    return scene;
  };

  scene.nodes = function(_) {
    if (!arguments.length) return nodes;
    if (!Array.isArray(_)) throw new TypeError("nodes must be an array");
    var nextEntries = buildEntries(_, ringMap, progress, entries);
    nodes = _;
    entries = nextEntries;
    return scene;
  };

  scene.links = function(_) {
    if (!arguments.length) return links;
    if (!Array.isArray(_)) throw new TypeError("links must be an array");
    links = _;
    return scene;
  };

  // SVG transform strings, matrices, or six-element arrays. The geometry
  // reported by frame()/world() and the exported SVG both use this hierarchy;
  // passing a non-invertible chain (for example a zero scale) is rejected
  // without disturbing the current scene.
  scene.matrix = function(_) {
    if (!arguments.length) return matrix;
    var next = _ == null ? null : transforms.chain(_),
        composed = transforms.compose(next || []);
    if (!transforms.invert(composed)) throw new TypeError("scene transform must be invertible");
    matrix = next;
    return scene;
  };

  // Returns the current frame with each ring, node and link endpoint mapped
  // through the scene transform chain. On an invertible chain this is exactly
  // the geometric image that the exported SVG shows.
  scene.world = function() {
    var frame = frameAt(progress),
        m = transforms.compose(matrix || []);
    return {
      matrix: m,
      rings: frame.rings,
      nodes: frame.nodes,
      links: frame.links
    };
  };

  scene.frame = function() {
    return frameAt(progress);
  };

  // Applies the current frame to the nodes themselves. Participating nodes
  // receive the exact scene position and have their velocity zeroed; nodes
  // without a ring are left untouched.
  scene.update = function() {
    var frame = frameAt(progress), i, n, entry, node;

    for (i = 0, n = frame.nodes.length; i < n; ++i) {
      entry = frame.nodes[i];
      if (!entry.active) continue;
      node = entry.node;
      node.x = entry.x;
      node.y = entry.y;
      node.vx = 0;
      node.vy = 0;
    }

    return frame;
  };

  // A force adapter: register with simulation.force("ring", scene.force()) so
  // that every tick writes the exact scene geometry to the participating
  // nodes. This connects an existing radial-style layout to the displayable
  // scene without changing forceRadial.
  scene.force = function() {
    var force = function() { scene.update(); };
    force.initialize = function(_nodes) { scene.nodes(_nodes); };
    return force;
  };

  function nodeRadiusOf(frameNode, nodeRadius) {
    if (typeof nodeRadius === "function") {
      return nonNegative(nodeRadius(frameNode.node, frameNode.index, nodes), "node radius");
    }
    return nonNegative(nodeRadius == null ? 3 : nodeRadius, "node radius");
  }

  function normalizeTransforms(value) {
    if (value == null) return [];
    if (typeof value === "object" && !Array.isArray(value) && value.a != null) {
      return [transforms.toSVG(transforms.chain(value)[0])];
    }
    if (Array.isArray(value)) {
      // A six-element numeric array is a single matrix; otherwise recurse.
      if (value.length === 6 && value.every(function(v) { return typeof v === "number"; })) {
        return [transforms.toSVG(transforms.chain(value)[0])];
      }
      var out = [];
      for (var i = 0; i < value.length; ++i) out.push.apply(out, normalizeTransforms(value[i]));
      return out;
    }
    return ["" + value];
  }

  scene.toSVG = function(options) {
    options = options || {};
    var frame = options.frame || frameAt(progress),
        padding = options.padding == null ? 10 : nonNegative(options.padding, "padding"),
        nodeRadius = options.nodeRadius,
        ringStroke = options.ringStroke == null ? "#999" : options.ringStroke,
        ringStrokeWidth = options.ringStrokeWidth == null ? 1 : nonNegative(options.ringStrokeWidth, "ringStrokeWidth"),
        nodeFill = options.nodeFill == null ? "#555" : options.nodeFill,
        ringFill = options.ringFill == null ? "none" : options.ringFill,
        linkStroke = options.linkStroke == null ? "#ccc" : options.linkStroke,
        linkStrokeWidth = options.linkStrokeWidth == null ? 1 : nonNegative(options.linkStrokeWidth, "linkStrokeWidth"),
        i, n, j, ring, node, link, radius, groups,
        x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;

    // Bounds come from the same frame that is exported, so a moved ring center
    // or a shrunken radius cannot clip the visible geometry.
    for (i = 0, n = frame.rings.length; i < n; ++i) {
      ring = frame.rings[i];
      x0 = Math.min(x0, ring.x - ring.radius);
      x1 = Math.max(x1, ring.x + ring.radius);
      y0 = Math.min(y0, ring.y - ring.radius);
      y1 = Math.max(y1, ring.y + ring.radius);
    }
    for (i = 0, n = frame.nodes.length; i < n; ++i) {
      node = frame.nodes[i];
      if (node.x == null || node.y == null) continue;
      radius = nodeRadiusOf(node, nodeRadius);
      x0 = Math.min(x0, node.x - radius);
      x1 = Math.max(x1, node.x + radius);
      y0 = Math.min(y0, node.y - radius);
      y1 = Math.max(y1, node.y + radius);
    }
    for (i = 0, n = frame.links.length; i < n; ++i) {
      link = frame.links[i];
      x0 = Math.min(x0, link.x1, link.x2);
      x1 = Math.max(x1, link.x1, link.x2);
      y0 = Math.min(y0, link.y1, link.y2);
      y1 = Math.max(y1, link.y1, link.y2);
    }
    if (!isFinite(x0)) x0 = 0, y0 = 0, x1 = 1, y1 = 1;

    var width = options.width == null ? Math.max(1, x1 - x0 + padding * 2) : nonNegative(options.width, "width"),
        height = options.height == null ? Math.max(1, y1 - y0 + padding * 2) : nonNegative(options.height, "height"),
        viewBox = options.viewBox == null
            ? (x0 - padding) + " " + (y0 - padding) + " " + width + " " + height
            : options.viewBox,
        out = [];

    out.push("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"" + width
        + "\" height=\"" + height + "\" viewBox=\"" + escapeAttribute(viewBox) + "\">");

    var wrappers = normalizeTransforms(options.transform),
        closing = [];
    // The scene's own transform chain is nested inside the caller-provided
    // wrapper, so the exported picture has the same transform hierarchy as the
    // geometry reported by scene.frame() and scene.world().
    var sceneWrappers = normalizeTransforms(matrix),
        sceneClosing = [];
    for (j = 0; j < wrappers.length; ++j) {
      out.push("<g transform=\"" + escapeAttribute(wrappers[j]) + "\">");
      closing.push("</g>");
    }
    for (j = 0; j < sceneWrappers.length; ++j) {
      out.push("<g transform=\"" + escapeAttribute(sceneWrappers[j]) + "\">");
      sceneClosing.push("</g>");
    }

    out.push("<g class=\"rings\">");
    for (i = 0, n = frame.rings.length; i < n; ++i) {
      ring = frame.rings[i];
      groups = normalizeTransforms(options.ringTransform && options.ringTransform(ring, i));
      for (j = 0; j < groups.length; ++j) out.push("<g transform=\"" + escapeAttribute(groups[j]) + "\">");
      out.push("<circle class=\"ring\" data-ring=\"" + escapeAttribute(ring.id)
          + "\" cx=\"" + ring.x + "\" cy=\"" + ring.y + "\" r=\"" + ring.radius
          + "\" fill=\"" + escapeAttribute(ringFill) + "\" stroke=\"" + escapeAttribute(ringStroke)
          + "\" stroke-width=\"" + ringStrokeWidth + "\"/>");
      for (j = 0; j < groups.length; ++j) out.push("</g>");
    }
    out.push("</g>");

    out.push("<g class=\"links\">");
    for (i = 0, n = frame.links.length; i < n; ++i) {
      link = frame.links[i];
      groups = normalizeTransforms(options.linkTransform && options.linkTransform(link, i));
      for (j = 0; j < groups.length; ++j) out.push("<g transform=\"" + escapeAttribute(groups[j]) + "\">");
      out.push("<line class=\"link\" x1=\"" + link.x1 + "\" y1=\"" + link.y1
          + "\" x2=\"" + link.x2 + "\" y2=\"" + link.y2
          + "\" stroke=\"" + escapeAttribute(linkStroke) + "\" stroke-width=\"" + linkStrokeWidth + "\"/>");
      for (j = 0; j < groups.length; ++j) out.push("</g>");
    }
    out.push("</g>");

    out.push("<g class=\"nodes\">");
    for (i = 0, n = frame.nodes.length; i < n; ++i) {
      node = frame.nodes[i];
      if (node.x == null || node.y == null) continue;
      radius = nodeRadiusOf(node, nodeRadius);
      groups = normalizeTransforms(options.nodeTransform && options.nodeTransform(node.node, i));
      for (j = 0; j < groups.length; ++j) out.push("<g transform=\"" + escapeAttribute(groups[j]) + "\">");
      out.push("<circle class=\"node\" data-index=\"" + i + "\""
          + (node.ring == null ? "" : " data-ring=\"" + escapeAttribute(node.ring) + "\"")
          + " cx=\"" + node.x + "\" cy=\"" + node.y + "\" r=\"" + radius
          + "\" fill=\"" + escapeAttribute(nodeFill) + "\"/>");
      for (j = 0; j < groups.length; ++j) out.push("</g>");
    }
    out.push("</g>");

    while (sceneClosing.length) out.push(sceneClosing.pop());
    while (closing.length) out.push(closing.pop());
    out.push("</svg>");

    return out.join("");
  };

  // Builds a scene from a radial layout: the current node positions determine
  // each node’s azimuth around its category’s center, and the ring radii
  // default to the radial force’s targets. This is the bridge between the
  // approximate radial force and the exact, exportable ring scene.
  scene.fromRadial = function(radial, options) {
    options = options || {};
    var centers = options.centers || {},
        i, n, assignment, id, center, radius, ringConfigs = [];

    var known = new Map();
    for (i = 0, n = nodes.length; i < n; ++i) {
      assignment = assignmentOf(nodes[i], i, nodes);
      id = idOf(assignment && assignment.id);
      if (id == null || known.has(id)) continue;
      center = centers[id] || [options.x == null ? 0 : options.x, options.y == null ? 0 : options.y];
      radius = 0;
      if (radial) {
        var r = radial.radius()(nodes[i], i, nodes);
        if (isFinite(+r)) radius = Math.max(radius, +r);
      }
      known.set(id, {id: id, x: +center[0], y: +center[1], radius: radius});
    }
    // Keep rings already present in the scene (they may have no node yet) and
    // add any newly discovered categories.
    ringMap.forEach(function(ring, id) {
      if (!known.has(id)) known.set(id, {id: id, x: ring.toX, y: ring.toY, radius: ring.toRadius});
    });
    known.forEach(function(ring) { ringConfigs.push(ring); });
    return scene.rings(ringConfigs);
  };

  if (rings != null) scene.rings(rings);

  return scene;
}
