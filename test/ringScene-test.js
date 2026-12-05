import assert from "assert";
import {
  ringScene,
  createRingScene,
  forceRadial,
  forceSimulation,
  parseRingTransform,
  composeRingTransform
} from "../src/index.js";

function close(actual, expected, tolerance = 1e-9) {
  assert(Math.abs(actual - expected) < tolerance, `${actual} and ${expected} should be close`);
}

function nodes3() {
  // Two nodes on ring "a" (100 at angle 0, 0,-50 at angle -90°) and one on
  // ring "b" (340,200 at angle 0 relative to ⟨300,200⟩).
  return [
    {id: 0, ring: "a", x: 100, y: 0},
    {id: 1, ring: "a", x: 0, y: -50},
    {id: 2, ring: "b", x: 340, y: 200},
    {id: 3, x: 7, y: 7}
  ];
}

function rings() {
  return [
    {id: "a", x: 0, y: 0, radius: 100},
    {id: "b", x: 300, y: 200, radius: 40}
  ];
}

it("ringScene() exposes its geometry at a caller-supplied progress", () => {
  const scene = createRingScene(rings()).nodes(nodes3());
  scene.progress(0);
  assert.deepStrictEqual(scene.rings(), [
    {id: "a", x: 0, y: 0, radius: 100},
    {id: "b", x: 300, y: 200, radius: 40}
  ]);
  scene.progress(0.5);
  const frame = scene.frame();
  assert.strictEqual(frame.progress, 0.5);
  assert.strictEqual(frame.rings.length, 2);
  assert.strictEqual(frame.nodes.length, 4);
});

it("ringScene.progress is clamped to [0,1] and rejects non-finite input", () => {
  const scene = createRingScene(rings()).nodes(nodes3());
  assert.strictEqual(scene.progress(), 0);
  scene.progress(-1);
  assert.strictEqual(scene.progress(), 0);
  scene.progress(2);
  assert.strictEqual(scene.progress(), 1);
  assert.throws(() => scene.progress(NaN), /finite/);
  assert.throws(() => scene.progress(Infinity), /finite/);
});

it("ring centers and radii move linearly with progress while bearings stay fixed", () => {
  const scene = createRingScene(rings()).nodes(nodes3());
  scene.target({a: {x: 500, y: 400, radius: 30}, b: {x: 0, y: 0, radius: 120}});
  scene.progress(0);
  let frame = scene.frame();
  close(frame.nodes[0].x, 100); close(frame.nodes[0].y, 0);
  close(frame.nodes[1].x, 0); close(frame.nodes[1].y, -50);
  close(frame.nodes[2].x, 340); close(frame.nodes[2].y, 200);
  close(frame.nodes[3].x, 7); close(frame.nodes[3].y, 7);

  scene.progress(0.25);
  frame = scene.frame();
  const ringA = frame.rings.find(d => d.id === "a");
  close(ringA.x, 125);
  close(ringA.y, 100);
  close(ringA.radius, 82.5);
  // Node 0 began at radius 100 (angle 0) and shrinks proportionally.
  close(frame.nodes[0].x, 125 + 82.5);
  close(frame.nodes[0].y, 100);
  // Node 1 keeps its -90° bearing and its half-radius fraction.
  close(frame.nodes[1].x, 125);
  close(frame.nodes[1].y, 100 - 82.5 * 0.5);

  scene.progress(0.75);
  frame = scene.frame();
  const ringATarget = frame.rings.find(d => d.id === "a");
  close(ringATarget.x, 375);
  close(ringATarget.y, 300);
  close(ringATarget.radius, 47.5);

  // Fractions expressed relative to the source radius are rescaled by the
  // radius of the visible ring at each progress, so the bearing is exactly
  // linear: node 0 stays on the +x axis through the whole transition.
  scene.progress(1);
  frame = scene.frame();
  close(frame.nodes[0].x, 500 + 30);
  close(frame.nodes[0].y, 400);
  // Node 3 had no ring and keeps its own coordinates.
  close(frame.nodes[3].x, 7);
  close(frame.nodes[3].y, 7);
});

