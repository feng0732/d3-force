import assert from "assert";
import {forceCollide, forceSimulation} from "../src/index.js";
import lcg from "../src/lcg.js";

// ---------------------------------------------------------------------------
// Observable contract for collision displacement sharing between nodes of
// different radii.
//
// forceCollide treats every contact as ONE constraint that combines:
//   1. the current node radii,            R = ri + rj;
//   2. the predicted positions,           p = (x + vx, y + vy);
//   3. the velocity changes produced by earlier contacts in the same pass,
//      because later pairs evaluate their predicted gap with the updated
//      velocities.
//
// For penetration O = max(0, R - d) and unit vector u pointing from j's
// predicted position to i's, the full correction vector is C = O * u. The
// correction is shared in proportion to the SQUARED radius (equal-density
// area weights):
//
//   dv_i =  C * rj^2 / (ri^2 + rj^2)
//   dv_j = -C * ri^2 / (ri^2 + rj^2)
//
// The two shares close the whole penetration (dv_i - dv_j = C) and conserve
// the r^2-weighted velocity moment (ri^2 * dv_i + rj^2 * dv_j = 0).
//
// The single-collision, continuous multi-circle contact and runtime
// radius/node-set update scenarios below all assert this same contract;
// the default (omitted radius) path is covered by the last group.
// ---------------------------------------------------------------------------

const seededRandom = lcg();

// A constant 0.5 source makes jiggle() return exactly 0, so axis-aligned
// contract arithmetic is pinned without the ~1e-7 symmetry-breaking jitter.
// The jiggle behavior itself is covered by collide-test.js.
const noJitterRandom = function() {
  return 0.5;
};

const EPS = 1e-10;

function close(actual, expected, epsilon, message) {
  if (epsilon === undefined) epsilon = EPS;
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    (message || "value") + " expected " + expected + " but got " + actual + " (tolerance " + epsilon + ")"
  );
}

function setupNodes(spec) {
  return spec.map(function(n, i) {
    return Object.assign({index: i, x: 0, y: 0, vx: 0, vy: 0}, n);
  });
}

function snapshot(nodes) {
  return nodes.map(function(n) {
    return {x: n.x, y: n.y, vx: n.vx, vy: n.vy};
  });
}

// Independent oracle for the sharing contract. `beforeA`/`beforeB` are the
// participants' state immediately before a collision pass; the returned
// impulses are what the force must add to their velocities.
function pairImpulseContract(beforeA, beforeB, ra, rb) {
  var dx = (beforeA.x + beforeA.vx) - (beforeB.x + beforeB.vx);
  var dy = (beforeA.y + beforeA.vy) - (beforeB.y + beforeB.vy);
  var d = Math.sqrt(dx * dx + dy * dy);
  var R = ra + rb;
  var overlap = R - d;

  if (overlap <= 0) {
    return {d: d, R: R, overlap: 0, dvax: 0, dvay: 0, dvbx: 0, dvby: 0};
  }

  var ux = dx / d;
  var uy = dy / d;
  var cx = overlap * ux; // full correction vector applied to participant a
  var cy = overlap * uy;
  var shareA = (rb * rb) / (ra * ra + rb * rb); // a's weight is the other radius squared
  var shareB = (ra * ra) / (ra * ra + rb * rb);

  return {
    d: d,
    R: R,
    overlap: overlap,
    dvax: cx * shareA,
    dvay: cy * shareA,
    dvbx: -cx * shareB,
    dvby: -cy * shareB
  };
}

function assertPairSharing(actualA, actualB, beforeA, beforeB, ra, rb, epsilon) {
  var expected = pairImpulseContract(beforeA, beforeB, ra, rb);
  close(actualA.vx, expected.dvax, epsilon, "small-index node vx share");
  close(actualA.vy, expected.dvay, epsilon, "small-index node vy share");
  close(actualB.vx, expected.dvbx, epsilon, "large-index node vx share");
  close(actualB.vy, expected.dvby, epsilon, "large-index node vy share");
  return expected;
}

function assertWeightedMoment(nodes, radii, epsilon) {
  if (epsilon === undefined) epsilon = 1e-8;
  var mx = 0;
  var my = 0;
  for (var i = 0; i < nodes.length; ++i) {
    mx += radii[i] * radii[i] * nodes[i].vx;
    my += radii[i] * radii[i] * nodes[i].vy;
  }
  close(mx, 0, epsilon, "r^2-weighted x momentum is conserved");
  close(my, 0, epsilon, "r^2-weighted y momentum is conserved");
}

