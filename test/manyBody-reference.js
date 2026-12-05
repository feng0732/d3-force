// Test support for the far-field (many-body / Barnes-Hut) approximation.
//
// The production force lives in src/manyBody.js.  This module provides three
// independent pieces of cross-protection for its approximation error view:
//
// 1. exactManyBody - a small, deliberately simple brute-force reference that
//    evaluates every ordered pair with the same kernel and the same
//    distanceMin / distanceMax / coincidence-jiggle contract as the
//    production force.  It is the "small-scale exact reference".
//
// 2. createExactManyBodyForce - the same brute-force computation exposed as a
//    drop-in simulation force (initialize / strength / distanceMin /
//    distanceMax / theta) so the approximate tree path and the pointwise
//    path can be driven through the real forceSimulation update and velocity
//    decay loop.
//
// 3. measureApproximation - runs the real forceManyBody and, in parallel,
//    replays the same quadtree visit decisions.  For every cell that the
//    Barnes-Hut criterion accepts as an aggregate it records the exact
//    contribution of the cell's members together with an explainable
//    analytical error bound (see centroidKernelBound).
//
// The bound is a genuine a-priori ceiling, not a fitted tolerance: for a cell
// C of m equally-signed nodes with common strength |s|, centroid c, target
// p, d = |c - p| and offsets delta_j = q_j - c (with sum delta_j = 0), the
// kernel u(z) = z / |z|^2 satisfies
//
//   |D^2 u(z)[h,h]| <= 14 |h|^2 / |z|^3
//
// along the segment from c - p to q_j - p, which stays at least d - rho from
// the origin when rho = max |delta_j| < d.  The first-order Taylor term
// cancels because the aggregate is placed at the centroid, leaving
//
//   |F_exact(C) - F_aggregate(C)|
//     <= 7 * alpha * |s| * sum_j |delta_j|^2 / (d - rho)^3.
//
// The tests assert both that every measured cell residual obeys this bound
// and that the whole-node error is covered by the sum of the cell budgets.

import {quadtree} from "d3-quadtree";
import forceManyBody from "../src/manyBody.js";
import lcg from "../src/lcg.js";
import {x as quadtreeX, y as quadtreeY} from "../src/simulation.js";

export const DEFAULT_STRENGTH = -30;
export const DEFAULT_THETA = 0.9;
export const DEFAULT_DISTANCE_MIN = 1;
export const DEFAULT_DISTANCE_MAX = Infinity;

// The public simulation.velocityDecay() getter reports the *removed*
// fraction; the integrator multiplies velocity by 1 - that fraction.
// The stock default is 0.4, i.e. a per-tick velocity multiplier of 0.6.
export const DEFAULT_VELOCITY_DECAY_PUBLIC = 0.4;
export const DEFAULT_VELOCITY_MULTIPLIER = 0.6;

export function centroidKernelBound({alpha = 1, strengthAbs, sumOffsetSquared, d, rho}) {
  if (!(d > rho)) return Infinity; // segment can reach the kernel pole; no finite Lipschitz ceiling
  return 7 * Math.abs(alpha) * strengthAbs * sumOffsetSquared / Math.pow(d - rho, 3);
}