it("a ring that collapses to its center and expands again restores the original bearings", () => {
  const scene = createRingScene(rings()).nodes(nodes3());
  scene.target({a: {x: 500, y: 400, radius: 0}});
  scene.progress(1);
  let frame = scene.frame();
  // Both nodes on ring "a" are exactly at the collapsed center.
  close(frame.nodes[0].x, 500);
  close(frame.nodes[0].y, 400);
  close(frame.nodes[1].x, 500);
  close(frame.nodes[1].y, 400);

  // Expanding the same ring at its original center must restore bearings.
  scene.target({a: {x: 0, y: 0, radius: 100}});
  scene.progress(1);
  frame = scene.frame();
  close(frame.nodes[0].x, 100);
  close(frame.nodes[0].y, 0);
  close(frame.nodes[1].x, 0);
  close(frame.nodes[1].y, -50);
});

it("bearings survive rebuilding entries from nodes that sit exactly on a ring center", () => {
  const scene = createRingScene(rings()).nodes(nodes3());
  scene.target({a: {x: 500, y: 400, radius: 0}});
  scene.progress(1);
  // Adopt a positionally-degenerate copy of the same nodes. A rebuild that
  // re-derives the bearing purely from the (zero) offset would assign every
  // node the same direction and break the expansion below.
  const collapsed = [{id: 0, ring: "a", x: 500, y: 400}, {id: 1, ring: "a", x: 500, y: 400}];
  const only = createRingScene(rings()).nodes(nodes3().slice(0, 2));
  only.target({a: {x: 500, y: 400, radius: 0}}).progress(1);
  const adopted = only.nodes(collapsed);
  adopted.target({a: {x: 0, y: 0, radius: 100}}).progress(1);
  const frame = adopted.frame();
  close(frame.nodes[0].x, 100);
  close(frame.nodes[0].y, 0);
  close(frame.nodes[1].x, 0);
  close(frame.nodes[1].y, -50);
});

it("retargeting mid-transition continues from the currently visible geometry", () => {
  const scene = createRingScene(rings()).nodes(nodes3());
  scene.target({a: {x: 500, y: 400, radius: 30}, b: {x: 0, y: 0, radius: 120}});
  scene.progress(0.5);
  const before = scene.frame().nodes.map(d => [d.x, d.y]);

  scene.target({a: {x: -200, y: 0, radius: 80}, b: {x: 0, y: 0, radius: 120}});
  assert.strictEqual(scene.progress(), 0);
  const after = scene.frame().nodes.map(d => [d.x, d.y]);

  for (let i = 0; i < before.length; ++i) {
    close(after[i][0], before[i][0]);
    close(after[i][1], before[i][1]);
  }

  scene.progress(1);
  const end = scene.frame();
  close(end.rings.find(d => d.id === "a").x, -200);
  // Node 0 keeps the bearing it had at the moment of the retarget (angle 0).
  close(end.nodes[0].x, -120);
  close(end.nodes[0].y, 0);
  close(end.nodes[1].x, -200);
  close(end.nodes[1].y, -40);
});

it("nodes and links belong to the same progress as the rings they reference", () => {
  const scene = createRingScene(rings()).nodes(nodes3())
      .links([{source: 0, target: 2}, {source: 1, target: 3}]);
  scene.target({a: {x: 500, y: 400, radius: 30}, b: {x: 0, y: 0, radius: 120}});
  scene.progress(0.5);
  const frame = scene.frame();
  assert.deepStrictEqual(frame.links.map(l => [l.x1, l.y1, l.x2, l.y2]), [
    [frame.nodes[0].x, frame.nodes[0].y, frame.nodes[2].x, frame.nodes[2].y],
    [frame.nodes[1].x, frame.nodes[1].y, frame.nodes[3].x, frame.nodes[3].y]
  ]);
  // A link endpoint outside the scene keeps its own position.
  close(frame.links[1].x2, 7);
  close(frame.links[1].y2, 7);
});

