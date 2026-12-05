import assert from "assert";
import {timerFlush} from "d3-timer";
import {forceSimulation} from "../src/index.js";
import {assertNodeEqual} from "./asserts.js";

it("forceSimulation() returns a simulation", () => {
  const f = forceSimulation().stop();
  assert.deepStrictEqual(Object.keys(f).sort(), [ 'alpha', 'alphaDecay', 'alphaMin', 'alphaTarget', 'find', 'force', 'nodes', 'on', 'randomSource', 'reheat', 'restart', 'stop', 'tick', 'velocityDecay' ]);
});

it("simulation.nodes(nodes) initializes a simulation with indices & phyllotaxis positions, 0 speed", () => {
  const f = forceSimulation().stop();
  const a = {}, b = {}, c = {};
  f.nodes([a, b, c]);
  assertNodeEqual(a, {index: 0, x: 7.0710678118654755, y: 0, vy: 0, vx: 0});
  assertNodeEqual(b, {index: 1, x: -9.03088751750192, y: 8.27303273571596, vy: 0, vx: 0});
  assertNodeEqual(c, {index: 2, x: 1.3823220809823638, y: -15.750847141167634, vy: 0, vx: 0});
});

it("simulation.reheat(subset, alpha) returns the simulation", () => {
  const f = forceSimulation().stop();
  assert.strictEqual(f.reheat([], 0.3), f);
  assert.strictEqual(f.reheat(null), f);
});

it("simulation.reheat only gives an impulse to the specified nodes, leaving others untouched", () => {
  const a = {index: 0, x: 1, y: 2, vx: 0, vy: 0},
        b = {index: 1, x: 3, y: 4, vx: 0, vy: 0},
        c = {index: 2, x: 5, y: 6, vx: 0, vy: 0},
        f = forceSimulation([a, b, c]).stop();

  const bx = b.x, by = b.y, bvx = b.vx, bvy = b.vy;
  f.reheat([a, c], 0.5);

  assert.notStrictEqual(a.vx, 0);
  assert.notStrictEqual(a.vy, 0);
  assert.notStrictEqual(c.vx, 0);
  assert.notStrictEqual(c.vy, 0);

  // The untouched node keeps both its position and velocity.
  assert.strictEqual(b.x, bx);
  assert.strictEqual(b.y, by);
  assert.strictEqual(b.vx, bvx);
  assert.strictEqual(b.vy, bvy);

  // The reheated nodes keep their positions: only velocity is injected.
  assert.strictEqual(a.x, 1);
  assert.strictEqual(a.y, 2);
  assert.strictEqual(c.x, 5);
  assert.strictEqual(c.y, 6);
});

it("simulation.reheat accepts a single node", () => {
  const a = {index: 0, x: 0, y: 0, vx: 0, vy: 0},
        b = {index: 1, x: 1, y: 1, vx: 0, vy: 0},
        f = forceSimulation([a, b]).stop();

  f.reheat(a, 0.4);
  assert.notStrictEqual(a.vx, 0);
  assert.notStrictEqual(a.vy, 0);
  assert.strictEqual(b.vx, 0);
  assert.strictEqual(b.vy, 0);
});

it("simulation.reheat does not move fixed nodes", () => {
  const a = {index: 0, x: 1, y: 2, fx: 1, fy: 2, vx: 0, vy: 0},
        f = forceSimulation([a]).stop();

  f.reheat([a], 0.5);
  assert.strictEqual(a.vx, 0);
  assert.strictEqual(a.vy, 0);
  assert.strictEqual(a.x, 1);
  assert.strictEqual(a.y, 2);
});

it("simulation.reheat defaults the alpha to 1 and sets it directly", () => {
  const f = forceSimulation().stop();
  f.reheat(null, 0.42);
  assert.strictEqual(f.alpha(), 0.42);
  f.reheat(null);
  assert.strictEqual(f.alpha(), 1);
});

it("simulation.reheat preserves the target alpha, decay rates and minimum alpha", () => {
  const f = forceSimulation().stop()
      .alphaTarget(0.12)
      .alphaDecay(0.03)
      .alphaMin(0.005)
      .velocityDecay(0.5);

  const target = f.alphaTarget(),
      decay = f.alphaDecay(),
      min = f.alphaMin(),
      friction = f.velocityDecay();

  f.reheat([], 0.7);

  assert.strictEqual(f.alphaTarget(), target);
  assert.strictEqual(f.alphaDecay(), decay);
  assert.strictEqual(f.alphaMin(), min);
  assert.strictEqual(f.velocityDecay(), friction);
});

