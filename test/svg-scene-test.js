import assert from "assert";
import {
  createSvgScene,
  SvgScene,
  SceneBatchError,
  createIncrementalSvgLayout,
  seedGeometryForKey,
  forceSimulation
} from "../src/index.js";
import sceneModule from "../src/scene.js";
import * as svgSceneModule from "../src/svg-scene.js";
import * as svgModule from "../src/svg.js";

// --- tiny SVG attribute helpers (the module renders framework-free strings) --

function parseAttributes(tagText) {
  const attrs = {};
  const re = /([a-zA-Z_:][\w:.-]*)="([^"]*)"/g;
  let match;
  while ((match = re.exec(tagText))) attrs[match[1]] = match[2];
  return attrs;
}

function tags(svg, name) {
  const re = new RegExp("<" + name + "\\b([^>]*?)(?:/?)>", "g");
  const result = [];
  let match;
  while ((match = re.exec(svg))) result.push(parseAttributes(match[1]));
  return result;
}

function nodeMap(svg) {
  const map = new Map();
  for (const circle of tags(svg, "circle")) map.set(circle["data-id"], circle);
  return map;
}

function lineList(svg) {
  return tags(svg, "line");
}

function numeric(value) {
  return Number(value);
}

function assertClose(actual, expected, delta, message) {
  assert.ok(
    Math.abs(actual - expected) <= delta,
    `${message || "coordinate mismatch"}: expected ${expected}, got ${actual}`
  );
}

// ---------------------------------------------------------------------------

it("exports the scene factory from every expected entry point", () => {
  assert.strictEqual(typeof createSvgScene, "function");
  assert.strictEqual(typeof SvgScene, "function");
  assert.strictEqual(typeof SceneBatchError, "function");
  assert.strictEqual(typeof sceneModule, "function"); // default export of src/scene.js
  assert.strictEqual(sceneModule, svgSceneModule.default);
  assert.strictEqual(svgModule.createSvgScene, createSvgScene);
  assert.strictEqual(svgSceneModule.createSvgScene, createSvgScene);
  assert.ok(createSvgScene() instanceof SvgScene);
});

it("builds a directly displayable SVG document for the first batch", () => {
  const scene = createSvgScene({width: 800, height: 500, title: "Relations"});
  const result = scene.commit({
    nodes: [{id: "A"}, {id: "B"}],
    links: [{source: "A", target: "B"}]
  });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.counts.nodes, 2);
  assert.strictEqual(result.counts.links, 1);

  const svg = result.svg;
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.includes('viewBox="0 0 800 500"'));
  assert.ok(svg.includes('width="800"') && svg.includes('height="500"'));
  assert.ok(svg.includes("<title>Relations</title>"));
  assert.strictEqual(tags(svg, "circle").length, 2);
  assert.strictEqual(lineList(svg).length, 1);

  const nodes = nodeMap(svg);
  assert.deepStrictEqual([...nodes.keys()], ["A", "B"]);
  const line = lineList(svg)[0];
  assert.strictEqual(line["data-source"], "A");
  assert.strictEqual(line["data-target"], "B");
  assert.ok(Number.isFinite(numeric(nodes.get("A").cx)));
  assert.ok(Number.isFinite(numeric(nodes.get("A").cy)));

  // The scene's live renderer agrees with the commit first frame.
  assert.strictEqual(scene.svg(), svg);
  assert.strictEqual(scene.toString(), svg);
});

it("accepts positional (nodes, links) commits and one-shot layout", () => {
  const result = createIncrementalSvgLayout(
    [{id: "n1"}, {id: "n2"}],
    [{source: "n1", target: "n2"}]
  );
  assert.ok(result.svg.includes("<svg"));
  assert.strictEqual(result.nodes.length, 2);
  assert.strictEqual(result.links.length, 1);
  assert.strictEqual(result.snapshot, result.svg);

  const scene = createSvgScene([{id: "a"}], [{source: "a", target: "a"}]);
  assert.strictEqual(scene.nodes().length, 1);
  assert.strictEqual(lineList(scene.svg()).length, 1);
});