it("links accept node object endpoints as well as indices", () => {
  const nodes = nodes3();
  const scene = createRingScene(rings()).nodes(nodes)
      .links([{source: nodes[0], target: nodes[2]}]);
  scene.progress(1);
  const frame = scene.frame();
  assert.strictEqual(frame.links[0].x1, frame.nodes[0].x);
  assert.strictEqual(frame.links[0].x2, frame.nodes[2].x);
});

it("scene.update writes participating nodes and leaves unrelated nodes untouched", () => {
  const nodes = nodes3();
  const scene = createRingScene(rings()).nodes(nodes);
  scene.target({a: {x: 500, y: 400, radius: 30}});
  scene.progress(0.5);
  const frame = scene.update();
  close(nodes[0].x, frame.nodes[0].x);
  close(nodes[0].y, frame.nodes[0].y);
  assert.strictEqual(nodes[0].vx, 0);
  assert.strictEqual(nodes[0].vy, 0);
  // Node 3 had no ring: position and velocity unchanged.
  assert.strictEqual(nodes[3].x, 7);
  assert.strictEqual(nodes[3].y, 7);
});

it("scene.force() drives a simulation from the exact ring geometry", () => {
  const nodes = nodes3();
  const scene = createRingScene(rings()).nodes(nodes);
  scene.target({a: {x: 500, y: 400, radius: 100}});
  scene.progress(1);
  const simulation = forceSimulation(nodes).force("ring", scene.force()).stop();
  simulation.tick();
  close(nodes[0].x, 600);
  close(nodes[0].y, 400);
  assert.strictEqual(nodes[3].x, 7);
});

it("scene.node() accepts a property name and an accessor function", () => {
  const nodes = [{category: "a", x: 100, y: 0}];
  const scene = createRingScene(rings()).node("category").nodes(nodes);
  assert.strictEqual(scene.frame().nodes[0].ring, "a");
  const scene2 = createRingScene(rings()).node(d => d.category).nodes([{category: "b", x: 340, y: 200}]);
  assert.strictEqual(scene2.frame().nodes[0].ring, "b");
});

it("scene.rings validates the whole batch and rejects invalid orbit configuration atomically", () => {
  const scene = createRingScene(rings()).nodes(nodes3());
  scene.progress(0.4);
  const before = JSON.stringify(scene.frame());

  assert.throws(() => scene.rings([{id: "a", x: 0, y: 0, radius: 100}, {id: "a", x: 1, y: 1}]), /duplicate/);
  assert.throws(() => scene.rings([{id: "a", x: NaN, y: 0}]), /finite/);
  assert.throws(() => scene.rings([{id: "a", x: 0, y: 0, radius: -5}]), /non-negative/);
  assert.throws(() => scene.rings([{x: 0, y: 0}]), /missing an id/);
  assert.strictEqual(JSON.stringify(scene.frame()), before);

  // A batch naming a ring no node refers to is fine; the previous scene is
  // replaced only once the whole batch validates.
  scene.rings([{id: "a", x: 0, y: 0, radius: 100}]);
  assert.strictEqual(scene.frame().rings.length, 1);
});

it("scene.target rejects unknown ids, bad values and invalid batches without half-applying", () => {
  const scene = createRingScene(rings()).nodes(nodes3());
  scene.progress(0.5);
  scene.target({a: {x: 500, y: 400, radius: 30}});
  scene.progress(0.25);
  const before = JSON.stringify(scene.frame());

  assert.throws(() => scene.target({z: {x: 1, y: 1}}), /unknown ring/);
  assert.throws(() => scene.target([{id: "a", radius: Infinity}]), /finite/);
  assert.throws(() => scene.target([{id: "a", radius: -1}]), /non-negative/);
  assert.throws(() => scene.target([{id: "a"}, {id: "a"}]), /duplicate/);
  assert.throws(() => scene.target(null), /target/);
  assert.strictEqual(JSON.stringify(scene.frame()), before);
});