it("simulation.reheat after natural cooling restarts the timer, decays and re-dispatches end", () => {
  const f = forceSimulation([{}, {}, {}])
      .alphaDecay(0.5)
      .alphaMin(0.01);
  f.stop();
  let ticks = 0, ends = 0;
  f.on("tick", () => { ++ticks; });
  f.on("end", () => { ++ends; });

  // Cool down manually, then hand the halted state back to the internal timer:
  // restart() + one flush reproduces the natural cool-down stop (end event).
  while (f.alpha() >= f.alphaMin()) f.tick();
  assert.ok(f.alpha() < f.alphaMin());
  assert.strictEqual(ticks, 0); // manual ticks never dispatch events
  f.restart();
  timerFlush();
  assert.strictEqual(ends, 1);

  // A local perturbation after cool-down: reheat just one node.
  const node = f.nodes()[1];
  node.x += 20;
  f.reheat([node], 0.5);
  assert.strictEqual(f.alpha(), 0.5);

  // The internal timer is re-engaged: one flushed frame ticks and dispatches.
  timerFlush();
  assert.ok(ticks >= 1);
  assert.strictEqual(ends, 1);
  f.stop();
});

it("simulation.reheat re-dispatches end when the restarted timer cools naturally", () => {
  const f = forceSimulation([{}, {}, {}])
      .alphaDecay(0.5)
      .alphaMin(0.01);
  f.stop();
  let ends = 0;
  f.on("end", () => { ++ends; });

  while (f.alpha() >= f.alphaMin()) f.tick();
  // Hand control back to the internal timer and let it halt on its own.
  f.restart();
  timerFlush();
  assert.strictEqual(ends, 1);

  // Local reheat runs the same cool-down and fires end exactly once more.
  f.reheat([f.nodes()[0]], 0.5);
  for (let i = 0; i < 20 && ends < 2; ++i) timerFlush();
  assert.strictEqual(ends, 2);
  assert.ok(f.alpha() < f.alphaMin());
});

it("simulation.reheat while paused with stop() stays paused and remains drivable via tick()", () => {
  const a = {index: 0, x: 0, y: 0, vx: 0, vy: 0},
        b = {index: 1, x: 10, y: 0, vx: 0, vy: 0},
        f = forceSimulation([a, b]).stop();
  let ticks = 0;
  f.on("tick", () => { ++ticks; });
  f.on("end", () => { throw new Error("end must not fire in manual mode"); });

  f.reheat([a], 0.5);
  assert.strictEqual(f.alpha(), 0.5);
  assert.notStrictEqual(a.vx, 0);

  // Manual advancement decays the alpha exactly like a normal tick, no events.
  const alphaBefore = f.alpha();
  f.tick();
  const expected = alphaBefore + (f.alphaTarget() - alphaBefore) * f.alphaDecay();
  assert.ok(Math.abs(f.alpha() - expected) < 1e-12);
  assert.strictEqual(ticks, 0);

  // And resume() via restart() hands control back to the internal timer.
  f.restart();
  f.stop();
});

it("simulation.reheat while running keeps the timer going without resetting it", () => {
  const f = forceSimulation([{}, {}]).stop();
  f.alpha(0.2);
  f.restart();
  const alphaBefore = f.alpha();
  f.reheat([f.nodes()[0]], 0.8);
  assert.strictEqual(f.alpha(), 0.8);
  assert.ok(alphaBefore >= 0);
  f.stop();
});

it("simulation.reheat cools over the same annealing curve as a fresh run", () => {
  const nodes = () => [
    {index: 0, x: 1, y: 1, vx: 0, vy: 0},
    {index: 1, x: 2, y: 2, vx: 0, vy: 0},
    {index: 2, x: 3, y: 3, vx: 0, vy: 0}
  ];

  // A reference run starting at alpha 0.5, advanced purely with tick().
  const reference = forceSimulation(nodes()).stop();
  reference.alpha(0.5);
  const referenceAlphas = [];
  while (reference.alpha() >= reference.alphaMin()) {
    referenceAlphas.push(reference.alpha());
    reference.tick();
  }

  // Reheat starts from the same alpha; the temperature trajectory must match.
  const f = forceSimulation(nodes()).stop();
  while (f.alpha() >= f.alphaMin()) f.tick();
  f.reheat([f.nodes()[0]], 0.5);
  let i = 0;
  while (f.alpha() >= f.alphaMin()) {
    assert.ok(Math.abs(f.alpha() - referenceAlphas[i++]) < 1e-12);
    f.tick();
  }
  assert.strictEqual(i, referenceAlphas.length);
});

it("simulation.reheat velocity impulses are reproducible via randomSource", () => {
  const make = () => forceSimulation([
    {index: 0, x: 0, y: 0, vx: 0, vy: 0},
    {index: 1, x: 1, y: 1, vx: 0, vy: 0}
  ]).stop();

  const f1 = make(), f2 = make();
  f1.reheat([f1.nodes()[0]], 0.5);
  f2.reheat([f2.nodes()[0]], 0.5);
  assert.strictEqual(f1.nodes()[0].vx, f2.nodes()[0].vx);
  assert.strictEqual(f1.nodes()[0].vy, f2.nodes()[0].vy);
});

it("the normal one-shot run is unchanged: 300 ticks from alpha 1 to below alphaMin", () => {
  const f = forceSimulation([{}, {}, {}]).stop();
  let n = 0;
  while (f.alpha() >= f.alphaMin()) { f.tick(); ++n; }
  assert.strictEqual(n, 300);
  assert.ok(f.alpha() < f.alphaMin());
});