it("gives new ids repeatable id-derived geometry across scenes and order", () => {
  const options = {width: 960, height: 600};
  const first = createSvgScene(options).commit({nodes: [{id: "alpha"}, {id: "beta"}], links: []});
  const reordered = createSvgScene(options).commit({nodes: [{id: "beta"}, {id: "alpha"}], links: []});
  const again = createSvgScene(options).commit({nodes: [{id: "alpha"}, {id: "beta"}], links: []});

  const firstNodes = nodeMap(first.svg);
  const reorderedNodes = nodeMap(reordered.svg);
  const againNodes = nodeMap(again.svg);

  for (const id of ["alpha", "beta"]) {
    assertClose(numeric(firstNodes.get(id).cx), numeric(reorderedNodes.get(id).cx), 1e-9, `seed x ${id}`);
    assertClose(numeric(firstNodes.get(id).cy), numeric(reorderedNodes.get(id).cy), 1e-9, `seed y ${id}`);
    assertClose(numeric(firstNodes.get(id).cx), numeric(againNodes.get(id).cx), 1e-9, `repeat x ${id}`);
    assertClose(numeric(firstNodes.get(id).cy), numeric(againNodes.get(id).cy), 1e-9, `repeat y ${id}`);
    assert.ok(Number.isFinite(numeric(firstNodes.get(id).cx)));
    assert.ok(Number.isFinite(numeric(firstNodes.get(id).cy)));
  }

  // The exported seed helper agrees with the rendered default geometry.
  const key = "string|alpha";
  const seed = seedGeometryForKey(key, {centerX: 480, centerY: 300, spread: 204});
  assertClose(numeric(firstNodes.get("alpha").cx), seed.x, 1e-6);
  assertClose(numeric(firstNodes.get("alpha").cy), seed.y, 1e-6);

  // Distinct identities get distinct initial points (hash distribution).
  assert.notStrictEqual(
    firstNodes.get("alpha").cx + "," + firstNodes.get("alpha").cy,
    firstNodes.get("beta").cx + "," + firstNodes.get("beta").cy
  );
});

it("honors supplied coordinates and fixed positions with priority and fills only missing axes", () => {
  const scene = createSvgScene({width: 1000, height: 800});
  scene.commit({
    nodes: [
      {id: "coord", x: 111, y: 222},          // both axes supplied
      {id: "fixed", x: 100, y: 100, fx: 333, fy: 444}, // fixed wins over x/y
      {id: "half", x: 50},                    // only x supplied -> seed y
      {id: "onlyfx", fx: 77}                  // fx fixed; y seeded
    ],
    links: []
  });
  const nodes = nodeMap(scene.svg());

  assertClose(numeric(nodes.get("coord").cx), 111, 1e-9);
  assertClose(numeric(nodes.get("coord").cy), 222, 1e-9);
  assertClose(numeric(nodes.get("fixed").cx), 333, 1e-9);
  assertClose(numeric(nodes.get("fixed").cy), 444, 1e-9);
  assertClose(numeric(nodes.get("half").cx), 50, 1e-9);
  assert.ok(Number.isFinite(numeric(nodes.get("half").cy)));
  assertClose(numeric(nodes.get("onlyfx").cx), 77, 1e-9);
  assert.ok(Number.isFinite(numeric(nodes.get("onlyfx").cy)));

  // Fixed nodes stay pinned through layout ticks.
  scene.tick(60);
  const after = nodeMap(scene.svg());
  assertClose(numeric(after.get("fixed").cx), 333, 1e-9);
  assertClose(numeric(after.get("fixed").cy), 444, 1e-9);
  assertClose(numeric(after.get("onlyfx").cx), 77, 1e-9);
});