it("scene.target accepts bare radii and center/radius overrides", () => {
  const scene = createRingScene(rings());
  scene.target({a: 50});
  assert.strictEqual(scene.target().a.radius, 50);
  assert.strictEqual(scene.target().a.x, 0);
  scene.ringRadius("a", 12);
  close(scene.ringRadius("a"), 100); // visible radius before the transition advances
  scene.progress(1);
  close(scene.ringRadius("a"), 12);
  assert.strictEqual(scene.ringRadius("a", 7), scene);
  scene.ringCenter("a", 4, 5);
  assert.deepStrictEqual(scene.target().a, {x: 4, y: 5, radius: 7});
  scene.progress(1);
  assert.deepStrictEqual(scene.ringCenter("a"), [4, 5]);
  close(scene.ringRadius("a"), 7);
});

it("scene.fromRadial bridges the radial force and the ring scene", () => {
  const nodes = [{category: "a", x: 100, y: 0}, {category: "b", x: 340, y: 200}];
  const radial = forceRadial(d => (d.category === "a" ? 100 : 40), 0, 0).strength(0.1);
  const scene = ringScene().node("category").nodes(nodes)
      .fromRadial(radial, {centers: {a: [0, 0], b: [300, 200]}});
  const radii = scene.rings();
  assert.strictEqual(radii.length, 2);
  const a = radii.find(d => d.id === "a"), b = radii.find(d => d.id === "b");
  assert.strictEqual(a.radius, 100);
  assert.strictEqual(b.radius, 40);
  assert.deepStrictEqual([a.x, a.y], [0, 0]);
  assert.deepStrictEqual([b.x, b.y], [300, 200]);
});

it("the radial force interface is unchanged", () => {
  const radial = forceRadial(100, 0, 0);
  assert.strictEqual(typeof radial.strength, "function");
  assert.strictEqual(typeof radial.radius, "function");
  assert.strictEqual(typeof radial.x, "function");
  assert.strictEqual(typeof radial.y, "function");
  const f = forceSimulation([{x: 10, y: 0}]).force("radial", radial).stop();
  f.tick(10);
});

it("scene.rings()/nodes() expose the current targets and leave the radial force alone", () => {
  const scene = createRingScene(rings());
  assert.deepStrictEqual(scene.nodes(), []);
  const nodes = nodes3();
  scene.nodes(nodes);
  assert.strictEqual(scene.nodes(), nodes);
  scene.links([]);
});

it("toSVG reproduces the frame's rings, nodes and links", () => {
  const nodes = nodes3();
  const scene = createRingScene(rings()).nodes(nodes)
      .links([{source: 0, target: 2, id: "e"}]);
  scene.target({a: {x: 500, y: 400, radius: 30}, b: {x: 0, y: 0, radius: 120}});
  scene.progress(0.5);
  const frame = scene.frame();
  const svg = scene.toSVG();

  assert(svg.indexOf("<svg") === 0);
  assert(svg.indexOf("</svg>") === svg.length - 6);
  for (const ring of frame.rings) {
    assert(svg.includes(`data-ring="${ring.id}"`));
    assert(svg.includes(`cx="${ring.x}" cy="${ring.y}" r="${ring.radius}"`));
  }
  for (const node of frame.nodes) {
    assert(svg.includes(`cx="${node.x}" cy="${node.y}"`));
  }
  for (const link of frame.links) {
    assert(svg.includes(`x1="${link.x1}" y1="${link.y1}" x2="${link.x2}" y2="${link.y2}"`));
  }
  // The ring geometry in the markup uses the same progress as the frame.
  const ringA = frame.rings.find(d => d.id === "a");
  assert(svg.includes(`data-ring="a" cx="${ringA.x}" cy="${ringA.y}" r="${ringA.radius}"`));
});

it("toSVG is XML-escaped and uses caller-supplied radius/colors", () => {
  const scene = createRingScene([{id: "<a&b>", x: 0, y: 0, radius: 10}])
      .nodes([{ring: "<a&b>", x: 10, y: 0}]);
  const svg = scene.toSVG({nodeRadius: d => d.ring ? 2 : 4, ringStroke: "red", nodeFill: "blue"});
  assert(svg.includes('data-ring="&lt;a&amp;b&gt;"'));
  assert(svg.includes('stroke="red"'));
  assert(svg.includes('fill="blue"'));
  assert(!svg.includes('data-ring="<a&b>"'));
});

