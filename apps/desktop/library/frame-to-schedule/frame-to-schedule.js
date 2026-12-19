/*
 * Glintmotion frame to schedule.
 *
 * One line draws a frame, then the same line, cut in as many equal lengths as there are
 * payments, unfolds portion by portion onto a schedule. No portion fades, appears or is
 * duplicated: what is on the schedule is what was around the artwork.
 *
 *   var schedule = glintSchedule.create("#line", {
 *     frame: { points: [{x: 900, y: 240}, {x: 1300, y: 260}, {x: 1300, y: 700}, {x: 900, y: 720}] },
 *     count: 12,
 *     line: { from: {x: 300, y: 860}, to: {x: 1620, y: 860} },
 *     draw: { at: 0.6, duration: 1.2 },
 *     pass: { at: 5.2, duration: 1.6 },
 *   });
 *
 * `frame` takes `points` (a closed polygon) or `d` (any closed SVG path, an arch for
 * instance). The line starts at the first point and follows them in order; `reverse: true`
 * goes round the other way from the same point. `count` is the number of payments, given,
 * never worked out from amounts. Coordinates are those of the <svg> or <g> it draws into.
 *
 * Original code, Soflution. Licence: PolyForm Noncommercial 1.0.0.
 */
(function () {
  if (window.glintSchedule) return;

  var SVG = "http://www.w3.org/2000/svg";
  var CURVE_STEP = 3;
  var MAX_COUNT = 480;

  function fail(message) {
    throw new Error("[glint-schedule] " + message);
  }
  function lerp(a, b, t) {
    return a + (b - a) * t;
  }
  function smooth(t) {
    var u = Math.min(1, Math.max(0, t));
    return u * u * u * (u * (u * 6 - 15) + 10);
  }
  function round(value) {
    return Math.round(value * 1000) / 1000;
  }

  // ── Geometry ──────────────────────────────────────────────────────────────

  function polygonVertices(points) {
    points.forEach(function (point, index) {
      if (!point || !isFinite(point.x) || !isFinite(point.y))
        fail("frame point " + index + " needs numbers x and y");
    });
    var out = points.map(function (point) {
      return { x: point.x, y: point.y };
    });
    var first = out[0];
    var last = out[out.length - 1];
    if (out.length > 1 && first.x === last.x && first.y === last.y) out.pop();
    return out;
  }

  /** The vertices of an SVG path: evenly spaced on its curves, exact on its corners. */
  function pathVertices(d) {
    var path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    var total = path.getTotalLength();
    if (!(total > 0)) fail("the frame has no length: " + JSON.stringify(String(d).slice(0, 60)));
    var heading = function (at) {
      var a = path.getPointAtLength(Math.max(0, at - 0.05));
      var b = path.getPointAtLength(Math.min(total, at + 0.05));
      return Math.atan2(b.y - a.y, b.x - a.x);
    };
    var turn = function (a, b) {
      return Math.abs(Math.atan2(Math.sin(b - a), Math.cos(b - a)));
    };
    var steps = Math.max(8, Math.ceil(total / CURVE_STEP));
    var out = [];
    for (var i = 0; i < steps; i += 1) {
      var from = (total * i) / steps;
      var to = (total * (i + 1)) / steps;
      var point = path.getPointAtLength(from);
      out.push({ x: point.x, y: point.y });
      if (turn(heading(from + 0.1), heading(to - 0.1)) < 0.35) continue;
      // A corner hides in this step: close in on it, so that no portion cuts it.
      var low = from;
      var high = to;
      while (high - low > 0.01) {
        var middle = (low + high) / 2;
        if (turn(heading(from + 0.1), heading(middle)) > turn(heading(middle), heading(to - 0.1)))
          high = middle;
        else low = middle;
      }
      var corner = path.getPointAtLength((low + high) / 2);
      out.push({ x: corner.x, y: corner.y });
    }
    var end = path.getPointAtLength(total);
    if (Math.hypot(end.x - out[0].x, end.y - out[0].y) > 0.5)
      fail("the frame must be a closed path");
    return out;
  }

  var measured = new Map();

  /** The contour with its travelled lengths, measured once per geometry. */
  function contour(frame) {
    if (!frame || (!frame.points && !frame.d)) fail("frame needs `points` or `d`");
    var key = JSON.stringify([frame.points, frame.d, Boolean(frame.reverse)]);
    if (measured.has(key)) return measured.get(key);
    var vertices = frame.points ? polygonVertices(frame.points) : pathVertices(frame.d);
    if (frame.reverse) vertices = [vertices[0]].concat(vertices.slice(1).reverse());
    vertices.push({ x: vertices[0].x, y: vertices[0].y });
    var lengths = [0];
    for (var i = 1; i < vertices.length; i += 1)
      lengths.push(
        lengths[i - 1] +
          Math.hypot(vertices[i].x - vertices[i - 1].x, vertices[i].y - vertices[i - 1].y),
      );
    var result = { vertices: vertices, lengths: lengths, total: lengths[lengths.length - 1] };
    if (!(result.total > 0)) fail("the frame has no length: all its points are at the same place");
    measured.set(key, result);
    return result;
  }

  function pointAt(line, length) {
    var index = 0;
    while (index < line.lengths.length - 2 && length > line.lengths[index + 1]) index += 1;
    var span = line.lengths[index + 1] - line.lengths[index];
    var u = span > 0 ? (length - line.lengths[index]) / span : 0;
    return {
      x: lerp(line.vertices[index].x, line.vertices[index + 1].x, u),
      y: lerp(line.vertices[index].y, line.vertices[index + 1].y, u),
    };
  }

  /** The part of the contour between two lengths, corners included. */
  function slice(line, from, to) {
    var out = [pointAt(line, from)];
    line.lengths.forEach(function (length, index) {
      if (length > from + 1e-6 && length < to - 1e-6) out.push(line.vertices[index]);
    });
    out.push(pointAt(line, to));
    return out;
  }

  /**
   * A portion as a chain of headings around its middle, so that unfolding it is only a matter
   * of turning each link to the direction of the schedule.
   */
  function chain(points, middle, axis) {
    var links = [];
    var length = 0;
    var last = null;
    for (var i = 1; i < points.length; i += 1) {
      var dx = points[i].x - points[i - 1].x;
      var dy = points[i].y - points[i - 1].y;
      var size = Math.hypot(dx, dy);
      if (size === 0) continue;
      var heading = Math.atan2(dy, dx);
      // Unwrapped: a link never turns the long way round.
      if (last !== null)
        heading = last + Math.atan2(Math.sin(heading - last), Math.cos(heading - last));
      last = heading;
      links.push({ length: size, heading: heading });
      length += size;
    }
    var mean =
      links.reduce(function (sum, link) {
        return sum + link.heading * link.length;
      }, 0) / length;
    // A mark has no front or back, so it takes the nearer of the two directions.
    var turns = Math.round((mean - axis - 1e-6) / Math.PI);
    return { links: links, length: length, middle: middle, heading: axis + turns * Math.PI };
  }

  /** The chain's points when it is `unfold` straight and scaled to `size`, centred on `center`. */
  function chainPoints(item, unfold, size, center) {
    var ratio = size / item.length;
    var out = [{ x: 0, y: 0 }];
    var travelled = 0;
    var half = null;
    item.links.forEach(function (link) {
      var heading = lerp(link.heading, item.heading, unfold);
      var from = out[out.length - 1];
      var step = link.length * ratio;
      if (half === null && travelled + link.length >= item.length / 2) {
        var part = (item.length / 2 - travelled) * ratio;
        half = { x: from.x + Math.cos(heading) * part, y: from.y + Math.sin(heading) * part };
      }
      travelled += link.length;
      out.push({ x: from.x + Math.cos(heading) * step, y: from.y + Math.sin(heading) * step });
    });
    half = half || out[out.length - 1];
    return out.map(function (point) {
      return { x: point.x - half.x + center.x, y: point.y - half.y + center.y };
    });
  }

  // ── Component ─────────────────────────────────────────────────────────────

  function timing(name, value) {
    if (!value || typeof value.at !== "number" || !(value.at >= 0) || !(value.duration > 0))
      fail(name + " needs `at` (0 or more) and `duration` (above 0), in seconds");
    return value;
  }

  function create(target, options) {
    var host = typeof target === "string" ? document.querySelector(target) : target;
    if (!host || host.namespaceURI !== SVG)
      fail("create needs an <svg> or a <g>, got " + JSON.stringify(target));
    var settings = Object.assign(
      { stroke: "#111111", width: 8, markWidth: undefined, gap: 0.34, unfold: 0.7 },
      options,
    );
    if (settings.markWidth === undefined) settings.markWidth = settings.width;
    var group = document.createElementNS(SVG, "g");
    group.setAttribute("data-glint-schedule", "");
    group.setAttribute("fill", "none");
    group.setAttribute("stroke-linejoin", "miter");
    group.setAttribute("stroke-linecap", "square");
    host.appendChild(group);
    var state = null;

    function prepare() {
      var count = settings.count;
      if (!(count >= 1 && count <= MAX_COUNT) || count % 1)
        fail(
          "count must be a whole number of payments from 1 to " +
            MAX_COUNT +
            ", got " +
            JSON.stringify(count),
        );
      if (!(settings.gap >= 0 && settings.gap < 1)) fail("gap must be from 0 to below 1");
      if (!(settings.unfold > 0)) fail("unfold must be above 0 s");
      var draw = timing("draw", settings.draw);
      var pass = timing("pass", settings.pass);
      if (pass.at < draw.at + draw.duration)
        fail(
          "the frame is still being drawn when it starts to unfold: pass.at must be " +
            round(draw.at + draw.duration) +
            " s or later",
        );
      var line = settings.line;
      var run =
        line && line.from && line.to
          ? Math.hypot(line.to.x - line.from.x, line.to.y - line.from.y)
          : 0;
      if (!(run > 0)) fail("line needs two distinct points, `from` and `to`");
      var axis = Math.atan2(line.to.y - line.from.y, line.to.x - line.from.x);
      var outline = contour(settings.frame);
      var portions = [];
      for (var i = 0; i < count; i += 1) {
        var from = (outline.total * i) / count;
        var to = (outline.total * (i + 1)) / count;
        var slot = (i + 0.5) / count;
        portions.push({
          from: from,
          to: to,
          chain: chain(slice(outline, from, to), pointAt(outline, (from + to) / 2), axis),
          mark: { x: lerp(line.from.x, line.to.x, slot), y: lerp(line.from.y, line.to.y, slot) },
          size: (run / count) * (1 - settings.gap),
        });
      }
      return { outline: outline, portions: portions, draw: draw, pass: pass, count: count };
    }

    function passed(time) {
      return state.outline.total * smooth((time - state.pass.at) / state.pass.duration);
    }

    /** The instant the pass reaches `length`; the portion behind it leaves then. */
    function passTime(length) {
      var goal = length / state.outline.total;
      var low = 0;
      var high = 1;
      for (var i = 0; i < 40; i += 1) {
        var middle = (low + high) / 2;
        if (smooth(middle) < goal) low = middle;
        else high = middle;
      }
      return state.pass.at + state.pass.duration * high;
    }

    function portionAt(portion, time) {
      var drawn = state.outline.total * smooth((time - state.draw.at) / state.draw.duration);
      if (drawn <= portion.from) return null;
      if (drawn < portion.to)
        return { points: slice(state.outline, portion.from, drawn), progress: 0 };
      var progress = smooth((time - portion.leaves) / settings.unfold);
      var item = portion.chain;
      return {
        points: chainPoints(item, progress, lerp(item.length, portion.size, progress), {
          x: lerp(item.middle.x, portion.mark.x, progress),
          y: lerp(item.middle.y, portion.mark.y, progress),
        }),
        progress: progress,
      };
    }

    function draw(time) {
      state.portions.forEach(function (portion, index) {
        var node = group.children[index];
        var now = portionAt(portion, time);
        node.setAttribute(
          "d",
          now
            ? "M" +
                now.points
                  .map(function (point) {
                    return round(point.x) + " " + round(point.y);
                  })
                  .join("L")
            : "",
        );
        if (!now) return;
        node.setAttribute(
          "stroke-width",
          round(lerp(settings.width, settings.markWidth, now.progress)),
        );
      });
    }

    function update(changes) {
      var before = Object.assign({}, settings);
      Object.assign(settings, changes);
      var next;
      try {
        next = prepare();
      } catch (error) {
        // A refused change leaves the component as it was.
        settings = before;
        throw error;
      }
      state = next;
      state.portions.forEach(function (portion) {
        portion.leaves = passTime(portion.to);
      });
      while (group.children.length > state.count) group.lastElementChild.remove();
      while (group.children.length < state.count)
        group.appendChild(document.createElementNS(SVG, "path"));
      Array.prototype.forEach.call(group.children, function (node, index) {
        node.setAttribute("data-mark", index + 1);
        node.setAttribute("stroke", settings.stroke);
      });
      draw(lastTime);
      return api;
    }

    function localTime(time) {
      var start = 0;
      for (
        var at = host.closest("[data-composition-id]");
        at;
        at = at.parentElement && at.parentElement.closest("[data-composition-id]")
      )
        start += Number(at.getAttribute("data-start")) || 0;
      return time - start;
    }

    var lastTime = 0;
    function onSeek(event) {
      lastTime = localTime(event.detail.time);
      draw(lastTime);
    }
    var api = {
      element: group,
      update: update,
      draw: function (time) {
        lastTime = time;
        draw(time);
      },
      /** The point of the frame being passed at `time`, for a hand or a cursor to accompany. */
      passPoint: function (time) {
        return pointAt(state.outline, passed(time));
      },
      portionsAt: function (time) {
        return state.portions.map(function (portion) {
          return portionAt(portion, time);
        });
      },
      marks: function () {
        return state.portions.map(function (portion) {
          return { x: portion.mark.x, y: portion.mark.y, size: portion.size };
        });
      },
      /** When the last portion has settled on the schedule. */
      end: function () {
        return state.portions[state.count - 1].leaves + settings.unfold;
      },
      remove: function () {
        window.removeEventListener("hf-seek", onSeek);
        group.remove();
      },
    };
    try {
      update({});
    } catch (error) {
      group.remove();
      throw error;
    }
    window.addEventListener("hf-seek", onSeek);
    return api;
  }

  window.glintSchedule = { create: create };
})();