it("preserves displayed positions of surviving ids on the first frame after replacement and reorder", () => {
  const scene = createSvgScene({width: 900, height: 700, linkDistance: 80});
  const batch1 = {
    nodes: [{id: "A"}, {id: "B"}, {id: "C"}],
    links: [{source: "A", target: "B"}, {source: "B", target: "C"}]
  };
  scene.commit(batch1);
  scene.tick(160);

  const displayedBefore = nodeMap(scene.svg());
  const before = {};
  for (const id of ["A", "B", "C"]) {
    before[id] = {x: numeric(displayedBefore.get(id).cx), y: numeric(displayedBefore.get(id).cy)};
    assert.ok(Math.abs(before[id].x) < 10000 && Number.isFinite(before[id].x));
  }

  // Second batch: every data object is replaced with fresh literals carrying
  // misleading coordinates; order is shuffled; a new node D is added and a
  // new edge C-D appears.
  const batch2 = {
    nodes: [
      {id: "C", x: 9999, y: 9999, label: "C-new"},
      {id: "A", x: 8888, y: 8888},
      {id: "B", x: 7777, y: 7777},
      {id: "D"}
    ],
    links: [
      {source: "C", target: "A"},
      {source: "A", target: "B"},
      {source: "C", target: "D"}
    ]
  };
  const result2 = scene.commit(batch2);
  const firstFrame = nodeMap(result2.svg);

  for (const id of ["A", "B", "C"]) {
    assertClose(numeric(firstFrame.get(id).cx), before[id].x, 1e-6, `survivor ${id} x preserved`);
    assertClose(numeric(firstFrame.get(id).cy), before[id].y, 1e-6, `survivor ${id} y preserved`);
    assert.notStrictEqual(numeric(firstFrame.get(id).cx), 9999);
  }

  // Element order follows the committed (shuffled) batch order.
  assert.deepStrictEqual(tags(result2.svg, "circle").map(c => c["data-id"]), ["C", "A", "B", "D"]);

  // New node D uses the id-derived repeatable geometry.
  const freshD = createSvgScene({width: 900, height: 700}).commit({nodes: [{id: "D"}], links: []});
  const freshDNode = nodeMap(freshD.svg).get("D");
  assertClose(numeric(firstFrame.get("D").cx), numeric(freshDNode.cx), 1e-9);
  assertClose(numeric(firstFrame.get("D").cy), numeric(freshDNode.cy), 1e-9);

  // The canonical records are the same persistent objects and carry the new
  // business data while retaining layout state.
  assert.deepStrictEqual(scene.nodes().map(n => n.id), ["C", "A", "B", "D"]);
  assert.strictEqual(scene.nodes()[0].label, "C-new");
});

it("removes deleted nodes and links so no stale elements remain", () => {
  const scene = createSvgScene();
  scene.commit({
    nodes: [{id: "A"}, {id: "B"}, {id: "C"}],
    links: [{source: "A", target: "B"}, {source: "B", target: "C"}]
  });
  assert.strictEqual(tags(scene.svg(), "circle").length, 3);

  scene.commit({
    nodes: [{id: "A"}, {id: "C"}],
    links: [{source: "A", target: "C"}]
  });

  const svg = scene.svg();
  assert.deepStrictEqual(tags(svg, "circle").map(c => c["data-id"]), ["A", "C"]);
  assert.strictEqual(lineList(svg).length, 1);
  assert.ok(!svg.includes('data-id="B"'), "deleted node B must not remain in markup");
  const line = lineList(svg)[0];
  assert.strictEqual(line["data-source"], "A");
  assert.strictEqual(line["data-target"], "C");
  assert.ok(svg.includes('data-node-count="2"'));
  assert.ok(svg.includes('data-link-count="1"'));

  // After further layout ticks the picture still matches the valid batch.
  scene.tick(50);
  const after = scene.svg();
  assert.strictEqual(tags(after, "circle").length, 2);
  assert.strictEqual(lineList(after).length, 1);
  assert.ok(!after.includes('data-id="B"'));
});