function assertNoOverlap(nodes, radii, epsilon) {
  if (epsilon === undefined) epsilon = 1e-7;
  for (var i = 0; i < nodes.length; ++i) {
    for (var j = i + 1; j < nodes.length; ++j) {
      var d = Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y);
      var R = radii[i] + radii[j];
      assert.ok(d + epsilon >= R, "pair " + i + "-" + j + " still overlaps: d=" + d + " < R=" + R);
    }
  }
}

// Run one collide force pass directly (no Verlet integration) so the
// velocity impulses are observable exactly as the force computes them.
function runCollide(nodes, radius, iterations, randomSource) {
  var collide = forceCollide(radius);
  if (iterations !== undefined) collide.iterations(iterations);
  collide.initialize(nodes, randomSource === undefined ? seededRandom : randomSource);
  collide(1);
  return collide;
}

describe("forceCollide heterogeneous-radius displacement sharing", function() {

  it("splits one angled collision by squared radius and moves the large node less", function() {
    var nodes = setupNodes([
      {x: 1, y: 2, r: 2},  // small node a (index 0)
      {x: 4, y: 6, r: 8}   // large node b (index 1)
    ]);
    var before = snapshot(nodes);

    runCollide(nodes, function(d) { return d.r; }, undefined, noJitterRandom);

    var a = nodes[0];
    var b = nodes[1];
    var contract = assertPairSharing(a, b, before[0], before[1], 2, 8, 1e-12);

    // d = hypot(3, 4) = 5, R = 10, penetration O = 5; the correction
    // vector from b to a is C = (-3, -4).
    close(contract.d, 5, 1e-12, "predicted pair distance");
    close(contract.overlap, 5, 1e-12, "penetration depth");

    // Exact squared-radius shares: a carries 8^2/(2^2+8^2) = 16/17 of C,
    // b carries 2^2/(...) = 1/17 of -C.
    close(a.vx, -48 / 17, 1e-12, "small node vx exact share");
    close(a.vy, -64 / 17, 1e-12, "small node vy exact share");
    close(b.vx, 3 / 17, 1e-12, "large node vx exact share");
    close(b.vy, 4 / 17, 1e-12, "large node vy exact share");

    // The relative impulse reconstructs the whole correction vector, i.e.
    // the two displacement shares close the penetration.
    close(a.vx - b.vx, -3, 1e-12, "x closure of shares");
    close(a.vy - b.vy, -4, 1e-12, "y closure of shares");
    close(Math.hypot(a.vx - b.vx, a.vy - b.vy), 5, 1e-12, "closure magnitude equals penetration");

    // Share magnitude ratio is rb^2 / ra^2 = 16; the large node moves less.
    var moveA = Math.hypot(a.vx, a.vy);
    var moveB = Math.hypot(b.vx, b.vy);
    close(moveA / moveB, 16, 1e-10, "squared-radius share ratio");
    assert.ok(moveB < moveA, "the larger-radius node must receive the smaller displacement share");

    assertWeightedMoment(nodes, [2, 8], 1e-10);
  });

  it("applies the same sharing contract through a simulation tick", function() {
    var collide = forceCollide(function(d) { return d.r; });
    var sim = forceSimulation().force("collide", collide).stop();
    sim.randomSource(noJitterRandom);
    sim.velocityDecay(0); // retain the full impulse: observe sharing before damping
    var nodes = setupNodes([
      {x: 0, y: 0, r: 3},
      {x: 4, y: 0, r: 5}
    ]);
    sim.nodes(nodes);

    var before = snapshot(nodes);
    sim.tick(1);

    var a = nodes[0];
    var b = nodes[1];
    var contract = assertPairSharing(a, b, before[0], before[1], 3, 5, 1e-12);

    // d = 4, R = 8, O = 4, C = (-4, 0); shares 25/34 and 9/34.
    close(contract.overlap, 4, 1e-12, "sim tick penetration");
    close(a.vx, -4 * 25 / 34, 1e-12, "sim small-node impulse");
    close(b.vx, 4 * 9 / 34, 1e-12, "sim large-node impulse");

    // With zero velocity decay the Verlet integration moves each node by the
    // impulse itself (x += vx after vx *= 1).
    close(a.x, a.vx, 1e-12, "integrated small-node position follows impulse");
    close(b.x, 4 + b.vx, 1e-12, "integrated large-node position follows impulse");
    assert.strictEqual(a.index, 0);
    assert.strictEqual(b.index, 1);

    assertWeightedMoment(nodes, [3, 5], 1e-10);
  });

  it("composes squared-radius shares across a chain of three continuously contacting circles", function() {
    var nodes = setupNodes([
      {x: 0, y: 0, r: 1},
      {x: 2.5, y: 0, r: 2},
      {x: 6, y: 0, r: 3}
    ]);

    runCollide(nodes, function(d) { return d.r; }, 1, noJitterRandom);

    // One pass resolves each pair with data.index > node.index exactly once,
    // in node-index order.
    //
    // Contact (0,1): d = 2.5, R = 3, O = 0.5.
    //   node 0 (r=1) gets -0.5 * 2^2/(1^2+2^2) = -0.4
    //   node 1 (r=2) gets the partner share +0.5 * 1^2/5     = +0.1
    //
    // Contact (1,2): node 1's predicted position already includes the +0.1
    // velocity change from the first contact, so the evaluated gap is
    // 6 - (2.5 + 0.1) = 3.4 (not the static 3.5); hence O = 5 - 3.4 = 1.6.
    //   node 1 gets -1.6 * 3^2/(2^2+3^2) = -14.4/13
    //   node 2 gets +1.6 * 2^2/13        = +6.4/13
    close(nodes[0].vx, -0.4, 1e-12, "chain first node share");
    close(nodes[1].vx, 0.1 - 14.4 / 13, 1e-12, "chain middle node composes both contacts");
    close(nodes[2].vx, 6.4 / 13, 1e-12, "chain last node share");
    close(nodes[0].vy, 0, 1e-12, "chain node 0 stays on the axis");
    close(nodes[1].vy, 0, 1e-12, "chain node 1 stays on the axis");
    close(nodes[2].vy, 0, 1e-12, "chain node 2 stays on the axis");

    // A direct force pass changes velocities but not positions.
    assert.strictEqual(nodes[0].x, 0);
    assert.strictEqual(nodes[1].x, 2.5);
    assert.strictEqual(nodes[2].x, 6);

    // The composed contacts still obey the shared moment contract.
    assertWeightedMoment(nodes, [1, 2, 3], 1e-10);
  });

  it("re-evaluates contacts across iterations against the updated predicted positions", function() {
    var nodes = setupNodes([
      {x: 0, y: 0, r: 1},
      {x: 2.5, y: 0, r: 2},
      {x: 6, y: 0, r: 3}
    ]);

    runCollide(nodes, function(d) { return d.r; }, 24, noJitterRandom);

    // Repeated passes keep threading velocity changes into predicted gaps;
    // the contacting pairs converge onto the radius-sum constraint while
    // the non-contacting outer pair stays well separated.
    var radii = [1, 2, 3];
    for (var i = 0; i < nodes.length; ++i) {
      for (var j = i + 1; j < nodes.length; ++j) {
        var pi = nodes[i].x + nodes[i].vx;
        var pj = nodes[j].x + nodes[j].vx;
        var d = Math.abs(pi - pj);
        var R = radii[i] + radii[j];
        assert.ok(d >= R - 1e-6, "iterated pair " + i + "-" + j + " predicted gap " + d + " below R " + R);
      }
    }
    assertWeightedMoment(nodes, radii, 1e-8);
  });

  it("settles a continuous contact chain through the simulation to the radius-sum constraint", function() {
    var collide = forceCollide(function(d) { return d.r; });
    var sim = forceSimulation().force("collide", collide).stop();
    var nodes = setupNodes([
      {x: 0, y: 0, r: 1},
      {x: 2.5, y: 0, r: 2},
      {x: 6, y: 0, r: 3}
    ]);
    sim.nodes(nodes);
    sim.tick(200);

    assertNoOverlap(nodes, [1, 2, 3], 1e-7);

    var maxSpeed = Math.max.apply(null, nodes.map(function(n) {
      return Math.hypot(n.vx, n.vy);
    }));
    assert.ok(maxSpeed < 1e-8, "chain should settle, but max speed is " + maxSpeed);
    assert.ok(nodes[0].x < nodes[1].x && nodes[1].x < nodes[2].x, "chain ordering is preserved");
  });

  it("resolves a three-circle 2D contact cluster deterministically with no residual overlap", function() {
    function runCluster() {
      var collide = forceCollide(function(d) { return d.r; });
      var sim = forceSimulation().force("collide", collide).stop();
      var nodes = setupNodes([
        {x: 0, y: 0, r: 2},
        {x: 6, y: 0, r: 3},
        {x: 2, y: 5, r: 5}
      ]);
      sim.nodes(nodes);
      sim.tick(200);
      return nodes;
    }

    var first = runCluster();
    var second = runCluster();

    assertNoOverlap(first, [2, 3, 5], 1e-7);
    assert.strictEqual(
      JSON.stringify(first.map(function(n) { return [n.x, n.y]; })),
      JSON.stringify(second.map(function(n) { return [n.x, n.y]; })),
      "the seeded layout must be deterministic"
    );
    first.forEach(function(n) {
      assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y), "positions stay finite");
    });
  });

  it("uses the new radius accessor immediately when the accessor changes during the run", function() {
    var collide = forceCollide(function(d) { return d.r; });
    var sim = forceSimulation().force("collide", collide).stop();
    sim.randomSource(noJitterRandom);
    sim.velocityDecay(0);
    var nodes = setupNodes([
      {x: 0, y: 0, r: 2},
      {x: 12, y: 0, r: 8}
    ]);
    sim.nodes(nodes);
    sim.tick(2);

    // Under the original accessor R = 2 + 8 = 10 < d = 12, so no collision.
    assert.strictEqual(nodes[0].vx, 0);
    assert.strictEqual(nodes[1].vx, 0);

    // Replace the radius accessor while the layout is running: effective
    // radii become 4 and 16 (R = 20), so the pair now overlaps by O = 8.
    collide.radius(function(d) { return d.r * 2; });
    assert.strictEqual(collide.radius()(nodes[0], 0, nodes), 4);
    assert.strictEqual(collide.radius()(nodes[1], 1, nodes), 16);

    sim.tick(1);

    var a = nodes[0];
    var b = nodes[1];
    // Sharing must use the NEW radii 4/16: a carries 16^2/(4^2+16^2) = 16/17
    // of the -8 correction; b carries 4^2/(...) = 1/17 of +8.
    close(a.vx, -8 * 256 / 272, 1e-12, "post-update small-node share uses new radius");
    close(b.vx, 8 * 16 / 272, 1e-12, "post-update large-node share uses new radius");
    close(a.x, a.vx, 1e-12, "post-update integration");
    close(b.x, 12 + b.vx, 1e-12, "post-update integration");
    assertWeightedMoment(nodes, [4, 16], 1e-10);
  });

  it("picks up radius data mutated behind a stable accessor instead of a stale cache", function() {
    var collide = forceCollide(function(d) { return d.r; });
    var sim = forceSimulation().force("collide", collide).stop();
    sim.randomSource(noJitterRandom);
    var nodes = setupNodes([
      {x: 0, y: 0, r: 1},
      {x: 5, y: 0, r: 1}
    ]);
    sim.nodes(nodes);
    sim.tick(1);

    // Cached radii are 1/1: R = 2 < d = 5, so the first tick is idle.
    assert.strictEqual(nodes[0].vx, 0);
    assert.strictEqual(nodes[1].vx, 0);

    // Update the radius values on the nodes themselves without changing the
    // accessor; the next collision pass must resolve with r = 100/100.
    nodes[0].r = 100;
    nodes[1].r = 100;
    sim.tick(1);

    // R = 200, d = 5, O = 195; equal radii split the correction in half:
    // raw impulses are +/-97.5. The default velocity retention is 0.6, so
    // the stored velocity and the integrated displacement are +/-58.5.
    close(nodes[0].vx, -97.5 * 0.6, 1e-9, "mutated-radius node 0 velocity");
    close(nodes[1].vx, 97.5 * 0.6, 1e-9, "mutated-radius node 1 velocity");
    close(nodes[0].x, -97.5 * 0.6, 1e-9, "mutated-radius node 0 position");
    close(nodes[1].x, 5 + 97.5 * 0.6, 1e-9, "mutated-radius node 1 position");
    assertWeightedMoment(nodes, [100, 100], 1e-7);
  });

  it("rebinds collisions to a replaced node set with its own radii", function() {
    var collide = forceCollide(function(d) { return d.r; });
    var sim = forceSimulation().force("collide", collide).stop();
    sim.randomSource(noJitterRandom);
    sim.velocityDecay(0);

    var oldNode = setupNodes([{x: 0, y: 0, r: 1}])[0];
    sim.nodes([oldNode]);
    sim.tick(2);
    var oldState = {x: oldNode.x, y: oldNode.y, vx: oldNode.vx, vy: oldNode.vy};

    // Replace the whole node set while the layout is running.
    var nodes = setupNodes([
      {x: 0, y: 0, r: 4},
      {x: 3, y: 0, r: 6}
    ]);
    sim.nodes(nodes);
    assert.strictEqual(nodes[0].index, 0);
    assert.strictEqual(nodes[1].index, 1);

    sim.tick(1);

    // R = 10, d = 3, O = 7, C = (-7, 0); shares 36/52 = 9/13 and 16/52 = 4/13.
    close(nodes[0].vx, -7 * 9 / 13, 1e-12, "replaced-set small node share");
    close(nodes[1].vx, 7 * 4 / 13, 1e-12, "replaced-set large node share");
    close(nodes[0].x, nodes[0].vx, 1e-12, "replaced-set integration");
    close(nodes[1].x, 3 + nodes[1].vx, 1e-12, "replaced-set integration");
    assertWeightedMoment(nodes, [4, 6], 1e-10);

    // The previous node set is no longer touched by later collisions.
    assert.strictEqual(oldNode.x, oldState.x, "old node x untouched");
    assert.strictEqual(oldNode.y, oldState.y, "old node y untouched");
    assert.strictEqual(oldNode.vx, oldState.vx, "old node vx untouched");
    assert.strictEqual(oldNode.vy, oldState.vy, "old node vy untouched");
  });
});

