import assert from "assert";
import {forceSimulation, forceLink} from "../src/index.js";

// Business identifier used by the relationship graph instead of the numeric
// node index assigned by the simulation.
function bizId(node) {
  return node.bizId;
}

// The simulation is driven manually (it is created stopped). After an
// incremental load the layout alpha is reset, exactly as an application would
// restart the simulation when feeding in new data.
function settle(simulation, ticks) {
  simulation.alpha(1);
  simulation.tick(ticks);
}

function linkLength(link) {
  return Math.hypot(link.target.x - link.source.x, link.target.y - link.source.y);
}

function assertConverged(link, expected, delta) {
  const actual = linkLength(link);
  assert.ok(
    Math.abs(actual - expected) <= delta,
    `expected rebound link to settle at distance ${expected}, but got ${actual}`
  );
}

function graphWithLink(link) {
  const simulation = forceSimulation().stop();
  simulation.force("link", link);
  return simulation;
}

it("forceLink rebinds id endpoints to the replacement node objects after incremental load", () => {
  const link = forceLink().id(bizId).distance(120);
  const simulation = graphWithLink(link);

  // Initial load: two node objects and an edge expressed with business ids.
  const oldA = {bizId: "A", x: -200, y: 0};
  const oldB = {bizId: "B", x: 200, y: 0};
  const oldLinks = [{source: "A", target: "B"}];
  simulation.nodes([oldA, oldB]);
  link.links(oldLinks);
  settle(simulation, 300);
  assertConverged(oldLinks[0], 120, 1e-6);

  // Incremental load replaces every node object and rebuilds the edge set.
  const newA = {bizId: "A", x: -400, y: 120};
  const newB = {bizId: "B", x: 400, y: -120};
  const nextNodes = [newA, newB];
  const nextLinks = [{source: "A", target: "B"}];

  simulation.nodes(nextNodes);
  link.links(nextLinks);

  // The simulation now owns the new object collection...
  assert.strictEqual(simulation.nodes(), nextNodes);

  // ...and the rebuilt edge endpoints are re-bound to the NEW objects via the
  // business-id accessor, never to the objects from the previous collection.
  assert.strictEqual(nextLinks[0].source, newA);
  assert.strictEqual(nextLinks[0].target, newB);
  assert.notStrictEqual(nextLinks[0].source, oldA);
  assert.notStrictEqual(nextLinks[0].target, oldB);

  // The detached objects from the previous collection must not be integrated
  // or moved by the rebound spring.
  const oldAX = oldA.x;
  const oldAY = oldA.y;
  const oldBX = oldB.x;
  const oldBY = oldB.y;

  settle(simulation, 600);
  assertConverged(nextLinks[0], 120, 1e-6);
  assert.strictEqual(oldA.x, oldAX);
  assert.strictEqual(oldA.y, oldAY);
  assert.strictEqual(oldB.x, oldBX);
  assert.strictEqual(oldB.y, oldBY);
});

it("forceLink rebinds rebuilt links even when edges are installed before the replaced nodes", () => {
  const link = forceLink().id(bizId).distance(d => d.rest);
  const simulation = graphWithLink(link);

  // First collection, same business ids as the incremental batch.
  const oldA = {bizId: "A", x: 0, y: 0};
  const oldB = {bizId: "B", x: 0, y: 0};
  const oldC = {bizId: "C", x: 0, y: 0};
  simulation.nodes([oldA, oldB, oldC]);
  link.links([
    {source: "A", target: "B", rest: 100},
    {source: "B", target: "C", rest: 100}
  ]);

  // Incremental load: the rebuilt edge array is published first (its ids are
  // resolved against the still-current collection), then the node objects are
  // replaced. Re-initialization must re-bind the already-object endpoints to
  // the replacement objects by business id.
  const newA = {bizId: "A", x: -350, y: 0};
  const newB = {bizId: "B", x: 350, y: 0};
  const newC = {bizId: "C", x: 0, y: 350};
  const nextNodes = [newA, newB, newC];
  const nextLinks = [
    {source: "A", target: "B", rest: 110},
    {source: "B", target: "C", rest: 55}
  ];

  link.links(nextLinks);
  simulation.nodes(nextNodes);

  assert.strictEqual(nextLinks[0].source, newA);
  assert.strictEqual(nextLinks[0].target, newB);
  assert.strictEqual(nextLinks[1].source, newB);
  assert.strictEqual(nextLinks[1].target, newC);
  assert.notStrictEqual(nextLinks[0].source, oldA);
  assert.notStrictEqual(nextLinks[1].target, oldC);

  settle(simulation, 600);
  assertConverged(nextLinks[0], 110, 1e-6);
  assertConverged(nextLinks[1], 55, 1e-6);
});