// Brute-force pairwise reference.  Returns a fresh array of
// {vx, vy} impulse vectors (already scaled by alpha), one per node.
export function exactManyBody(nodes, options = {}) {
  const strength = options.strength === undefined ? DEFAULT_STRENGTH : options.strength;
  const alpha = options.alpha === undefined ? 1 : options.alpha;
  const distanceMin = options.distanceMin === undefined ? DEFAULT_DISTANCE_MIN : options.distanceMin;
  const distanceMax = options.distanceMax === undefined ? DEFAULT_DISTANCE_MAX : options.distanceMax;
  const random = options.random || lcg();

  const distanceMin2 = distanceMin * distanceMin;
  const distanceMax2 = distanceMax * distanceMax;
  const strengths = new Array(nodes.length);
  for (let i = 0; i < nodes.length; ++i) {
    strengths[i] = typeof strength === "function" ? +strength(nodes[i], i, nodes) : +strength;
  }

  const forces = nodes.map(() => ({vx: 0, vy: 0}));

  for (let i = 0; i < nodes.length; ++i) {
    const target = nodes[i];
    for (let j = 0; j < nodes.length; ++j) {
      if (i === j) continue;
      const source = nodes[j];
      let dx = source.x - target.x;
      let dy = source.y - target.y;
      let l2 = dx * dx + dy * dy;

      // distanceMax is tested against the un-jittered squared distance,
      // matching the direct branch of src/manyBody.js.
      if (l2 >= distanceMax2) continue;

      if (dx === 0) {
        dx = (random() - 0.5) * 1e-6;
        l2 += dx * dx;
      }
      if (dy === 0) {
        dy = (random() - 0.5) * 1e-6;
        l2 += dy * dy;
      }

      // distanceMin caps the magnitude of very close interactions.
      if (l2 < distanceMin2) l2 = Math.sqrt(distanceMin2 * l2);

      const weight = strengths[j] * alpha / l2;
      forces[i].vx += dx * weight;
      forces[i].vy += dy * weight;
    }
  }

  return forces;
}

// Drop-in replacement for forceManyBody() that evaluates every pair
// directly.  It exposes the same lifecycle surface used by forceSimulation.
export function createExactManyBodyForce(options = {}) {
  let nodes = null;
  let random = lcg();
  let strength = options.strength === undefined ? DEFAULT_STRENGTH : options.strength;
  let distanceMin = options.distanceMin === undefined ? DEFAULT_DISTANCE_MIN : options.distanceMin;
  let distanceMax = options.distanceMax === undefined ? DEFAULT_DISTANCE_MAX : options.distanceMax;

  function force(alpha) {
    const reference = exactManyBody(nodes, {strength, alpha, distanceMin, distanceMax, random});
    for (let i = 0; i < nodes.length; ++i) {
      nodes[i].vx += reference[i].vx;
      nodes[i].vy += reference[i].vy;
    }
  }

  force.initialize = function(_nodes, _random) {
    nodes = _nodes;
    if (_random) random = _random;
  };

  force.strength = function(value) {
    if (arguments.length) {
      strength = typeof value === "function" ? value : +value;
      return force;
    }
    return strength;
  };

  force.distanceMin = function(value) {
    if (arguments.length) {
      distanceMin = +value;
      return force;
    }
    return distanceMin;
  };

  force.distanceMax = function(value) {
    if (arguments.length) {
      distanceMax = +value;
      return force;
    }
    return distanceMax;
  };

  // The pointwise path has no aggregation threshold; theta is accepted so
  // tests can wire it into the same configuration helper.
  force.theta = function() {
    return 0;
  };

  return force;
}

function collectMembers(quad, acc) {
  if (quad.length) {
    for (let i = 0; i < 4; ++i) {
      if (quad[i]) collectMembers(quad[i], acc);
    }
  } else {
    let q = quad;
    do {
      acc.push(q.data);
      q = q.next;
    } while (q);
  }
  return acc;
}

