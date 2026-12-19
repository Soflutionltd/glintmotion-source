/*
 * Glintmotion shape morph.
 *
 * Turns one SVG shape into another whatever their number of points, curves, pieces or
 * starting points. Both ends are the original drawings, untouched.
 *
 *   glintMorph.create("#icon", { to: "M10 10H90V90H10Z", at: 1.2, duration: 0.8 });
 *   glintMorph.create("#icon", { shapes: ["M…", "M…", "M…"], at: 1, duration: 0.6, hold: 0.4 });
 *
 * `from` defaults to the path's own `d`. `ease` is any GSAP ease.
 *
 * Original code, Soflution. Licence: PolyForm Noncommercial 1.0.0.
 */
(function () {
  if (window.glintMorph) return;

  var SVG = "http://www.w3.org/2000/svg";
  var SAMPLES = 240;

  function fail(message) {
    throw new Error("[glint-morph] " + message);
  }
  function lerp(a, b, t) {
    return a + (b - a) * t;
  }
  function round(value) {
    return Math.round(value * 1000) / 1000;
  }

  /** The separate pieces of a path, each with absolute coordinates. */
  function pieces(d) {
    var path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    var total = path.getTotalLength();
    if (!(total > 0)) fail("a shape has no length: " + JSON.stringify(String(d).slice(0, 60)));
    // Cutting at each move keeps a relative move right: every prefix starts from the beginning.
    var cuts = [];
    var move = /[Mm]/g;
    while (move.exec(d)) cuts.push(move.lastIndex - 1);
    cuts.push(d.length);
    var from = 0;
    var out = [];
    for (var i = 1; i < cuts.length; i += 1) {
      path.setAttribute("d", d.slice(0, cuts[i]));
      var to = path.getTotalLength();
      if (to - from > 1e-3)
        out.push(sample(path, from, to, /[Zz]\s*$/.test(d.slice(cuts[i - 1], cuts[i]))));
      from = to;
    }
    return out;
  }

  function sample(path, from, to, closed) {
    var points = [];
    var last = closed ? SAMPLES : SAMPLES - 1;
    for (var i = 0; i < SAMPLES; i += 1) {
      // Just inside the piece, so that its first point is not the end of the one before.
      var point = path.getPointAtLength(
        Math.min(to, Math.max(from + 1e-3, lerp(from, to, i / last))),
      );
      points.push({ x: point.x, y: point.y });
    }
    var x = 0;
    var y = 0;
    var area = 0;
    points.forEach(function (point, index) {
      var next = points[(index + 1) % SAMPLES];
      x += point.x / SAMPLES;
      y += point.y / SAMPLES;
      area += point.x * next.y - next.x * point.y;
    });
    return { points: points, closed: closed, center: { x: x, y: y }, area: area / 2 };
  }

  /** `target`'s points in the order and from the start that move `source` the least. */
  function align(source, target) {
    if (!source.closed || !target.closed) return target.points;
    var points = target.points;
    if (source.area * target.area < 0) points = points.slice().reverse();
    var best = 0;
    var least = Infinity;
    for (var shift = 0; shift < SAMPLES; shift += 1) {
      var cost = 0;
      for (var i = 0; i < SAMPLES && cost < least; i += 4) {
        var to = points[(i + shift) % SAMPLES];
        var from = source.points[i];
        // Compared around their own centres, so that a distant shape does not spin.
        cost +=
          Math.pow(to.x - target.center.x - from.x + source.center.x, 2) +
          Math.pow(to.y - target.center.y - from.y + source.center.y, 2);
      }
      if (cost < least) {
        least = cost;
        best = shift;
      }
    }
    return points.slice(best).concat(points.slice(0, best));
  }

  function nearest(list, center) {
    return list.reduce(function (best, item) {
      var d = function (other) {
        return Math.hypot(other.center.x - center.x, other.center.y - center.y);
      };
      return best === null || d(item) < d(best) ? item : best;
    }, null);
  }
  /** A piece shrunk to a point, for one that has no counterpart. */
  function seed(piece, at) {
    return Object.assign({}, piece, {
      points: piece.points.map(function () {
        return at;
      }),
    });
  }

  function pairs(fromD, toD) {
    var from = pieces(fromD);
    var to = pieces(toD);
    var out = [];
    for (var i = 0; i < Math.max(from.length, to.length); i += 1) {
      var a = from[i];
      var b = to[i];
      if (a && b) out.push({ from: a.points, to: align(a, b), closed: a.closed || b.closed });
      else if (a)
        out.push({
          from: a.points,
          to: seed(a, nearest(to, a.center).center).points,
          closed: a.closed,
        });
      else
        out.push({
          from: seed(b, nearest(from, b.center).center).points,
          to: b.points,
          closed: b.closed,
        });
    }
    return out;
  }

  function create(target, options) {
    var path = typeof target === "string" ? document.querySelector(target) : target;
    if (!path || path.tagName !== "path")
      fail("create needs a <path>, got " + JSON.stringify(target));
    if (!window.gsap) fail("load GSAP before shape-morph.js");
    var shapes = options.shapes || [options.from || path.getAttribute("d"), options.to];
    if (
      shapes.length < 2 ||
      shapes.some(function (d) {
        return typeof d !== "string" || !d.trim();
      })
    )
      fail("needs two shapes or more, as SVG path data");
    if (!(options.at >= 0) || !(options.duration > 0))
      fail("needs `at` (0 or more) and `duration` (above 0), in seconds");
    var ease = window.gsap.parseEase(options.ease || "power2.inOut");
    if (typeof ease !== "function") fail("unknown ease " + JSON.stringify(options.ease));
    var step = options.duration + (options.hold || 0);
    var changes = [];
    for (var i = 1; i < shapes.length; i += 1) changes.push(pairs(shapes[i - 1], shapes[i]));

    function shapeAt(time) {
      var since = time - options.at;
      if (since <= 0) return shapes[0];
      var index = Math.floor(since / step);
      if (index >= changes.length) return shapes[shapes.length - 1];
      var progress = (since - index * step) / options.duration;
      if (progress <= 0) return shapes[index];
      if (progress >= 1) return shapes[index + 1];
      var t = ease(progress);
      return changes[index]
        .map(function (pair) {
          return (
            "M" +
            pair.from
              .map(function (from, at) {
                return (
                  round(lerp(from.x, pair.to[at].x, t)) +
                  " " +
                  round(lerp(from.y, pair.to[at].y, t))
                );
              })
              .join("L") +
            (pair.closed ? "Z" : "")
          );
        })
        .join("");
    }
    function draw(time) {
      path.setAttribute("d", shapeAt(time));
    }
    function localTime(time) {
      var start = 0;
      for (
        var at = path.closest("[data-composition-id]");
        at;
        at = at.parentElement && at.parentElement.closest("[data-composition-id]")
      )
        start += Number(at.getAttribute("data-start")) || 0;
      return time - start;
    }
    window.addEventListener("hf-seek", function (event) {
      draw(localTime(event.detail.time));
    });
    draw(0);
    return { draw: draw, shapeAt: shapeAt };
  }

  window.glintMorph = { create: create };
})();