it("forceLink throws when a rebuilt edge references an unresolved business id", () => {
  const link = forceLink().id(bizId);
  const simulation = graphWithLink(link);
  simulation.nodes([{bizId: "A"}, {bizId: "B"}]);
  link.links([{source: "A", target: "B"}]);

  // The incremental collection keeps A and B but the rebuilt edges mention a
  // business id that has no matching node in the new object set.
  const replacedNodes = [{bizId: "A", x: 0, y: 0}, {bizId: "B", x: 1, y: 0}];
  simulation.nodes(replacedNodes);

  assert.throws(
    () => link.links([{source: "A", target: "MISSING"}]),
    /node not found: MISSING/
  );
});

it("forceLink reports a stale object endpoint whose business id disappeared from the new collection", () => {
  const link = forceLink().id(bizId);
  const simulation = graphWithLink(link);

  // Initial edges are expressed as ids and resolved to the first objects.
  const oldA = {bizId: "A", x: 0, y: 0};
  const oldGone = {bizId: "GONE", x: 10, y: 0};
  const links = [{source: "A", target: "GONE"}];
  simulation.nodes([oldA, oldGone]);
  link.links(links);
  assert.strictEqual(links[0].target, oldGone);

  // Incremental load replaces the collection and drops the GONE node. The
  // link still carries the stale object reference; rebinding by business id
  // must surface the unresolved endpoint instead of silently keeping it.
  const nextNodes = [
    {bizId: "A", x: 0, y: 0},
    {bizId: "B", x: 5, y: 0}
  ];
  assert.throws(
    () => simulation.nodes(nextNodes),
    /node not found: GONE/
  );
});

it("forceLink computes node degrees from the rebound collection", () => {
  const link = forceLink().id(bizId);
  const simulation = graphWithLink(link);

  // The previous collection was a single A-B edge: both degrees were 1.
  simulation.nodes([{bizId: "A"}, {bizId: "B"}]);
  link.links([{source: "A", target: "B"}]);

  // Incremental load replaces the objects and rebuilds a denser graph.
  // Degrees in the new collection: A=3, B=2, C=3, D=2.
  const nodes = [
    {bizId: "A", x: 0, y: 0},
    {bizId: "B", x: 100, y: 0},
    {bizId: "C", x: 100, y: 100},
    {bizId: "D", x: 0, y: 100}
  ];
  const links = [
    {source: "A", target: "B"}, // min(3, 2) = 2 -> default strength 1/2
    {source: "A", target: "C"}, // min(3, 3) = 3 -> default strength 1/3
    {source: "A", target: "D"}, // min(3, 2) = 2 -> default strength 1/2
    {source: "B", target: "C"}, // min(2, 3) = 2 -> default strength 1/2
    {source: "C", target: "D"}  // min(3, 2) = 2 -> default strength 1/2
  ];
  const expectedEndpoints = [
    ["A", "B"], ["A", "C"], ["A", "D"], ["B", "C"], ["C", "D"]
  ];
  const nodesById = new Map(nodes.map(node => [node.bizId, node]));

  simulation.nodes(nodes);
  link.links(links);

  // Every endpoint is bound to the corresponding object in the new set.
  links.forEach((edge, i) => {
    assert.strictEqual(edge.source, nodesById.get(expectedEndpoints[i][0]));
    assert.strictEqual(edge.target, nodesById.get(expectedEndpoints[i][1]));
  });

  // The default strength accessor is 1 / min(degree(source), degree(target));
  // invoking it on the rebound links exposes the recomputed degree counts and
  // proves they belong to the new object collection rather than the old one.
  const defaultStrength = link.strength();
  assert.strictEqual(defaultStrength(links[0]), 1 / 2);
  assert.strictEqual(defaultStrength(links[1]), 1 / 3);
  assert.strictEqual(defaultStrength(links[2]), 1 / 2);
  assert.strictEqual(defaultStrength(links[3]), 1 / 2);
  assert.strictEqual(defaultStrength(links[4]), 1 / 2);
});

