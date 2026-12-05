// Minimal 2D affine transform utilities used by the ring scene to report the
// geometric image of nested SVG groups. A matrix is stored as six numbers
// ⟨a,b,c,d,e,f⟩ mapping ⟨x,y⟩ to ⟨a·x + c·y + e, b·x + d·y + f⟩, matching the
// SVG matrix(a,b,c,d,e,f) convention.

export function identity() {
  return {a: 1, b: 0, c: 0, d: 1, e: 0, f: 0};
}

export function multiply(m, n) {
  return {
    a: m.a * n.a + m.c * n.b,
    b: m.b * n.a + m.d * n.b,
    c: m.a * n.c + m.c * n.d,
    d: m.b * n.c + m.d * n.d,
    e: m.a * n.e + m.c * n.f + m.e,
    f: m.b * n.e + m.d * n.f + m.f
  };
}

export function apply(m, x, y) {
  return {x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f};
}

export function determinant(m) {
  return m.a * m.d - m.b * m.c;
}

export function invert(m) {
  var det = determinant(m);
  if (!isFinite(det) || Math.abs(det) < 1e-12) return null;
  var inv = 1 / det;
  return {
    a: m.d * inv,
    b: -m.b * inv,
    c: -m.c * inv,
    d: m.a * inv,
    e: (m.c * m.f - m.d * m.e) * inv,
    f: (m.b * m.e - m.a * m.f) * inv
  };
}

// Composes a chain of matrices, outermost first, into a single matrix.
export function compose(chain) {
  var m = identity();
  for (var i = 0; i < chain.length; ++i) m = multiply(m, chain[i]);
  return m;
}

function numbers(text) {
  var match = text.match(/([+-]?(?:\d*\.\d+|\d+\.?)(?:e[+-]?\d+)?)/ig);
  if (!match) return [];
  return match.map(function(d) { return +d; });
}

function translate(values) {
  var tx = values[0] == null ? 0 : values[0],
      ty = values[1] == null ? 0 : values[1];
  return {a: 1, b: 0, c: 0, d: 1, e: tx, f: ty};
}

function scale(values) {
  var sx = values[0] == null ? 1 : values[0],
      sy = values[1] == null ? sx : values[1];
  return {a: sx, b: 0, c: 0, d: sy, e: 0, f: 0};
}

function rotate(values) {
  var angle = (values[0] == null ? 0 : values[0]) * Math.PI / 180,
      cx = values[1] == null ? 0 : values[1],
      cy = values[2] == null ? 0 : values[2],
      cos = Math.cos(angle),
      sin = Math.sin(angle);
  // T(cx,cy) · R(angle) · T(-cx,-cy)
  return {
    a: cos, b: sin, c: -sin, d: cos,
    e: cx - cos * cx + sin * cy,
    f: cy - sin * cx - cos * cy
  };
}

function skewX(values) {
  return {a: 1, b: 0, c: Math.tan((values[0] || 0) * Math.PI / 180), d: 1, e: 0, f: 0};
}

function skewY(values) {
  return {a: 1, b: Math.tan((values[0] || 0) * Math.PI / 180), c: 0, d: 1, e: 0, f: 0};
}

function matrix(values) {
  var n = values.length;
  if (n !== 6) throw new TypeError("matrix requires six values");
  return {a: values[0], b: values[1], c: values[2], d: values[3], e: values[4], f: values[5]};
}

// Parses one SVG transform attribute, which may contain a whitespace-separated
// sequence of functions. Returns the composed matrix.
export function parse(text) {
  if (text == null) return identity();
  var source = "" + text,
      index = 0,
      result = identity(),
      matched = false;

  var pattern = /([a-zA-Z]+)\s*\(([^)]*)\)/g, m;
  while ((m = pattern.exec(source))) {
    matched = true;
    index = pattern.lastIndex;
    var name = m[1].toLowerCase(),
        values = numbers(m[2]),
        next;

    switch (name) {
      case "translate": next = translate(values); break;
      case "scale": next = scale(values); break;
      case "rotate": next = rotate(values); break;
      case "skewx": next = skewX(values); break;
      case "skewy": next = skewY(values); break;
      case "matrix": next = matrix(values); break;
      default: throw new TypeError("unsupported transform: " + m[1]);
    }

    result = multiply(result, next);
  }

  if (!matched) {
    var trimmed = source.trim();
    if (trimmed === "" || trimmed === "none") return identity();
    throw new TypeError("invalid transform: " + source);
  }
  if (source.slice(index).trim() !== "") throw new TypeError("invalid transform: " + source);

  return result;
}

// Coerces a transform description (matrix object, six-element array, SVG
// transform string, or an array of any of these) into a matrix chain.
export function chain(value) {
  if (value == null) return [];
  if (typeof value === "string") return [parse(value)];
  if (typeof value === "object" && !Array.isArray(value) && value.a != null) {
    return [coerceMatrix(value)];
  }
  if (Array.isArray(value)) {
    if (value.length === 6 && value.every(function(v) { return typeof v === "number"; })) {
      return [coerceMatrix(value)];
    }
    var out = [];
    for (var i = 0; i < value.length; ++i) out.push.apply(out, chain(value[i]));
    return out;
  }
  throw new TypeError("invalid transform");
}

function coerceMatrix(value) {
  var a, b, c, d, e, f;
  if (Array.isArray(value)) {
    a = value[0]; b = value[1]; c = value[2]; d = value[3]; e = value[4]; f = value[5];
  } else {
    a = value.a; b = value.b; c = value.c; d = value.d; e = value.e == null ? 0 : value.e; f = value.f == null ? 0 : value.f;
  }
  a = +a; b = +b; c = +c; d = +d; e = +e; f = +f;
  if (![a, b, c, d, e, f].every(isFinite)) throw new TypeError("transform values must be finite");
  return {a: a, b: b, c: c, d: d, e: e, f: f};
}

export function toSVG(m) {
  return "matrix(" + m.a + "," + m.b + "," + m.c + "," + m.d + "," + m.e + "," + m.f + ")";
}