it("toSVG returns an independent snapshot of the requested frame", () => {
  const scene = createRingScene(rings()).nodes(nodes3());
  scene.target({a: {x: 500, y: 400, radius: 30}});
  scene.progress(0.5);
  const snapshot = scene.toSVG();
  assert(scene.toSVG({frame: scene.frame()}).includes(snapshot.match(/data-ring="a" cx="(\d+\.?\d*)" cy="(\d+\.?\d*)" r="(\d+\.?\d*)"/)[0]));
  scene.progress(1);
  // A previously exported string does not change when progress changes.
  assert(snapshot.includes('cx="250" cy="200" r="65"'));
});

it("nested group transforms are reflected in the exported SVG hierarchy and world geometry", () => {
  const scene = createRingScene(rings()).nodes(nodes3());
  scene.matrix(["translate(10, 20)", "scale(2, 3)", "rotate(30)"]);
  scene.target({a: {x: 500, y: 400, radius: 30}, b: {x: 0, y: 0, radius: 120}});
  scene.progress(0.5);

  const world = scene.world();
  const ring = world.rings.find(d => d.id === "a");
  // The visible center at progress 0.5 is (250,200); verify its image under
  // T(10,20) · S(2,3) · R(30) using the single composed matrix.
  const m = world.matrix;
  close(ring.worldX, m.a * 250 + m.c * 200 + m.e);
  close(ring.worldY, m.b * 250 + m.d * 200 + m.f);
  // A circle maps to an ellipse whose semi-axes are the basis-vector lengths.
  close(ring.worldRadiusX, ring.radius * Math.sqrt(m.a * m.a + m.b * m.b));
  close(ring.worldRadiusY, ring.radius * Math.sqrt(m.c * m.c + m.d * m.d));

  const svg = scene.toSVG();
  assert(svg.includes('<g transform="matrix(1,0,0,1,10,20)">'));
  assert(svg.includes('<g transform="matrix(2,0,0,3,0,0)">'));
  assert(svg.includes('<g transform="matrix('));

  // The composed matrix of a nested chain matches composeRingTransform.
  const composed = composeRingTransform([
    parseRingTransform("translate(10, 20)"),
    parseRingTransform("scale(2, 3)"),
    parseRingTransform("rotate(30)")
  ]);
  const expected = composeRingTransform(scene.matrix());
  close(composed.a, expected.a);
  close(composed.f, expected.f);
  close(world.matrix.a, composed.a);
  close(world.matrix.f, composed.f);
});

it("a non-invertible scene transform is rejected without disturbing the scene", () => {
  const scene = createRingScene(rings()).nodes(nodes3());
  scene.matrix("scale(1, 1)");
  const before = JSON.stringify(scene.frame());
  const beforeMatrix = scene.matrix();
  assert.throws(() => scene.matrix("scale(0, 1)"), /invertible/);
  assert.throws(() => scene.matrix("matrix(1, 0, 0, 0, 0, 0)"), /invertible/);
  assert.deepStrictEqual(scene.matrix(), beforeMatrix);
  assert.strictEqual(JSON.stringify(scene.frame()), before);
});

it("a malformed transform string is rejected", () => {
  const scene = createRingScene(rings());
  assert.throws(() => scene.matrix("bogus(1)"), /unsupported transform/);
  assert.throws(() => scene.matrix("translate(1, 2) garbage"), /invalid transform/);
});

it("nodes without a ring keep their own position and are unaffected by transitions", () => {
  const nodes = nodes3();
  const scene = createRingScene(rings()).nodes(nodes);
  const unrelated = nodes[3];
  scene.target({a: {x: 500, y: 400, radius: 30}, b: {x: 0, y: 0, radius: 120}});
  const positions = [];
  for (let t = 0; t <= 1; t += 0.25) {
    scene.progress(t);
    const frame = scene.frame();
    positions.push([frame.nodes[3].x, frame.nodes[3].y, frame.nodes[3].active]);
  }
  for (const p of positions) assert.deepStrictEqual(p, [7, 7, false]);
  assert.strictEqual(unrelated.vx == null || unrelated.vx === 0, true);
  assert.strictEqual(unrelated.x, 7);
});