// Runs the production force and replays its Barnes-Hut decisions.
// Returns:
//   approximate - raw per-node impulse from the real forceManyBody instance
//   exact       - independent brute-force reference at the same settings
//   targets     - per-node {error, budget, cells} where each accepted
//                 aggregate cell carries its measured residual and bound
//   maxError    - largest Euclidean force error over nodes
//   maxBudget   - largest per-node summed analytical budget
//   totalBudget - sum of all cell budgets
export function measureApproximation(nodes, options = {}) {
  const theta = options.theta === undefined ? DEFAULT_THETA : options.theta;
  const strength = options.strength === undefined ? DEFAULT_STRENGTH : options.strength;
  const alpha = options.alpha === undefined ? 1 : options.alpha;
  const distanceMin = options.distanceMin === undefined ? DEFAULT_DISTANCE_MIN : options.distanceMin;
  const distanceMax = options.distanceMax === undefined ? DEFAULT_DISTANCE_MAX : options.distanceMax;
  const random = options.random || lcg();

  // Work on copies so the view never perturbs the caller's node velocities.
  const work = nodes.map(node => Object.assign({}, node, {vx: 0, vy: 0}));
  const n = work.length;

  const strengths = new Array(n);
  for (let i = 0; i < n; ++i) {
    strengths[work[i].index] = typeof strength === "function"
      ? +strength(work[i], i, work)
      : +strength;
  }

  const force = forceManyBody();
  force.theta(theta);
  force.distanceMin(distanceMin);
  force.distanceMax(distanceMax);
  force.initialize(work, random);
  if (options.strength !== undefined) force.strength(strength);
  force(alpha);

  const approximate = work.map(node => ({vx: node.vx, vy: node.vy}));
  // Share the controlled random source so jiggle handling stays consistent
  // between the production run, the partition replay and the reference.
  const exact = exactManyBody(work, {strength, alpha, distanceMin, distanceMax, random});

  // Instrumented replay of the exact accumulation + visit logic.
  const theta2 = theta * theta;
  const distanceMin2 = distanceMin * distanceMin;
  const distanceMax2 = distanceMax * distanceMax;
  const tree = quadtree(work, quadtreeX, quadtreeY).visitAfter(accumulate);
  const targets = [];

  function accumulate(quad) {
    let total = 0;
    let q;
    let childStrengthAbs;
    let weight = 0;
    let cx = 0;
    let cy = 0;
    let i;

    if (quad.length) {
      for (i = 0; i < 4; ++i) {
        if ((q = quad[i]) && (childStrengthAbs = Math.abs(q.value))) {
          total += q.value;
          weight += childStrengthAbs;
          cx += childStrengthAbs * q.x;
          cy += childStrengthAbs * q.y;
        }
      }
      quad.x = cx / weight;
      quad.y = cy / weight;
    } else {
      q = quad;
      q.x = q.data.x;
      q.y = q.data.y;
      do {
        total += strengths[q.data.index];
      } while ((q = q.next));
    }

    quad.value = total;
  }

  for (let i = 0; i < n; ++i) {
    const target = work[i];
    const cells = [];

    tree.visit(function apply(quad, x0, y0, x1) {
      if (!quad.value) return true;

      const cx = quad.x - target.x;
      const cy = quad.y - target.y;
      const width = x1 - x0;
      const l2 = cx * cx + cy * cy;

      // Same acceptance predicate as src/manyBody.js.
      if (width * width / theta2 < l2) {
        const members = collectMembers(quad, []);

        // What the aggregate path actually adds for this cell.
        let aggX = cx;
        let aggY = cy;
        let aggL2 = l2;
        let aggVx = 0;
        let aggVy = 0;
        if (l2 < distanceMax2) {
          if (aggX === 0) {
            aggX = (random() - 0.5) * 1e-6;
            aggL2 += aggX * aggX;
          }
          if (aggY === 0) {
            aggY = (random() - 0.5) * 1e-6;
            aggL2 += aggY * aggY;
          }
          if (aggL2 < distanceMin2) aggL2 = Math.sqrt(distanceMin2 * aggL2);
          aggVx = aggX * quad.value * alpha / aggL2;
          aggVy = aggY * quad.value * alpha / aggL2;
        }

        // Exact contribution of the cell's members (reference partition).
        let exactVx = 0;
        let exactVy = 0;
        for (const member of members) {
          if (member === target) continue;
          let dx = member.x - target.x;
          let dy = member.y - target.y;
          let ml2 = dx * dx + dy * dy;
          if (ml2 >= distanceMax2) continue;
          if (dx === 0) {
            dx = (random() - 0.5) * 1e-6;
            ml2 += dx * dx;
          }
          if (dy === 0) {
            dy = (random() - 0.5) * 1e-6;
            ml2 += dy * dy;
          }
          if (ml2 < distanceMin2) ml2 = Math.sqrt(distanceMin2 * ml2);
          const weight = strengths[member.index] * alpha / ml2;
          exactVx += dx * weight;
          exactVy += dy * weight;
        }

        const residual = Math.hypot(aggVx - exactVx, aggVy - exactVy);

        // Geometry moments around the aggregate centroid.
        const centroidDistance = Math.sqrt(l2);
        let sumOffsetSquared = 0;
        let rho = 0;
        for (const member of members) {
          const dx = member.x - quad.x;
          const dy = member.y - quad.y;
          const offset2 = dx * dx + dy * dy;
          sumOffsetSquared += offset2;
          if (offset2 > rho * rho) rho = Math.sqrt(offset2);
        }

        const uniformSignedStrength = members.every(
          member => strengths[member.index] === strengths[members[0].index]
        );
        const bound = quad.length && uniformSignedStrength
          ? centroidKernelBound({
              alpha,
              strengthAbs: Math.abs(strengths[members[0].index]),
              sumOffsetSquared,
              d: centroidDistance,
              rho
            })
          : Infinity;

        cells.push({
          internal: !!quad.length,
          width,
          distance: centroidDistance,
          radius: rho,
          sumOffsetSquared,
          count: members.length,
          residual,
          bound,
          uniformSignedStrength
        });

        return true; // prune: the production apply does the same
      }

      // Non-accepted cells are processed pointwise by the production code;
      // their arithmetic is exactly the reference kernel and needs no
      // aggregate bound.  Returning undefined lets the visit descend.
      return;
    });

    const error = Math.hypot(
      approximate[i].vx - exact[i].vx,
      approximate[i].vy - exact[i].vy
    );
    let budget = 0;
    for (const cell of cells) {
      if (cell.internal) budget += cell.bound;
    }

    targets.push({
      index: i,
      x: target.x,
      y: target.y,
      approximate: approximate[i],
      exact: exact[i],
      error,
      budget,
      cells
    });
  }

  return {
    targets,
    approximate,
    exact,
    maxError: Math.max.apply(null, targets.map(t => t.error)),
    maxBudget: Math.max.apply(null, targets.map(t => t.budget)),
    totalBudget: targets.reduce((sum, t) => sum + t.budget, 0)
  };
}