it("keeps an independent frozen snapshot that never follows later layout changes", () => {
  const scene = createSvgScene({width: 800, height: 600});
  const first = scene.commit({
    nodes: [{id: "A"}, {id: "B"}],
    links: [{source: "A", target: "B"}]
  });
  const snapshot1 = scene.snapshot();
  assert.strictEqual(typeof snapshot1, "string");
  assert.strictEqual(snapshot1, first.snapshot);
  const aAtCommit = nodeMap(snapshot1).get("A");
  const ax = aAtCommit.cx;
  const ay = aAtCommit.cy;

  // Run the layout and even force-mutate a live record.
  scene.tick(200);
  scene.nodes()[0].x = 12345;
  scene.nodes()[0].y = 67890;

  // The snapshot string is untouched and still shows the commit-frame point.
  assert.strictEqual(scene.snapshot(), snapshot1);
  assert.ok(scene.snapshot().includes(`cx="${ax}"`), "snapshot keeps commit-frame x");
  assert.ok(scene.snapshot().includes(`cy="${ay}"`), "snapshot keeps commit-frame y");
  assert.ok(!scene.svg().includes(`cx="${ax}"`) || scene.svg() !== snapshot1);

  // A new commit produces a new frozen snapshot; the old one stays independent.
  const second = scene.commit({nodes: [{id: "A"}], links: []});
  const snapshot2 = scene.snapshot();
  assert.strictEqual(snapshot2, second.snapshot);
  assert.notStrictEqual(snapshot2, snapshot1);
  assert.ok(snapshot1.includes('data-id="B"'), "old snapshot retains the old batch");
  assert.ok(!snapshot2.includes('data-id="B"'), "new snapshot matches the new batch");
  scene.tick(100);
  assert.strictEqual(scene.snapshot(), snapshot2);
  assert.ok(!snapshot2.includes('data-id="B"'));
});

it("rejects duplicate ids and invalid edges as one batch and preserves the previous picture", () => {
  const scene = createSvgScene();
  const good = scene.commit({
    nodes: [{id: "A"}, {id: "B"}],
    links: [{source: "A", target: "B"}]
  });
  const goodSVG = scene.svg();
  const goodSnapshot = scene.snapshot();
  const goodSeq = scene.seq;

  // Duplicate business identifier.
  assert.throws(() => scene.commit({
    nodes: [{id: "A"}, {id: "A"}, {id: "C"}],
    links: []
  }), (error) => {
    assert.ok(error instanceof SceneBatchError);
    assert.strictEqual(error.code, "INVALID_BATCH");
    assert.ok(error.issues.some(i => i.code === "DUPLICATE_NODE_ID"));
    return true;
  });

  // Invalid edge endpoint.
  assert.throws(() => scene.commit({
    nodes: [{id: "A"}, {id: "B"}, {id: "C"}],
    links: [{source: "A", target: "GHOST"}]
  }), (error) => {
    assert.ok(error instanceof SceneBatchError);
    assert.ok(error.issues.some(i => i.code === "INVALID_LINK_ENDPOINT" && i.end === "target"));
    return true;
  });

  // Missing endpoint entirely.
  assert.throws(() => scene.commit({
    nodes: [{id: "A"}],
    links: [{source: "A", target: undefined}]
  }), SceneBatchError);

  // Atomicity: the good new node C in a batch with a bad link must not appear.
  assert.throws(() => scene.commit({
    nodes: [{id: "A"}, {id: "B"}, {id: "C"}],
    links: [{source: "A", target: "B"}, {source: "C", target: "NOWHERE"}]
  }), SceneBatchError);

  // Previous usable picture, snapshot and commit sequence are preserved.
  assert.strictEqual(scene.svg(), goodSVG);
  assert.strictEqual(scene.snapshot(), goodSnapshot);
  assert.strictEqual(scene.seq, goodSeq);
  assert.strictEqual(scene.lastCommit, good);
  assert.deepStrictEqual(tags(scene.svg(), "circle").map(c => c["data-id"]), ["A", "B"]);
  assert.strictEqual(lineList(scene.svg()).length, 1);
  assert.strictEqual(scene.nodes().length, 2);
});

it("uses a custom business id accessor and object-reference endpoints", () => {
  const scene = createSvgScene({id: d => d.bizId});
  const a = {bizId: "A"};
  const b = {bizId: "B"};
  scene.commit({nodes: [a, b], links: [{source: "A", target: "B"}]});

  const link = scene.links()[0];
  assert.strictEqual(link.source.bizId, "A");
  assert.strictEqual(link.target.bizId, "B");
  assert.ok(Number.isFinite(link.source.x) && Number.isFinite(link.source.y));

  // Object references as endpoints are accepted and resolved by the accessor.
  const scene2 = createSvgScene({id: d => d.bizId});
  const x = {bizId: "X"};
  const y = {bizId: "Y"};
  scene2.commit({nodes: [x, y], links: [{source: x, target: y}]});
  const line = lineList(scene2.svg())[0];
  assert.strictEqual(line["data-source"], "X");
  assert.strictEqual(line["data-target"], "Y");
  assert.ok(Number.isFinite(numeric(line.x1)) && Number.isFinite(numeric(line.x2)));
});