it("forceLink re-evaluates the distance accessor against the rebuilt links and converges to those distances", () => {
  const distanceCalls = [];
  function distanceAccessor(edge, index, array) {
    distanceCalls.push({edge, index, array});
    return edge.rest;
  }

  const link = forceLink().id(bizId).distance(distanceAccessor);
  const simulation = graphWithLink(link);

  const firstNodes = [{bizId: "A", x: 0, y: 0}, {bizId: "B", x: 0, y: 0}];
  const firstLinks = [{source: "A", target: "B", rest: 50}];
  simulation.nodes(firstNodes);
  link.links(firstLinks);

  // Incremental load: replaced node objects and rebuilt edges carrying their
  // own business-defined rest distances.
  const nextNodes = [
    {bizId: "A", x: -300, y: 0},
    {bizId: "B", x: 300, y: 0},
    {bizId: "C", x: 0, y: 300}
  ];
  const nextLinks = [
    {source: "A", target: "B", rest: 140},
    {source: "B", target: "C", rest: 70}
  ];

  simulation.nodes(nextNodes);
  distanceCalls.length = 0;
  link.links(nextLinks);

  // The distance accessor was evaluated once per rebuilt link with the new link
  // object, its index, and the rebuilt array.
  assert.strictEqual(distanceCalls.length, nextLinks.length);
  assert.deepStrictEqual(distanceCalls.map(call => call.index), [0, 1]);
  assert.strictEqual(distanceCalls[0].edge, nextLinks[0]);
  assert.strictEqual(distanceCalls[1].edge, nextLinks[1]);
  assert.strictEqual(distanceCalls[0].array, nextLinks);
  assert.strictEqual(distanceCalls[1].array, nextLinks);

  // The stored distances drive the rebound springs to the accessor values.
  settle(simulation, 600);
  assertConverged(nextLinks[0], 140, 1e-6);
  assertConverged(nextLinks[1], 70, 1e-6);
});

it("forceLink keeps rebound springs converging to the expected distance across repeated incremental loads", () => {
  const link = forceLink().id(bizId).distance(d => d.rest);
  const simulation = graphWithLink(link);

  // Load 1.
  const a1 = {bizId: "A", x: 0, y: 0};
  const b1 = {bizId: "B", x: 500, y: 0};
  const links1 = [{source: "A", target: "B", rest: 100}];
  simulation.nodes([a1, b1]);
  link.links(links1);
  settle(simulation, 400);
  assert.strictEqual(links1[0].source, a1);
  assertConverged(links1[0], 100, 1e-6);

  // Load 2: objects replaced, edge rebuilt with a new expected distance.
  const a2 = {bizId: "A", x: -500, y: 200};
  const b2 = {bizId: "B", x: 500, y: -200};
  const links2 = [{source: "A", target: "B", rest: 220}];
  simulation.nodes([a2, b2]);
  link.links(links2);
  assert.strictEqual(links2[0].source, a2);
  assert.strictEqual(links2[0].target, b2);
  settle(simulation, 600);
  assertConverged(links2[0], 220, 1e-6);

  // Load 3: another replacement cycle with yet another rest distance.
  const a3 = {bizId: "A", x: 0, y: -600};
  const b3 = {bizId: "B", x: 0, y: 600};
  const links3 = [{source: "A", target: "B", rest: 60}];
  simulation.nodes([a3, b3]);
  link.links(links3);
  assert.strictEqual(links3[0].source, a3);
  assert.strictEqual(links3[0].target, b3);
  settle(simulation, 600);
  assertConverged(links3[0], 60, 1e-6);
});

it("forceLink resolves numeric identifiers against the replaced collection with the default index id", () => {
  const link = forceLink().distance(80);
  const simulation = graphWithLink(link);

  simulation.nodes([{x: 0, y: 0}, {x: 300, y: 0}]);
  link.links([{source: 0, target: 1}]);

  // Replacement collection keeps index-based business identifiers.
  const nextNodes = [{x: -200, y: 0}, {x: 200, y: 0}];
  const nextLinks = [{source: 0, target: 1}];
  simulation.nodes(nextNodes);
  link.links(nextLinks);

  assert.strictEqual(nextLinks[0].source, nextNodes[0]);
  assert.strictEqual(nextLinks[0].target, nextNodes[1]);
  settle(simulation, 500);
  assertConverged(nextLinks[0], 80, 1e-6);

  assert.throws(
    () => link.links([{source: 0, target: 9}]),
    /node not found: 9/
  );
});