describe("forceCollide default radius path", function() {

  it("defaults omitted radius to 1 and splits equal-radius collisions evenly", function() {
    var nodes = setupNodes([
      {x: 0, y: 0},
      {x: 0.5, y: 0}
    ]);

    runCollide(nodes, undefined, undefined, noJitterRandom);

    // Default radius 1 for both: R = 2, d = 0.5, O = 1.5; equal shares -> +/-0.75.
    close(nodes[0].vx, -0.75, 1e-12, "default-radius node 0 impulse");
    close(nodes[1].vx, 0.75, 1e-12, "default-radius node 1 impulse");
    close(nodes[0].vy, 0, 1e-12, "default-radius node 0 vy");
    close(nodes[1].vy, 0, 1e-12, "default-radius node 1 vy");
    assertWeightedMoment(nodes, [1, 1], 1e-10);
  });

  it("treats null radius as 1 and honors a numeric radius constant", function() {
    assert.strictEqual(forceCollide().radius()({}), 1, "omitted radius accessor yields 1");
    assert.strictEqual(forceCollide(null).radius()({}), 1, "null radius defaults to 1");
    assert.strictEqual(forceCollide(3.5).radius()({}), 3.5, "numeric radius is wrapped as a constant");

    var nodes = setupNodes([
      {x: 0, y: 0},
      {x: 2, y: 0}
    ]);
    runCollide(nodes, 2, undefined, noJitterRandom);

    // Constant radius 2: R = 4, d = 2, O = 2; equal shares -> +/-1.
    close(nodes[0].vx, -1, 1e-12, "constant-radius node 0 impulse");
    close(nodes[1].vx, 1, 1e-12, "constant-radius node 1 impulse");
    assertWeightedMoment(nodes, [2, 2], 1e-10);
  });

  it("keeps the default radius path working inside a full simulation", function() {
    var sim = forceSimulation().force("collide", forceCollide()).stop();
    var nodes = setupNodes([
      {x: 0, y: 0},
      {x: 1, y: 0}
    ]);
    sim.nodes(nodes);
    sim.tick(120);

    assertNoOverlap(nodes, [1, 1], 1e-7);
    nodes.forEach(function(n) {
      assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y), "default-path positions stay finite");
    });
  });
});
