import assert from "assert";
import {forceSimulation, forceManyBody} from "../src/index.js";
import lcg from "../src/lcg.js";
import {assertNodeEqual} from "./asserts.js";
import {
  DEFAULT_THETA,
  DEFAULT_VELOCITY_DECAY_PUBLIC,
  DEFAULT_VELOCITY_MULTIPLIER,
  centroidKernelBound,
  createExactManyBodyForce,
  exactManyBody,
  farFieldNodes,
  maxPositionDistance,
  maxVelocityDistance,
  measureApproximation
} from "./manyBody-reference.js";

const copyNodes = nodes => nodes.map(node => Object.assign({}, node));

// Seeded coincidence forces produced by the stock default random source
// (src/lcg.js, seed 1) for two nodes exactly at the origin, evaluated at
// alpha = 1 with the default distanceMin = 1.  The Barnes-Hut predicate is
// always false at l2 = 0, so these values must be independent of theta.
const COINCIDENT_FORCE_NODE_0 = [26.87522161780851, 13.33125886755179];
const COINCIDENT_FORCE_NODE_1 = [-0.621005826811874, -29.99357184069723];

describe("forceManyBody far-field approximation error view", () => {

  describe("default parameter contract", () => {
    it("keeps the documented default theta, distance bounds and strength", () => {
      const force = forceManyBody();

      assert.strictEqual(force.theta(), DEFAULT_THETA, "default theta is 0.9 (theta2 = 0.81)");
      assert.strictEqual(force.distanceMin(), 1, "default distanceMin is 1");
      assert.strictEqual(force.distanceMax(), Infinity, "default distanceMax is Infinity");

      const strengthAccessor = force.strength();
      assert.strictEqual(typeof strengthAccessor, "function", "strength() returns the accessor");
      assert.strictEqual(strengthAccessor({x: 1, y: 2}, 0, [{x: 1, y: 2}]), -30,
        "the default strength accessor is constant -30 (repulsion)");
    });

    it("pins the stock velocity-decay arithmetic shared by every force path", () => {
      // No forces registered: this isolates the simulation update contract
      // that both the approximate and the pointwise charge paths feed into.
      const node = {x: 0, y: 0, vx: 10, vy: 0};
      const simulation = forceSimulation([node]).stop();

      assert.ok(Math.abs(simulation.velocityDecay() - DEFAULT_VELOCITY_DECAY_PUBLIC) < 1e-15,
        "public velocityDecay default is 0.4 (the removed fraction)");

      simulation.tick(1);
      assert.strictEqual(node.vx, 6, "default tick multiplies velocity by 1 - 0.4 = 0.6");
      assert.strictEqual(node.x, 6, "position integrates the decayed velocity from rest");
      assert.strictEqual(node.vy, 0);
      assert.strictEqual(node.y, 0);

      const node2 = {x: 0, y: 0, vx: 10, vy: 0};
      const simulation2 = forceSimulation([node2]).stop().velocityDecay(0.2);
      simulation2.tick(1);
      assert.strictEqual(node2.vx, 8, "velocityDecay(0.2) retains 0.8 of velocity");
      assert.strictEqual(node2.x, 8);
    });

    it("reproduces the default coincident-pair behaviour through one simulation tick", () => {
      // Reproducible golden path with the stock LCG and default parameters;
      // locks the end-to-end approximate-tree + decay behaviour in the
      // original release range (compare with test/collide-test.js style).
      const nodes = [{x: 0, y: 0}, {x: 0, y: 0}];
      forceSimulation()
        .nodes(nodes)
        .force("charge", forceManyBody())
        .stop()
        .tick(1);

      assertNodeEqual(nodes[0], {
        index: 0, x: 15.758080131815227, y: 7.816681420541292,
        vx: 15.758080131815227, vy: 7.816681420541292
      });
      assertNodeEqual(nodes[1], {
        index: 1, x: -0.36412200503460074, y: -17.58650087528485,
        vx: -0.36412200503460074, vy: -17.58650087528485
      });
      assert.ok(nodes[0].x !== nodes[1].x || nodes[0].y !== nodes[1].y,
        "coincident nodes are separated by the seeded jiggle");
    });

    it("keeps the default coincident-pair trajectory reproducible over 50 ticks", () => {
      const nodes = [{x: 0, y: 0}, {x: 0, y: 0}];
      forceSimulation()
        .nodes(nodes)
        .force("charge", forceManyBody())
        .stop()
        .tick(50);

      assertNodeEqual(nodes[0], {
        index: 0, x: 47.61674517720955, y: 32.49610027404928,
        vx: 0.07514880171360938, vy: 0.11840930223703007
      });
      assertNodeEqual(nodes[1], {
        index: 1, x: -9.131849860569027, y: -56.920648910710774,
        vx: -0.0751488015062319, vy: -0.11840930236864278
      });
    });
  });

  describe("small-scale exact reference", () => {
    it("matches the hand-computed 3-4-5 pairwise repulsion", () => {
      const nodes = [
        {index: 0, x: 0, y: 0, vx: 0, vy: 0},
        {index: 1, x: 3, y: 4, vx: 0, vy: 0}
      ];

      // Exact reference: d = 5, l2 = 25, s = -30, alpha = 1.
      // Node 0 receives (3, 4) * (-30 / 25) = (-3.6, -4.8).
      const reference = exactManyBody(nodes, {alpha: 1});
      assert.ok(Math.abs(reference[0].vx + 3.6) < 1e-12);
      assert.ok(Math.abs(reference[0].vy + 4.8) < 1e-12);
      assert.ok(Math.abs(reference[1].vx - 3.6) < 1e-12);
      assert.ok(Math.abs(reference[1].vy - 4.8) < 1e-12);

      // The production force with theta = 0 never accepts an aggregate cell
      // and therefore runs the pointwise path itself.
      const force = forceManyBody().theta(0);
      force.initialize(nodes, lcg());
      force(1);
      assert.ok(Math.abs(nodes[0].vx + 3.6) < 1e-12);
      assert.ok(Math.abs(nodes[0].vy + 4.8) < 1e-12);
      assert.ok(Math.abs(nodes[1].vx - 3.6) < 1e-12);
      assert.ok(Math.abs(nodes[1].vy - 4.8) < 1e-12);
    });

    it("agrees with the production pointwise path (theta = 0) on the error fixture", () => {
      const view = measureApproximation(farFieldNodes(), {theta: 0});
      assert.ok(view.maxError < 1e-10,
        `independent brute-force reference vs theta=0 production path: ${view.maxError}`);
    });

    it("respects distanceMin clamping and distanceMax cutoff in the reference", () => {
      // Pair at distance 0.5 with a zero jiggle source: the min-distance
      // clamp replaces l2 = 0.25 by sqrt(1 * 0.25) = 0.5, so the force
      // magnitude is |s| / distanceMin = 30.
      const close = [
        {index: 0, x: 0, y: 0},
        {index: 1, x: 0.5, y: 0}
      ];
      const clamped = exactManyBody(close, {random: () => 0.5});
      assert.ok(Math.abs(clamped[0].vx + 30) < 1e-12, `clamped vx=${clamped[0].vx}`);
      assert.ok(Math.abs(clamped[1].vx - 30) < 1e-12);

      // distanceMin = 2 raises the clamp denominator to sqrt(4 * 0.25) = 1.
      const clampedWide = exactManyBody(close, {distanceMin: 2, random: () => 0.5});
      assert.ok(Math.abs(clampedWide[0].vx + 15) < 1e-12, `wide clamp vx=${clampedWide[0].vx}`);

      // A source beyond distanceMax contributes nothing.
      const bounded = [
        {index: 0, x: 0, y: 0},
        {index: 1, x: 2, y: 0},
        {index: 2, x: 50, y: 0}
      ];
      const ref = exactManyBody(bounded, {distanceMax: 10, random: () => 0.5});
      assert.ok(Math.abs(ref[0].vx + 15) < 1e-12, "near pair still interacts inside distanceMax");
      assert.ok(Math.abs(ref[1].vx - 15) < 1e-12);
      assert.strictEqual(ref[2].vx, 0, "node beyond distanceMax receives nothing");
      assert.strictEqual(ref[2].vy, 0);
    });
  });

  describe("explainable approximation error bounds", () => {
    const thetaGrid = [0.9, 0.7, 0.5, 0.25, 0.1];

    it("certifies every aggregated cell residual against the centroid-kernel bound", () => {
      for (const theta of thetaGrid) {
        const view = measureApproximation(farFieldNodes(), {theta});
        let internalCells = 0;
        for (const target of view.targets) {
          for (const cell of target.cells) {
            if (!cell.internal) continue;
            internalCells += 1;
            assert.ok(Number.isFinite(cell.bound),
              `theta=${theta} cell should have a finite analytical bound`);
            assert.ok(
              cell.residual <= cell.bound * (1 + 1e-9),
              `theta=${theta} target=${target.index} cell(w=${cell.width},d=${cell.distance}) ` +
              `residual=${cell.residual} exceeds bound=${cell.bound}`
            );
          }
        }
        assert.ok(internalCells > 0, `theta=${theta} must actually exercise aggregate cells`);
      }
    });

    it("covers each node's measured error by the summed per-cell budget", () => {
      for (const theta of thetaGrid.concat([0.02])) {
        const view = measureApproximation(farFieldNodes(), {theta});
        for (const target of view.targets) {
          assert.ok(
            target.error <= target.budget + 1e-9,
            `theta=${theta} node=${target.index} error=${target.error} budget=${target.budget}`
          );
        }
      }
    });

    it("keeps the default theta = 0.9 error inside the original accuracy envelope", () => {
      const view = measureApproximation(farFieldNodes(), {theta: DEFAULT_THETA});
      const maxRelative = Math.max.apply(null, view.targets.map(t =>
        t.error / Math.hypot(t.exact.vx, t.exact.vy)));

      // Stock behaviour on this fixture: ~0.66 absolute and ~1.8% relative.
      // The ceilings below stay far above the measured values while still
      // catching any default-parameter or aggregation regression.
      assert.ok(view.maxError < 1, `default max absolute error ${view.maxError}`);
      assert.ok(maxRelative < 0.05, `default max relative error ${maxRelative}`);

      const aggregated = view.targets.reduce((count, t) =>
        count + t.cells.filter(c => c.internal).length, 0);
      const withResidual = view.targets.reduce((count, t) =>
        count + t.cells.filter(c => c.internal && c.residual > 0).length, 0);
      assert.ok(aggregated >= 20, `default path aggregates far cells (got ${aggregated})`);
      assert.ok(withResidual >= aggregated * 0.8, "the error view sees real aggregate residuals");
    });

    it("tightens the error view sharply as theta approaches the pointwise path", () => {
      const coarse = measureApproximation(farFieldNodes(), {theta: 0.9});
      const medium = measureApproximation(farFieldNodes(), {theta: 0.1});
      const exactish = measureApproximation(farFieldNodes(), {theta: 0.02});

      assert.ok(
        medium.maxError < coarse.maxError * 5e-3,
        `theta=0.1 maxError=${medium.maxError} vs theta=0.9 ${coarse.maxError}`
      );
      assert.ok(exactish.maxError < 1e-10,
        `theta=0.02 should collapse to the direct path: ${exactish.maxError}`);
      assert.ok(
        medium.totalBudget < coarse.totalBudget * 0.05,
        `analytical budgets should shrink with theta: ${medium.totalBudget} vs ${coarse.totalBudget}`
      );
    });

    it("scales the error and its bound linearly with alpha and node strength", () => {
      const alphaOne = measureApproximation(farFieldNodes(), {theta: 0.5, alpha: 1});
      const alphaHalf = measureApproximation(farFieldNodes(), {theta: 0.5, alpha: 0.5});
      assert.ok(Math.abs(alphaHalf.maxError / alphaOne.maxError - 0.5) < 1e-12,
        "force error is linear in alpha");
      assert.ok(Math.abs(alphaHalf.totalBudget / alphaOne.totalBudget - 0.5) < 1e-12,
        "the explainable bound is linear in alpha");

      const repel30 = measureApproximation(farFieldNodes(), {theta: 0.5, strength: -30});
      const repel60 = measureApproximation(farFieldNodes(), {theta: 0.5, strength: -60});
      const attract30 = measureApproximation(farFieldNodes(), {theta: 0.5, strength: 30});

      assert.ok(Math.abs(repel60.maxError / repel30.maxError - 2) < 1e-12,
        "doubling strength doubles the approximation error");
      assert.ok(Math.abs(attract30.maxError / repel30.maxError - 1) < 1e-12,
        "flipping the strength sign only flips force direction, not error magnitude");

      // Sign flip is a vector negation for the uniform-strength fixture.
      for (let i = 0; i < repel30.targets.length; ++i) {
        assert.ok(Math.abs(
          attract30.approximate[i].vx + repel30.approximate[i].vx) < 1e-10);
        assert.ok(Math.abs(
          attract30.approximate[i].vy + repel30.approximate[i].vy) < 1e-10);
      }
    });

    it("threads distance bounds through the view while preserving reference parity", () => {
      const magnitude = vector => Math.hypot(vector.vx, vector.vy);
      const unbounded = measureApproximation(farFieldNodes(), {theta: 0.02});

      // A finite distanceMax cuts the two far clusters out of the nearby
      // observer's force; at theta = 0.02 the remaining path is direct and
      // must still match the cutoff-aware reference to machine precision.
      const boundedMax = measureApproximation(farFieldNodes(), {theta: 0.02, distanceMax: 20});
      assert.ok(boundedMax.maxError < 1e-10, `distanceMax reference parity: ${boundedMax.maxError}`);
      assert.ok(
        magnitude(boundedMax.approximate[0]) < magnitude(unbounded.approximate[0]) - 1,
        "distanceMax must remove the far-cluster contribution"
      );
      assert.ok(Math.abs(
        magnitude(boundedMax.approximate[0]) - magnitude(boundedMax.exact[0])) < 1e-9,
        "the view reference must apply the same distanceMax cutoff"
      );

      // A larger distanceMin activates the close-pair clamp: forces on a
      // cluster node shrink, and the direct path stays identical to the
      // clamped brute-force reference.
      const clampedMin = measureApproximation(farFieldNodes(), {theta: 0.02, distanceMin: 3});
      assert.ok(clampedMin.maxError < 1e-10, `distanceMin reference parity: ${clampedMin.maxError}`);
      assert.ok(
        magnitude(clampedMin.approximate[3]) < magnitude(unbounded.approximate[3]),
        "distanceMin must cap the strongest close interactions"
      );

      const bothBounds = measureApproximation(farFieldNodes(), {
        theta: 0.02, distanceMin: 2.5, distanceMax: 40
      });
      assert.ok(bothBounds.maxError < 1e-10,
        `combined distance bounds reference parity: ${bothBounds.maxError}`);
    });

    it("makes the analytical bound finite, positive and monotone in geometry", () => {
      const rho = Math.sqrt(13); // 3x3 spacing-2 cluster around its centroid
      const bound = centroidKernelBound({
        alpha: 1, strengthAbs: 30, sumOffsetSquared: 92, d: 60, rho
      });
      assert.ok(bound > 0.1 && bound < 0.2, `expected ~0.108, got ${bound}`);

      const farther = centroidKernelBound({
        alpha: 1, strengthAbs: 30, sumOffsetSquared: 92, d: 120, rho
      });
      assert.ok(farther < bound, "the bound tightens as the cell moves away");

      const wider = centroidKernelBound({
        alpha: 1, strengthAbs: 30, sumOffsetSquared: 400, d: 60, rho
      });
      assert.ok(wider > bound, "the bound grows with the cell's offset moment");

      assert.strictEqual(
        centroidKernelBound({alpha: 1, strengthAbs: 30, sumOffsetSquared: 92, d: rho, rho}),
        Infinity,
        "no finite Lipschitz ceiling while the segment can reach the kernel pole"
      );
    });
  });

  describe("tree rebuild, mutation and the velocity update contract", () => {
    it("routes the approximate impulse through the same decay/integration as the raw force", () => {
      const fixture = farFieldNodes();
      const view = measureApproximation(fixture, {theta: DEFAULT_THETA});

      const nodes = copyNodes(fixture);
      const simulation = forceSimulation().stop().nodes(nodes).force("charge", forceManyBody());
      simulation.alphaDecay(0); // keep alpha exactly 1 for a deterministic single tick
      simulation.tick(1);

      for (let i = 0; i < nodes.length; ++i) {
        // The force adds the raw alpha-scaled impulse; the integrator then
        // multiplies velocity by the default decay multiplier 0.6 and moves
        // the node by that decayed velocity.
        assert.ok(
          Math.abs(nodes[i].vx - DEFAULT_VELOCITY_MULTIPLIER * view.approximate[i].vx) < 1e-10,
          `node ${i} vx did not follow the decay contract`
        );
        assert.ok(
          Math.abs(nodes[i].vy - DEFAULT_VELOCITY_MULTIPLIER * view.approximate[i].vy) < 1e-10,
          `node ${i} vy did not follow the decay contract`
        );
        assert.ok(Math.abs((nodes[i].x - fixture[i].x) - nodes[i].vx) < 1e-12,
          `node ${i} position must integrate its post-decay velocity`);
        assert.ok(Math.abs((nodes[i].y - fixture[i].y) - nodes[i].vy) < 1e-12,
          `node ${i} position must integrate its post-decay velocity`);
      }
    });

    it("keeps approximate and pointwise trajectories at machine precision at theta = 0.02", () => {
      const A = copyNodes(farFieldNodes());
      const B = copyNodes(farFieldNodes());
      const simA = forceSimulation().stop().nodes(A).force("charge", forceManyBody().theta(0.02));
      const simB = forceSimulation().stop().nodes(B).force("charge", createExactManyBodyForce());
      simA.alphaDecay(0);
      simB.alphaDecay(0);

      for (let tick = 0; tick < 8; ++tick) {
        simA.tick(1);
        simB.tick(1);
      }

      // Every tick rebuilds the quadtree from the moved positions and then
      // applies the same velocity decay; theta=0.02 collapses aggregation to
      // the direct path, so the two update contracts must coincide.
      const divergence = Math.max(maxPositionDistance(A, B), maxVelocityDistance(A, B));
      assert.ok(divergence < 1e-10, `theta=0.02 trajectory divergence ${divergence}`);
    });

    it("keeps a bounded propagation gap at theta = 0.1 over repeated decaying ticks", () => {
      const A = copyNodes(farFieldNodes());
      const B = copyNodes(farFieldNodes());
      const simA = forceSimulation().stop().nodes(A).force("charge", forceManyBody().theta(0.1));
      const simB = forceSimulation().stop().nodes(B).force("charge", createExactManyBodyForce());
      simA.alphaDecay(0);
      simB.alphaDecay(0);

      for (let tick = 0; tick < 8; ++tick) {
        simA.tick(1);
        simB.tick(1);
      }

      // Measured ~7e-4 on this fixture; the ceiling below is a deliberate
      // regression guard for the shared update/decay contract, not a tight
      // numerical tolerance.
      const divergence = Math.max(maxPositionDistance(A, B), maxVelocityDistance(A, B));
      assert.ok(divergence < 1e-2, `theta=0.1 trajectory divergence ${divergence}`);
    });

    it("preserves parity across node addition, removal and strength changes", () => {
      let A = copyNodes(farFieldNodes());
      let B = copyNodes(farFieldNodes());

      const approximate = forceManyBody().theta(0.02);
      const exact = createExactManyBodyForce();
      const simA = forceSimulation().stop().nodes(A).force("charge", approximate);
      const simB = forceSimulation().stop().nodes(B).force("charge", exact);
      simA.alphaDecay(0);
      simB.alphaDecay(0);

      const divergence = () => Math.max(maxPositionDistance(A, B), maxVelocityDistance(A, B));

      for (let tick = 0; tick < 4; ++tick) {
        simA.tick(1);
        simB.tick(1);
      }
      assert.ok(divergence() < 1e-10, "parity before mutation");

      // Add a compact far cluster through the supported simulation.nodes
      // re-initialization path (which rebuilds the strength cache and the
      // force's node binding on both implementations).
      const addCluster = nodes => {
        for (let k = 0; k < 6; ++k) {
          nodes.push({
            x: 8 + k * 3.13 + (k % 2) * 0.57,
            y: -84 + (k % 3) * 2.71 + k * 0.13,
            vx: 0, vy: 0
          });
        }
      };
      addCluster(A);
      addCluster(B);
      simA.nodes(A);
      simB.nodes(B);

      // Change per-node strengths after the tree/cache rebuild.
      const strengthAccessor = (node, index) => (index < 3 ? -60 : -30);
      approximate.strength(strengthAccessor);
      exact.strength(strengthAccessor);

      for (let tick = 0; tick < 4; ++tick) {
        simA.tick(1);
        simB.tick(1);
      }
      assert.ok(divergence() < 1e-9, `parity after node addition + strength change: ${divergence()}`);

      // Remove every other node; simulation.nodes re-indexes and re-inits.
      A = A.filter((node, index) => index % 2 === 0);
      B = B.filter((node, index) => index % 2 === 0);
      simA.nodes(A);
      simB.nodes(B);

      for (let tick = 0; tick < 4; ++tick) {
        simA.tick(1);
        simB.tick(1);
      }
      assert.ok(divergence() < 1e-7, `parity after node removal: ${divergence()}`);

      for (const nodes of [A, B]) {
        for (const node of nodes) {
          assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y) &&
                    Number.isFinite(node.vx) && Number.isFinite(node.vy),
            "all positions and velocities stay finite after mutation");
        }
      }
    });

    it("rebuilds the aggregate tree for a long-lived force after moves and cache refreshes", () => {
      const nodes = farFieldNodes().slice(0, 10).map(node => Object.assign({}, node));
      // A constant 0.5 source makes the coincidence jiggle exactly zero, so
      // this rebuild/cache test is independent of random-stream sequencing;
      // the seeded jiggle contract is covered by the golden tests below.
      const zeroJiggleRandom = () => 0.5;
      const force = forceManyBody().theta(0.5);
      force.initialize(nodes, zeroJiggleRandom);

      const applyOnce = current => {
        for (const node of current) {
          node.vx = 0;
          node.vy = 0;
        }
        force(1);
        return current.map(node => ({vx: node.vx, vy: node.vy}));
      };

      // Runs the long-lived instance and cross-checks it against a fresh
      // error view (fresh tree + certified budget) at the same geometry.
      const check = (current, strengthValue) => {
        const actual = applyOnce(current);
        const view = measureApproximation(current, {
          theta: 0.5, strength: strengthValue, random: zeroJiggleRandom
        });

        for (let i = 0; i < current.length; ++i) {
          assert.ok(Math.abs(actual[i].vx - view.approximate[i].vx) < 1e-10,
            "long-lived force must match a freshly built tree at the same positions");
          assert.ok(Math.abs(actual[i].vy - view.approximate[i].vy) < 1e-10);

          const error = Math.hypot(
            actual[i].vx - view.exact[i].vx,
            actual[i].vy - view.exact[i].vy
          );
          assert.ok(error <= view.targets[i].budget + 1e-9,
            `mutation step node ${i} error ${error} outside budget ${view.targets[i].budget}`);
        }
        return actual;
      };

      check(nodes, -30);

      // Move the existing nodes by a rigid rotation: distances and the
      // error regime are preserved, but every tree cell changes.  The next
      // force application must rebuild the quadtree from the new positions
      // (the production force constructs a fresh quadtree per call).
      const angle = 0.41;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      for (const node of nodes) {
        const x = node.x;
        const y = node.y;
        node.x = x * cos - y * sin;
        node.y = x * sin + y * cos;
      }
      check(nodes, -30);

      // Add nodes and re-run the supported initialize path (as
      // simulation.nodes does); the strength cache is reallocated.
      for (let k = 0; k < 5; ++k) {
        nodes.push({
          index: nodes.length,
          x: 40 + k * 2.2,
          y: 30 + (k % 2) * 1.9,
          vx: 0, vy: 0
        });
      }
      force.initialize(nodes, zeroJiggleRandom);
      const beforeStrengthChange = check(nodes, -30);

      // Changing the strength accessor rebuilds the cached per-node strengths.
      force.strength(-60);
      const afterStrengthChange = check(nodes, -60);
      const scale = Math.hypot(afterStrengthChange[0].vx, afterStrengthChange[0].vy)
                  / Math.hypot(beforeStrengthChange[0].vx, beforeStrengthChange[0].vy);
      assert.ok(Math.abs(scale - 2) < 1e-9, `strength cache refresh must scale forces by 2, got ${scale}`);

      // Remove half the nodes and re-initialize against the reduced array.
      const kept = nodes.filter((node, index) => index % 2 === 0);
      kept.forEach((node, index) => { node.index = index; });
      force.initialize(kept, zeroJiggleRandom);
      check(kept, -60);
    });
  });

  describe("near-field behaviour is invariant to the approximation tradeoff", () => {
    it("processes a close non-coincident pair identically for every theta", () => {
      const rows = [];
      for (const theta of [0.9, 0.5, 0.1, 0.01, 0]) {
        const pair = [
          {index: 0, x: 0, y: 0, vx: 0, vy: 0},
          {index: 1, x: 2, y: 0.001, vx: 0, vy: 0}
        ];
        const force = forceManyBody().theta(theta);
        force.initialize(pair, lcg());
        force(1);
        rows.push([pair[0].vx, pair[0].vy, pair[1].vx, pair[1].vy]);
      }

      // The close pair never satisfies the Barnes-Hut acceptance predicate,
      // so the direct arithmetic path is used at every theta and the
      // results must be bit-identical across the precision tradeoff.
      for (let row = 1; row < rows.length; ++row) {
        for (let component = 0; component < 4; ++component) {
          assert.strictEqual(rows[row][component], rows[0][component],
            `close-pair component ${component} changed at theta row ${row}`);
        }
      }

      const reference = exactManyBody(
        [{index: 0, x: 0, y: 0}, {index: 1, x: 2, y: 0.001}],
        {}
      );
      assert.ok(Math.abs(rows[0][0] - reference[0].vx) < 1e-12);
      assert.ok(Math.abs(rows[0][1] - reference[0].vy) < 1e-12);
      assert.ok(Math.abs(rows[0][2] - reference[1].vx) < 1e-12);
      assert.ok(Math.abs(rows[0][3] - reference[1].vy) < 1e-12);
    });

    it("applies the distanceMin clamp identically for every theta", () => {
      for (const distanceMin of [1, 2]) {
        const expected = distanceMin === 1 ? -30 : -15;
        const velocities = [];
        for (const theta of [0.9, 0.1, 0]) {
          const pair = [
            {index: 0, x: 0, y: 0, vx: 0, vy: 0},
            {index: 1, x: 0.5, y: 0, vx: 0, vy: 0}
          ];
          const force = forceManyBody().theta(theta).distanceMin(distanceMin);
          // A constant 0.5 source makes jiggle = 0 exactly, isolating the clamp.
          force.initialize(pair, () => 0.5);
          force(1);
          velocities.push(pair[0].vx);
          assert.ok(Math.abs(pair[0].vx - expected) < 1e-12,
            `distanceMin=${distanceMin} theta=${theta} vx=${pair[0].vx}`);
        }
        assert.strictEqual(velocities[0], velocities[1]);
        assert.strictEqual(velocities[1], velocities[2]);
      }
    });

    it("keeps the seeded coincident-pair force identical across theta values", () => {
      const rows = [];
      for (const theta of [0.9, 0.5, 0.1]) {
        const pair = [
          {index: 0, x: 0, y: 0, vx: 0, vy: 0},
          {index: 1, x: 0, y: 0, vx: 0, vy: 0}
        ];
        const force = forceManyBody().theta(theta);
        force.initialize(pair, lcg());
        force(1);
        rows.push({
          f0: [pair[0].vx, pair[0].vy],
          f1: [pair[1].vx, pair[1].vy]
        });
      }

      for (const row of rows) {
        assert.ok(Math.abs(row.f0[0] - COINCIDENT_FORCE_NODE_0[0]) < 1e-10);
        assert.ok(Math.abs(row.f0[1] - COINCIDENT_FORCE_NODE_0[1]) < 1e-10);
        assert.ok(Math.abs(row.f1[0] - COINCIDENT_FORCE_NODE_1[0]) < 1e-10);
        assert.ok(Math.abs(row.f1[1] - COINCIDENT_FORCE_NODE_1[1]) < 1e-10);
      }

      // Same LCG seed and same traversal (l2 = 0 always rejects aggregation):
      // the random direction contract must not depend on the theta tradeoff.
      assert.strictEqual(rows[1].f0[0], rows[0].f0[0]);
      assert.strictEqual(rows[1].f0[1], rows[0].f0[1]);
      assert.strictEqual(rows[2].f1[0], rows[0].f1[0]);
      assert.strictEqual(rows[2].f1[1], rows[0].f1[1]);
    });
  });
});