it("keeps rendered elements and exported descriptors aligned with the live valid data after ticks", () => {
  const scene = createSvgScene({width: 1000, height: 800});
  scene.commit({
    nodes: [{id: "n0"}, {id: "n1"}, {id: "n2"}, {id: "n3"}],
    links: [
      {source: "n0", target: "n1"},
      {source: "n1", target: "n2"},
      {source: "n2", target: "n3"},
      {source: "n3", target: "n0"}
    ]
  });
  scene.tick(120);
  const svg = scene.svg();

  const circles = tags(svg, "circle");
  assert.strictEqual(circles.length, 4);
  const records = scene.nodes();
  records.forEach((record, i) => {
    assertClose(numeric(circles[i].cx), record.x, 1e-8, `circle ${i} cx tracks node`);
    assertClose(numeric(circles[i].cy), record.y, 1e-8, `circle ${i} cy tracks node`);
    assert.ok(Number.isFinite(record.x) && Number.isFinite(record.y));
  });

  const lines = lineList(svg);
  assert.strictEqual(lines.length, 4);
  scene.links().forEach((link, i) => {
    assertClose(numeric(lines[i].x1), link.source.x, 1e-8);
    assertClose(numeric(lines[i].y1), link.source.y, 1e-8);
    assertClose(numeric(lines[i].x2), link.target.x, 1e-8);
    assertClose(numeric(lines[i].y2), link.target.y, 1e-8);
  });

  // Snapshot descriptors correspond to the commit-time batch as well.
  const snapObj = scene.lastCommit.snapshotObject;
  assert.strictEqual(snapObj.nodes.length, 4);
  assert.strictEqual(snapObj.links.length, 4);
  assert.strictEqual(snapObj.svg, scene.snapshot());
});

it("supports labels, custom radii/colors and custom seed geometry", () => {
  const scene = createSvgScene({
    nodeRadius: d => (d.id === "big" ? 12 : 4),
    nodeFill: d => (d.group === "g1" ? "#e45756" : "#4c78a8"),
    label: d => d.name || "",
    seedGeometry: (id, index, node, ctx) => ({x: ctx.centerX + index * 10, y: ctx.centerY})
  });
  scene.commit({
    nodes: [
      {id: "small", name: "Small"},
      {id: "big", group: "g1", name: "Big"}
    ],
    links: []
  });
  const svg = scene.svg();
  const nodes = nodeMap(svg);
  assertClose(numeric(nodes.get("small").r), 4, 1e-9);
  assertClose(numeric(nodes.get("big").r), 12, 1e-9);
  assert.strictEqual(nodes.get("big").fill, "#e45756");
  assert.ok(svg.includes(">Small</text>") && svg.includes(">Big</text>"));
  // Custom seed is order/index based but deterministic for the commit order.
  assertClose(numeric(nodes.get("small").cx), 480, 1e-9);
  assertClose(numeric(nodes.get("big").cx), 490, 1e-9);
});

it("exposes the underlying simulation and stays compatible with manual stepping", () => {
  const scene = createSvgScene();
  assert.strictEqual(typeof scene.simulation.tick, "function");
  assert.strictEqual(typeof scene.simulation.nodes, "function");
  scene.commit({nodes: [{id: "a"}, {id: "b"}], links: [{source: "a", target: "b"}]});
  const x0 = scene.nodes()[0].x;
  scene.tick(10);
  assert.ok(Number.isFinite(scene.nodes()[0].x));
  assert.notStrictEqual(scene.nodes()[0].x, x0, "layout ticks move nodes");
  assert.strictEqual(scene.tick(3), scene);
  assert.strictEqual(scene.stop(), scene);
  assert.strictEqual(scene.start(), scene);
  scene.stop();

  // The ordinary simulation initialization contract is untouched.
  const sim = forceSimulation().stop();
  const a = {};
  sim.nodes([a]);
  assertClose(a.x, 7.0710678118654755, 1e-12);
  assertClose(a.y, 0, 1e-12);
});