// Controlled far-field geometry: three nearby observers plus two compact
// clusters at known distances.  Coordinates are deliberately irrational-ish
// so no two nodes share an exact x or y coordinate (the coincidence jiggle
// path is covered separately by golden tests).  At theta = 0.9 the two
// clusters are aggregated while the close observer pairs stay direct.
export function farFieldNodes() {
  const nodes = [];
  const add = (x, y) => nodes.push({index: nodes.length, x, y, vx: 0, vy: 0});

  add(0.31, 0.73);
  add(4.27, 0.31);
  add(0.17, 6.41);

  // 3x3 cluster centered near (70, 0), spacing 2 with a slight shear.
  for (let gy = -1; gy <= 1; ++gy) {
    for (let gx = -1; gx <= 1; ++gx) {
      add(70 + gx * 2 + gy * 0.37, gy * 2 + gx * 0.23);
    }
  }

  // 2x3 cluster centered near (-64, 24), spacing 2.5 with a slight shear.
  for (let gy = 0; gy < 2; ++gy) {
    for (let gx = -1; gx <= 1; ++gx) {
      add(-64 + gx * 2.5 + gy * 0.61, 24 + (gy - 0.5) * 2.5 + gx * 0.41);
    }
  }

  return nodes;
}

export function vectorDistance(a, b) {
  return Math.hypot(a.vx - b.vx, a.vy - b.vy);
}

export function maxVectorError(actual, expected) {
  let max = 0;
  for (let i = 0; i < actual.length; ++i) {
    max = Math.max(max, vectorDistance(actual[i], expected[i]));
  }
  return max;
}

export function maxPositionDistance(a, b) {
  let max = 0;
  for (let i = 0; i < a.length; ++i) {
    max = Math.max(max, Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y));
  }
  return max;
}

export function maxVelocityDistance(a, b) {
  let max = 0;
  for (let i = 0; i < a.length; ++i) {
    max = Math.max(max, Math.hypot(a[i].vx - b[i].vx, a[i].vy - b[i].vy));
  }
  return max;
}
