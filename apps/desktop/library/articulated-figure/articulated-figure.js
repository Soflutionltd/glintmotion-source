/*
 * Glintmotion articulated figure.
 *
 * An elegant adult visitor drawn in SVG, whose pose is a pure function of time: the same
 * instant gives the same picture when playing, seeking or going backwards.
 *
 *   var figure = glintFigure.create("#visitor", { height: 760, ground: 930 });
 *   figure.cue("walk", { at: 2, duration: 2.4, from: -120, to: 520, steps: 2 });
 *   figure.cue("look", { at: 4.1, duration: 0.6, angle: 14 });
 *   figure.cue("reach", { at: 5, duration: 0.6, to: { x: 820, y: 420 } });
 *
 * Coordinates are the composition's pixels. `create` draws into an <svg> or a <g>.
 * Cues: walk, look, gaze, blink, turn, reach, trace. A cue that overlaps another on the same
 * body part is refused unless one of them has a higher `priority`.
 *
 * Original drawing and code, Soflution. Licence: PolyForm Noncommercial 1.0.0.
 */
(function () {
  if (window.glintFigure) return;

  var SVG = "http://www.w3.org/2000/svg";
  var DEGREES = Math.PI / 180;

  // ── Numbers ───────────────────────────────────────────────────────────────

  function fail(message) {
    throw new Error("[glint-figure] " + message);
  }
  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }
  function lerp(a, b, t) {
    return a + (b - a) * t;
  }
  /** 0 to 1 with no speed nor acceleration at either end. */
  function smooth(t) {
    var u = clamp(t, 0, 1);
    return u * u * u * (u * (u * 6 - 15) + 10);
  }
  function round(value) {
    return Math.round(value * 100) / 100;
  }
  function rotate(point, angle) {
    var c = Math.cos(angle);
    var s = Math.sin(angle);
    return { x: point.x * c - point.y * s, y: point.x * s + point.y * c };
  }
  function add(a, b) {
    return { x: a.x + b.x, y: a.y + b.y };
  }
  function distance(a, b) {
    return Math.hypot(b.x - a.x, b.y - a.y);
  }
  /** A smooth maximum: no corner where one value takes over from the other. */
  function softMax(a, b, softness) {
    var d = a - b;
    return (a + b + Math.sqrt(d * d + softness * softness)) / 2;
  }
  function softMin(a, b, softness) {
    return -softMax(-a, -b, softness);
  }

  /**
   * A curve through `knots` ([time, value], increasing times) that never overshoots them and
   * stands still at both ends.
   */
  function monotoneCurve(knots) {
    var count = knots.length;
    var slopes = [];
    for (var i = 0; i < count; i += 1) {
      if (i === 0 || i === count - 1) {
        slopes.push(0);
        continue;
      }
      var before = knots[i][0] - knots[i - 1][0];
      var after = knots[i + 1][0] - knots[i][0];
      var left = (knots[i][1] - knots[i - 1][1]) / before;
      var right = (knots[i + 1][1] - knots[i][1]) / after;
      slopes.push(left * right <= 0 ? 0 : (before + after) / (after / left + before / right));
    }
    return function (time) {
      if (time <= knots[0][0]) return knots[0][1];
      if (time >= knots[count - 1][0]) return knots[count - 1][1];
      var index = 0;
      while (time > knots[index + 1][0]) index += 1;
      var span = knots[index + 1][0] - knots[index][0];
      var u = (time - knots[index][0]) / span;
      var u2 = u * u;
      var u3 = u2 * u;
      return (
        (2 * u3 - 3 * u2 + 1) * knots[index][1] +
        (u3 - 2 * u2 + u) * span * slopes[index] +
        (3 * u2 - 2 * u3) * knots[index + 1][1] +
        (u3 - u2) * span * slopes[index + 1]
      );
    };
  }

  /**
   * A movement along `points`. A point with `at` is reached at that instant; the points
   * between two such instants are passed in proportion to the distance travelled, so adding,
   * moving or removing one changes the path and leaves the instants alone. The speed builds
   * up and brakes over the whole path, not at each point.
   */
  function motionPath(points) {
    if (!Array.isArray(points) || points.length < 2) fail("a path needs at least two points");
    points.forEach(function (point, index) {
      if (!isFinite(point.x) || !isFinite(point.y))
        fail("path point " + index + " needs numbers x and y");
    });
    var last = points.length - 1;
    if (typeof points[0].at !== "number" || typeof points[last].at !== "number")
      fail("the first and last points of a path need an `at` time");
    var lengths = [0];
    for (var i = 1; i <= last; i += 1)
      lengths.push(lengths[i - 1] + distance(points[i - 1], points[i]));
    if (lengths[last] === 0) fail("a path of zero length has nothing to travel");
    var knots = [];
    points.forEach(function (point, index) {
      if (typeof point.at !== "number") return;
      if (knots.length && point.at <= knots[knots.length - 1][0])
        fail("path times must increase: point " + index + " is at " + point.at + " s");
      knots.push([point.at, lengths[index]]);
    });
    var travelled = monotoneCurve(knots);
    return {
      start: points[0].at,
      end: points[last].at,
      length: lengths[last],
      travelled: travelled,
      at: function (time) {
        var target = travelled(time);
        var index = 0;
        while (index < last - 1 && target > lengths[index + 1]) index += 1;
        var span = lengths[index + 1] - lengths[index];
        var u = span > 0 ? (target - lengths[index]) / span : 0;
        return {
          x: lerp(points[index].x, points[index + 1].x, u),
          y: lerp(points[index].y, points[index + 1].y, u),
        };
      },
    };
  }

  // ── Follow-through ────────────────────────────────────────────────────────

  /**
   * What a loose part adds to the pose of the part that carries it. The carrier is read now
   * and a little earlier, in the same frame; only the difference is returned, so the part
   * keeps its own drawing and is never moved twice.
   *
   * `level` runs from 0 (attached, never moves) to 1 (free tip).
   */
  function followOffset(carrier, time, settings, level) {
    if (settings.amplitude === 0 || level === 0) return { x: 0, y: 0, angle: 0 };
    var delay = settings.delay * lerp(1, level, settings.propagation);
    var read = function (at) {
      return carrier(Math.max(settings.start, at));
    };
    var now = read(time);
    var late = read(time - delay);
    var later = read(time - 2 * delay);
    var gain = settings.amplitude * level;
    var part = function (key) {
      // Trails behind while moving; once the carrier stops, swings past it, then rests.
      return gain * (late[key] - now[key] + settings.overshoot * (late[key] - later[key]));
    };
    return { x: part("x"), y: part("y"), angle: part("angle") };
  }

  var FOLLOW_DEFAULTS = { delay: 0.16, amplitude: 1, propagation: 0.7, overshoot: 0.45, start: 0 };

  function followSettings(overrides, base) {
    var settings = Object.assign({}, FOLLOW_DEFAULTS, base, overrides);
    if (!(settings.delay >= 0 && settings.delay <= 2))
      fail("follow delay must be between 0 and 2 s");
    if (!(settings.amplitude >= 0 && settings.amplitude <= 4))
      fail("follow amplitude must be between 0 and 4");
    if (!(settings.propagation >= 0 && settings.propagation <= 1))
      fail("follow propagation must be between 0 and 1");
    if (!(settings.overshoot >= 0 && settings.overshoot <= 1))
      fail("follow overshoot must be between 0 and 1");
    return settings;
  }

  /**
   * Follow-through for any drawing. `parts` is a list of
   * {id, parent?, pose(time) → {x, y, angle}, follow?}: a part with a parent trails it.
   * Returns a function of time giving every part's offset.
   */
  function followChain(parts, settings) {
    var byId = {};
    parts.forEach(function (part) {
      if (byId[part.id]) fail("two parts are called " + JSON.stringify(part.id));
      byId[part.id] = part;
    });
    parts.forEach(function (part) {
      var seen = {};
      for (var at = part; at; at = at.parent ? byId[at.parent] : null) {
        if (seen[at.id])
          fail("parts follow each other in a loop: " + Object.keys(seen).concat(at.id).join(" → "));
        seen[at.id] = true;
        if (at.parent && !byId[at.parent])
          fail(
            JSON.stringify(at.id) +
              " follows " +
              JSON.stringify(at.parent) +
              ", which does not exist",
          );
      }
    });
    var rest = { x: 0, y: 0, angle: 0 };
    var own = function (part, time) {
      return part.pose ? Object.assign({}, rest, part.pose(time)) : rest;
    };
    return function (time) {
      var offsets = {};
      parts.forEach(function (part) {
        offsets[part.id] = part.parent
          ? followOffset(
              function (at) {
                return own(byId[part.parent], at);
              },
              time,
              followSettings(part.follow, settings),
              1,
            )
          : rest;
      });
      return offsets;
    };
  }

  // ── Body ──────────────────────────────────────────────────────────────────
  // The figure is 1000 units tall, faces right, and y points down from the ground line.

  var THIGH = 248;
  var SHIN = 236;
  var UPPER_ARM = 158;
  var FOREARM = 136;
  var HIP = -540;
  var ANKLE = { x: -66, y: -62 };
  var HEEL = 93;
  var TOE = 48;
  var STAGGER = 64;

  /** The joint of a two-part limb between `root` and `tip`; `side` picks which way it bends. */
  function bend(root, tip, first, second, side) {
    var reach = distance(root, tip);
    var span = clamp(reach, Math.abs(first - second) + 0.01, first + second - 0.01);
    var along = (first * first - second * second + span * span) / (2 * span);
    var out = Math.sqrt(Math.max(0, first * first - along * along)) * side;
    var ux = (tip.x - root.x) / (reach || 1);
    var uy = (tip.y - root.y) / (reach || 1);
    return {
      joint: { x: root.x + ux * along - uy * out, y: root.y + uy * along + ux * out },
      tip: { x: root.x + ux * span, y: root.y + uy * span },
      missed: Math.max(0, reach - (first + second)),
    };
  }

  /** A closed outline through `points`, rounded like a drawn line. */
  function closedCurve(points, tension) {
    var k = (tension === undefined ? 1 : tension) / 6;
    var count = points.length;
    var out = "M" + round(points[0].x) + " " + round(points[0].y);
    for (var i = 0; i < count; i += 1) {
      var a = points[(i + count - 1) % count];
      var b = points[i];
      var c = points[(i + 1) % count];
      var d = points[(i + 2) % count];
      out +=
        "C" +
        [
          b.x + (c.x - a.x) * k,
          b.y + (c.y - a.y) * k,
          c.x - (d.x - b.x) * k,
          c.y - (d.y - b.y) * k,
          c.x,
          c.y,
        ]
          .map(round)
          .join(" ");
    }
    return out + "Z";
  }

  /** A limb of varying thickness along a bent spine, with no seam at the joint. */
  function limb(root, joint, tip, widths) {
    var left = [];
    var right = [];
    var steps = 14;
    // The spine is a curve that hugs the joint, so a knee or an elbow stays soft.
    var pull = 0.2;
    var near = { x: lerp(joint.x, root.x, pull), y: lerp(joint.y, root.y, pull) };
    var far = { x: lerp(joint.x, tip.x, pull), y: lerp(joint.y, tip.y, pull) };
    for (var i = 0; i <= steps; i += 1) {
      var t = i / steps;
      var point;
      var ahead;
      if (t < 0.4) {
        point = { x: lerp(root.x, near.x, t / 0.4), y: lerp(root.y, near.y, t / 0.4) };
        ahead = { x: near.x - root.x, y: near.y - root.y };
      } else if (t > 0.6) {
        point = { x: lerp(far.x, tip.x, (t - 0.6) / 0.4), y: lerp(far.y, tip.y, (t - 0.6) / 0.4) };
        ahead = { x: tip.x - far.x, y: tip.y - far.y };
      } else {
        var u = (t - 0.4) / 0.2;
        point = {
          x: (1 - u) * (1 - u) * near.x + 2 * u * (1 - u) * joint.x + u * u * far.x,
          y: (1 - u) * (1 - u) * near.y + 2 * u * (1 - u) * joint.y + u * u * far.y,
        };
        ahead = {
          x: lerp(joint.x - near.x, far.x - joint.x, u),
          y: lerp(joint.y - near.y, far.y - joint.y, u),
        };
      }
      var size = Math.hypot(ahead.x, ahead.y) || 1;
      var w = t * (widths.length - 1);
      var index = Math.min(widths.length - 2, Math.floor(w));
      var width = lerp(widths[index], widths[index + 1], w - index);
      left.push({ x: point.x + (ahead.y / size) * width, y: point.y - (ahead.x / size) * width });
      right.unshift({
        x: point.x - (ahead.y / size) * width,
        y: point.y + (ahead.x / size) * width,
      });
    }
    return closedCurve(left.concat(right));
  }

  function transformPath(points, origin, angle) {
    return points.map(function (point) {
      return add(origin, rotate({ x: point[0], y: point[1] }, angle));
    });
  }

  // ── Cues ──────────────────────────────────────────────────────────────────

  var CUES = {
    walk: { part: "legs", needs: ["at", "duration", "from", "to"] },
    look: { part: "head", needs: ["at", "duration", "angle"] },
    gaze: { part: "eyes", needs: ["at", "duration"] },
    blink: { part: "lids", needs: ["at"] },
    turn: { part: "torso", needs: ["at", "duration", "amount"] },
    reach: { part: "arm", needs: ["at", "duration", "to"] },
    trace: { part: "arm", needs: ["path"] },
  };
  var LIMITS = { look: ["angle", -35, 35], turn: ["amount", 0, 1] };

  function checkCue(type, cue, existing) {
    var spec = CUES[type];
    if (!spec)
      fail("unknown cue " + JSON.stringify(type) + "; use " + Object.keys(CUES).join(", "));
    spec.needs.forEach(function (key) {
      if (cue[key] === undefined) fail(type + " needs `" + key + "`");
    });
    ["at", "duration", "from", "to", "priority", "release"].forEach(function (key) {
      if (cue[key] === undefined || (key === "to" && type === "reach")) return;
      if (typeof cue[key] !== "number" || !isFinite(cue[key]))
        fail(type + "." + key + " must be a number");
    });
    if (cue.duration !== undefined && !(cue.duration > 0))
      fail(type + ".duration must be above 0 s");
    if (cue.at < 0) fail(type + ".at must not be before the scene");
    var limit = LIMITS[type];
    if (limit && !(cue[limit[0]] >= limit[1] && cue[limit[0]] <= limit[2]))
      fail(type + "." + limit[0] + " must be between " + limit[1] + " and " + limit[2]);

    var entry = Object.assign({ type: type, priority: 0 }, cue);
    if (type === "trace") {
      entry.motion = motionPath(cue.path);
      entry.lead = cue.lead === undefined ? 0.45 : cue.lead;
      entry.at = entry.motion.start - entry.lead;
      entry.end = entry.motion.end;
      if (entry.at < 0)
        fail(
          "trace starts before the scene: its first point needs " + entry.lead + " s of approach",
        );
    } else {
      entry.duration = cue.duration === undefined ? 0.18 : cue.duration;
      entry.end = entry.at + entry.duration;
    }
    entry.hand = cue.hand === undefined ? "near" : cue.hand;
    if (entry.hand !== "near" && entry.hand !== "far") fail(type + ".hand must be near or far");
    entry.part = spec.part === "arm" ? entry.hand + " arm" : spec.part;
    if (type === "walk") {
      entry.steps = cue.steps === undefined ? 2 : cue.steps;
      if (!(entry.steps >= 1 && entry.steps <= 40) || entry.steps % 1)
        fail("walk.steps must be a whole number from 1 to 40");
    }
    // A released gesture keeps the limb until it has gone back.
    if (entry.releaseAt !== undefined) {
      if (!(entry.releaseAt >= entry.end))
        fail(type + ".releaseAt must come after the gesture, at " + entry.end + " s or later");
      entry.release = entry.release === undefined ? 0.6 : entry.release;
    }
    existing.forEach(function (other) {
      if (other.part !== entry.part || other.priority !== entry.priority) return;
      if (entry.at < other.end && other.at < entry.end) {
        fail(
          type +
            " at " +
            round(entry.at) +
            " s and " +
            other.type +
            " at " +
            round(other.at) +
            " s both move the " +
            entry.part +
            "; give one a higher priority or change its time",
        );
      }
    });
    return entry;
  }

  /** How much of the part a cue holds at `time`, from 0 to 1. */
  function hold(cue, time) {
    var ramp = cue.type === "trace" ? cue.lead : cue.duration;
    var weight = ramp > 0 ? smooth((time - cue.at) / ramp) : time >= cue.at ? 1 : 0;
    if (cue.releaseAt !== undefined) weight *= 1 - smooth((time - cue.releaseAt) / cue.release);
    return weight;
  }

  // ── Walk ──────────────────────────────────────────────────────────────────

  var PEEL = 34 * DEGREES;

  /** Where each foot is planted and when it swings, and the path of the pelvis above them. */
  function planWalks(walks, x0) {
    var plants = { near: { x: x0 + STAGGER / 2 }, far: { x: x0 - STAGGER / 2 } };
    var swings = { near: [], far: [] };
    var knots = [];
    var center = x0;
    walks.forEach(function (walk) {
      if (Math.abs(walk.from - center) > 0.5)
        fail(
          "walk at " +
            walk.at +
            " s starts from " +
            round(walk.fromPx) +
            " but the figure stands elsewhere; chain walks from where the last one ends",
        );
      var direction = Math.sign(walk.to - walk.from);
      if (direction <= 0)
        fail("walk must go forward: `to` greater than `from` (mirror the group to walk left)");
      var stride = (walk.to - walk.from) / walk.steps;
      if (stride > 420)
        fail(
          "walk: each step would be " +
            round(stride / 10) +
            " % of the height, 42 at most; add steps",
        );
      // The last, shorter swing brings the other foot beside the first.
      var unit = walk.duration / (walk.steps + 0.8);
      knots.push([walk.at, center]);
      var foot = plants.near.x < plants.far.x ? "near" : "far";
      for (var i = 0; i <= walk.steps; i += 1) {
        var closing = i === walk.steps;
        var start = walk.at + unit * i;
        var length = closing ? unit * 0.8 : unit;
        var target = closing
          ? walk.to - STAGGER / 2
          : walk.from + stride * (i + 1) + (i === walk.steps - 1 ? STAGGER / 2 : 0);
        // Both feet are down for a moment between two steps.
        swings[foot].push({
          from: plants[foot].x,
          to: target,
          start: start + length * 0.06,
          end: start + length * 0.94,
          peelFrom: start - unit * 0.42,
          first: i === 0,
        });
        plants[foot].x = target;
        if (!closing)
          knots.push([start + length, (plants.near.x + plants.far.x) / 2 + stride * 0.04]);
        foot = foot === "near" ? "far" : "near";
      }
      center = walk.to;
      knots.push([walk.at + walk.duration, center]);
    });
    return { swings: swings, pelvis: knots.length ? monotoneCurve(knots) : null, rest: x0 };
  }

  function footAt(swings, restX, time) {
    var x = restX;
    var lift = 0;
    var pitch = 0;
    var planted = true;
    swings.forEach(function (swing) {
      if (time >= swing.end) {
        x = swing.to;
        return;
      }
      if (time <= swing.start) {
        // The heel rises while the toes stay put.
        var from = swing.first ? swing.start - (swing.end - swing.start) * 0.12 : swing.peelFrom;
        if (time > from)
          pitch = PEEL * smooth((time - from) / (swing.start - from)) * (swing.first ? 0.7 : 1);
        return;
      }
      var u = (time - swing.start) / (swing.end - swing.start);
      planted = false;
      var travel = Math.min(1, Math.abs(swing.to - swing.from) / 300);
      x = lerp(swing.from, swing.to, smooth(u * 0.94 + 0.03 * Math.sin(Math.PI * u) + 0.06 * u));
      lift = 30 * travel * Math.pow(Math.sin(Math.PI * Math.pow(u, 0.8)), 2);
      var leaving = PEEL * (swing.first ? 0.7 : 1);
      pitch =
        lerp(leaving, 0, smooth(u / 0.62)) -
        13 * DEGREES * travel * Math.pow(Math.sin(Math.PI * clamp((u - 0.45) / 0.55, 0, 1)), 2);
    });
    // A foot landing heel first turns about its heel, so nothing goes through the ground.
    if (pitch < 0) lift += HEEL * Math.sin(-pitch);
    return { x: x, lift: lift, pitch: pitch, planted: planted };
  }

  // ── Figure ────────────────────────────────────────────────────────────────

  var COLORS = {
    coat: "#1d1b1f",
    lining: "#2b282e",
    trousers: "#121114",
    shoes: "#0d0c0e",
    skin: "#d7a789",
    shade: "#bd886a",
    hair: "#2a1b17",
    hairLight: "#4a3128",
    accent: "#ef6a2a",
    lips: "#a9483f",
    shadow: "#3a2f26",
  };

  var DRAWING = [
    ["shadow", "ellipse", "shadow"],
    ["farArm", "path", "lining"],
    ["farHand", "path", "shade"],
    ["farLeg", "path", "trousers"],
    ["farShoe", "path", "shoes"],
    ["nearLeg", "path", "trousers"],
    ["nearShoe", "path", "shoes"],
    ["hairBack", "path", "hair"],
    ["neck", "path", "shade"],
    ["coat", "path", "coat"],
    ["foldBack", "path", "fold"],
    ["foldFront", "path", "fold"],
    ["scarfTail", "path", "accent"],
    ["head", "path", "skin"],
    ["cheek", "ellipse", "blush"],
    ["brow", "path", "browLine"],
    ["eye", "path", "eye"],
    ["iris", "ellipse", "iris"],
    ["lid", "path", "lid"],
    ["lash", "path", "lash"],
    ["lips", "path", "lips"],
    ["hair", "path", "hair"],
    ["hairShine", "path", "shine"],
    ["collar", "path", "lining"],
    ["scarf", "path", "accent"],
    ["nearHand", "path", "skin"],
    ["nearArm", "path", "coat"],
    ["armFold", "path", "fold"],
    ["cuff", "path", "lining"],
  ];

  function create(target, options) {
    var host = typeof target === "string" ? document.querySelector(target) : target;
    if (!host || host.namespaceURI !== SVG)
      fail("create needs an <svg> or a <g>, got " + JSON.stringify(target));
    options = options || {};
    var height = options.height === undefined ? 760 : options.height;
    var ground = options.ground === undefined ? 930 : options.ground;
    if (!(height > 0)) fail("height must be above 0");
    var scale = height / 1000;
    var colors = Object.assign({}, COLORS, options.colors);
    var follow = options.follow || {};
    var hairFollow = followSettings(follow.hair, { delay: 0.13, amplitude: 0.5 });
    var clothFollow = followSettings(follow.garment, {
      delay: 0.2,
      amplitude: 0.34,
      overshoot: 0.7,
    });
    var breath = Object.assign({ period: 4.2, amount: 1 }, options.breath);
    var startX = options.x === undefined ? 0 : options.x;
    var cues = [];
    var plan = null;

    var toUnits = function (point) {
      return { x: point.x / scale, y: (point.y - ground) / scale };
    };
    var toPixels = function (point) {
      return { x: point.x * scale, y: ground + point.y * scale };
    };

    function cue(type, values) {
      var entry = checkCue(type, values, cues);
      if (type === "walk") {
        entry.fromPx = entry.from;
        entry.from = entry.from / scale;
        entry.to = entry.to / scale;
      }
      var next = cues.concat(entry).sort(function (a, b) {
        return a.priority - b.priority || a.at - b.at;
      });
      var walks = next.filter(function (item) {
        return item.type === "walk";
      });
      walks.sort(function (a, b) {
        return a.at - b.at;
      });
      plan = planWalks(walks, walks.length ? walks[0].from : startX / scale);
      cues = next;
      return api;
    }

    function blended(part, rest, time, read, mix) {
      return cues.reduce(function (value, item) {
        if (item.part !== part) return value;
        var weight = hold(item, time);
        return weight > 0 ? mix(value, read(item, time, value), weight) : value;
      }, rest);
    }

    /** Everything that carries something else: pelvis, shoulders, head. */
    function frame(time) {
      var feet = {
        near: footAt(plan.swings.near, plan.rest + STAGGER / 2, time),
        far: footAt(plan.swings.far, plan.rest - STAGGER / 2, time),
      };
      var ball = {
        near: { x: feet.near.x, y: -feet.near.lift },
        far: { x: feet.far.x + 6, y: -feet.far.lift - 7 },
      };
      var ankle = {};
      ["near", "far"].forEach(function (side) {
        ankle[side] = add(ball[side], rotate(ANKLE, feet[side].pitch));
      });
      var pelvisX = (plan.pelvis ? plan.pelvis(time) : plan.rest) - 34;
      var spread = (feet.near.x - feet.far.x - STAGGER) / 300;
      var turn = blended(
        "torso",
        0.25,
        time,
        function (item) {
          return item.amount;
        },
        lerp,
      );

      // The pelvis sits as high as the more stretched leg allows.
      var reachTop = function (side, hipX) {
        var run = ankle[side].x - hipX;
        var full = (THIGH + SHIN) * 0.992;
        return ankle[side].y - Math.sqrt(Math.max(1, full * full - run * run));
      };
      var hipShift = clamp(spread, -1.4, 1.4) * 9;
      var hipY = softMax(
        softMax(reachTop("near", pelvisX + hipShift), reachTop("far", pelvisX - hipShift), 10),
        HIP,
        10,
      );
      var breathing = breath.amount * Math.sin((2 * Math.PI * time) / breath.period);
      var speed = plan.pelvis ? (plan.pelvis(time + 0.04) - plan.pelvis(time - 0.04)) / 0.08 : 0;
      var lean = clamp(speed / 900, -1, 1) * 3.2 * DEGREES;

      var pelvis = { x: pelvisX, y: hipY };
      var up = function (x, y) {
        return add(pelvis, rotate({ x: x, y: y }, lean));
      };
      var chest = up(6, -292 - breathing * 2.2);
      // Shoulders turn against the hips.
      var counter = clamp(spread, -1.4, 1.4) * 15;
      var open = 10 + turn * 34;
      var shoulder = {
        near: add(chest, { x: -open * 0.55 - counter, y: 6 }),
        far: add(chest, { x: open * 0.8 + counter, y: 3 }),
      };
      var look =
        blended(
          "head",
          0,
          time,
          function (item) {
            return item.angle;
          },
          lerp,
        ) * DEGREES;
      var headAngle = -look + lean * 0.3;
      var neckBase = up(10, -318 - breathing * 1.6);
      var skull = add(neckBase, rotate({ x: 12, y: -34 }, lean - look * 0.35));
      return {
        feet: feet,
        ball: ball,
        ankle: ankle,
        pelvis: pelvis,
        hipShift: hipShift,
        lean: lean,
        turn: turn,
        chest: chest,
        shoulder: shoulder,
        neckBase: neckBase,
        skull: skull,
        headAngle: headAngle,
        up: up,
        spread: spread,
        breathing: breathing,
      };
    }

    function pose(time) {
      if (!plan) plan = planWalks([], startX / scale);
      var at = Math.max(0, time);
      var body = frame(at);
      var headOf = function (t) {
        var f = frame(t);
        return { x: f.skull.x, y: f.skull.y, angle: f.headAngle };
      };
      var pelvisOf = function (t) {
        var f = frame(t);
        return { x: f.pelvis.x, y: f.pelvis.y, angle: f.lean };
      };
      body.hair = function (level) {
        return followOffset(headOf, at, hairFollow, level);
      };
      body.cloth = function (level) {
        return followOffset(pelvisOf, at, clothFollow, level);
      };

      body.legs = {};
      ["near", "far"].forEach(function (side) {
        var hip = add(body.pelvis, { x: side === "near" ? body.hipShift : -body.hipShift, y: 0 });
        var leg = bend(hip, body.ankle[side], THIGH, SHIN, -1);
        body.legs[side] = { hip: hip, knee: leg.joint, ankle: leg.tip };
      });

      body.arms = {};
      ["near", "far"].forEach(function (side) {
        var root = body.shoulder[side];
        var swing =
          (side === "near" ? -1 : 1) * clamp(body.spread, -1.3, 1.3) * 20 * DEGREES + body.lean;
        var rest = add(root, rotate({ x: 22, y: 278 }, -swing * 0.9));
        var wrist = blended(
          side + " arm",
          rest,
          at,
          function (item, t) {
            return toUnits(item.type === "trace" ? item.motion.at(t) : item.to);
          },
          function (from, to, weight) {
            // Between two places the hand swings on an arc around the shoulder, as an arm does.
            var a = { r: distance(root, from), t: Math.atan2(from.y - root.y, from.x - root.x) };
            var b = { r: distance(root, to), t: Math.atan2(to.y - root.y, to.x - root.x) };
            var r = lerp(a.r, b.r, weight);
            var t = lerp(a.t, b.t, weight);
            return { x: root.x + Math.cos(t) * r, y: root.y + Math.sin(t) * r };
          },
        );
        var arm = bend(root, wrist, UPPER_ARM, FOREARM, 1);
        body.arms[side] = {
          shoulder: root,
          elbow: arm.joint,
          wrist: arm.tip,
          missed: arm.missed * scale,
        };
        body.arms[side].raised = cues.reduce(function (most, item) {
          return item.part === side + " arm" ? Math.max(most, hold(item, at)) : most;
        }, 0);
      });

      body.gaze = blended(
        "eyes",
        { x: 0, y: 0 },
        at,
        function (item) {
          return { x: clamp(item.x || 0, -1, 1), y: clamp(item.y || 0, -1, 1) };
        },
        function (from, to, weight) {
          return { x: lerp(from.x, to.x, weight), y: lerp(from.y, to.y, weight) };
        },
      );
      body.lid = cues.reduce(function (closed, item) {
        if (item.type !== "blink") return closed;
        var u = (at - item.at) / item.duration;
        return u > 0 && u < 1 ? Math.max(closed, Math.pow(Math.sin(Math.PI * u), 0.7)) : closed;
      }, 0);
      return body;
    }

    // ── Drawing ───────────────────────────────────────────────────────────

    var group = document.createElementNS(SVG, "g");
    group.setAttribute("data-glint-figure", "");
    group.setAttribute("transform", "translate(0 " + ground + ") scale(" + scale + ")");
    var nodes = {};
    DRAWING.forEach(function (item) {
      var node = document.createElementNS(SVG, item[1]);
      node.setAttribute("data-part", item[0]);
      var style = item[2];
      var line = {
        fold: [colors.lining, 5, 0.9],
        browLine: [colors.hair, 3.4, 0.85],
        lash: [colors.hair, 3.2, 1],
        shine: [colors.hairLight, 5, 0.55],
      }[style];
      if (line) {
        node.setAttribute("fill", "none");
        node.setAttribute("stroke", line[0]);
        node.setAttribute("stroke-width", line[1]);
        node.setAttribute("stroke-linecap", "round");
        node.setAttribute("opacity", line[2]);
      } else if (style === "shadow") {
        node.setAttribute("fill", colors.shadow);
        node.style.filter = "blur(9px)";
      } else if (style === "blush") {
        node.setAttribute("fill", colors.lips);
        node.setAttribute("opacity", 0.16);
      } else {
        node.setAttribute(
          "fill",
          { eye: "#f7efe8", iris: "#2d1d16", lid: colors.skin }[style] || colors[style],
        );
      }
      group.appendChild(node);
      nodes[item[0]] = node;
    });
    host.appendChild(group);

    function path(name, d) {
      nodes[name].setAttribute("d", d);
    }
    function open(points) {
      var out = "M" + round(points[0].x) + " " + round(points[0].y);
      for (var i = 0; i < points.length - 1; i += 1) {
        var a = points[Math.max(0, i - 1)];
        var b = points[i];
        var c = points[i + 1];
        var d = points[Math.min(points.length - 1, i + 2)];
        out +=
          "C" +
          [
            b.x + (c.x - a.x) / 6,
            b.y + (c.y - a.y) / 6,
            c.x - (d.x - b.x) / 6,
            c.y - (d.y - b.y) / 6,
            c.x,
            c.y,
          ]
            .map(round)
            .join(" ");
      }
      return out;
    }
    function ellipse(name, center, rx, ry, angle) {
      var node = nodes[name];
      node.setAttribute("cx", round(center.x));
      node.setAttribute("cy", round(center.y));
      node.setAttribute("rx", round(rx));
      node.setAttribute("ry", round(ry));
      node.setAttribute(
        "transform",
        "rotate(" + round(angle / DEGREES) + " " + round(center.x) + " " + round(center.y) + ")",
      );
    }

    function drawLegs(body) {
      ["far", "near"].forEach(function (side) {
        var leg = body.legs[side];
        path(side + "Leg", limb(leg.hip, leg.knee, leg.ankle, [50, 43, 34, 28, 25, 18, 14]));
        var pitch = body.feet[side].pitch;
        var shoe = [
          [-84, -78],
          [-58, -80],
          [-44, -58],
          [-14, -34],
          [22, -20],
          [46, -9],
          [48, -1],
          [20, 2],
          [-6, 2],
          [-34, -14],
          [-62, -30],
          [-80, -32],
          [-86, 0],
          [-93, 0],
          [-96, -34],
          [-94, -60],
        ];
        // The toes stay flat on the ground while the heel rises.
        var toes =
          pitch > 0 ? Math.min(pitch, Math.asin(clamp(body.feet[side].lift / TOE, 0, 1))) : pitch;
        path(
          side + "Shoe",
          closedCurve(
            shoe.map(function (point) {
              return add(
                body.ball[side],
                rotate({ x: point[0], y: point[1] }, point[0] > 0 ? toes : pitch),
              );
            }),
            0.55,
          ),
        );
      });
    }

    function drawCoat(body) {
      var near = body.legs.near;
      var far = body.legs.far;
      // The cloth hangs from the belt and is pushed out by the legs under it.
      var legX = function (leg, y) {
        var upper = y < leg.knee.y;
        var a = upper ? leg.hip : leg.knee;
        var b = upper ? leg.knee : leg.ankle;
        return lerp(a.x, b.x, clamp((y - a.y) / (b.y - a.y || 1), 0, 1));
      };
      var belt = body.up(0, -104);
      var edge = function (level, side) {
        var y = lerp(belt.y, -206, level);
        var rest =
          belt.x +
          body.lean * -120 * level +
          (side > 0 ? lerp(54, 92, level) : -lerp(56, 100, level));
        // Cloth pushed out higher up falls straight from there.
        var furthest = null;
        for (var i = 0; i <= 6; i += 1) {
          var above = lerp(belt.y, y, i / 6);
          var leg =
            side > 0
              ? Math.max(legX(near, above), legX(far, above))
              : Math.min(legX(near, above), legX(far, above));
          furthest =
            furthest === null
              ? leg
              : side > 0
                ? softMax(furthest, leg, 12)
                : softMin(furthest, leg, 12);
        }
        var pushed = side > 0 ? softMax(rest, furthest + 34, 24) : softMin(rest, furthest - 40, 24);
        var drift = body.cloth(level);
        return { x: pushed + drift.x, y: y - Math.abs(pushed - rest) * 0.12 + drift.y * 0.3 };
      };
      var bust = 1 + body.breathing * 0.012;
      var t = body.turn;
      var outline = [
        body.up(-16 - t * 6, -330),
        body.up(-50 - t * 14, -312),
        body.up(-70 - t * 14, -270),
        body.up(-68 - t * 8, -200),
        body.up(-52 - t * 4, -126),
        add(belt, { x: -52, y: 0 }),
        edge(0.22, -1),
        edge(0.5, -1),
        edge(0.78, -1),
        edge(1, -1),
        add(lerpPoint(edge(1, -1), edge(1, 1), 0.33), { x: 0, y: 8 }),
        add(lerpPoint(edge(1, -1), edge(1, 1), 0.68), { x: 0, y: 8 }),
        edge(1, 1),
        edge(0.78, 1),
        edge(0.5, 1),
        edge(0.22, 1),
        add(belt, { x: 50, y: 0 }),
        body.up(54 * bust, -150),
        body.up(66 * bust + t * 8, -212),
        body.up(60 * bust + t * 12, -268),
        body.up(44 + t * 14, -308),
        body.up(30, -328),
      ];
      path("coat", closedCurve(outline, 0.95));
      path(
        "foldBack",
        open([
          body.up(-22, -96),
          lerpPoint(edge(0.35, -1), edge(0.35, 1), 0.3),
          lerpPoint(edge(0.94, -1), edge(0.94, 1), 0.24),
        ]),
      );
      path(
        "foldFront",
        open([
          body.up(26, -300),
          body.up(40, -200),
          body.up(30, -104),
          lerpPoint(edge(0.5, -1), edge(0.5, 1), 0.76),
          lerpPoint(edge(1, -1), edge(1, 1), 0.8),
        ]),
      );
      path(
        "collar",
        closedCurve(
          [
            body.up(-24, -342),
            body.up(6, -330),
            body.up(34, -312),
            body.up(38, -268),
            body.up(22, -286),
            body.up(-12, -306),
            body.up(-34, -318),
          ],
          0.8,
        ),
      );
      path(
        "neck",
        closedCurve(
          [
            body.up(-18, -316),
            add(body.skull, rotate({ x: -26, y: -22 }, body.headAngle)),
            add(body.skull, rotate({ x: 16, y: -8 }, body.headAngle)),
            body.up(30, -314),
          ],
          0.6,
        ),
      );
      path(
        "scarf",
        closedCurve(
          [
            body.up(-24, -344),
            body.up(8, -350),
            body.up(36, -336),
            body.up(42, -316),
            body.up(16, -312),
            body.up(-18, -320),
          ],
          0.95,
        ),
      );
      var tail = function (level) {
        var d = body.cloth(level * 0.8);
        return { x: d.x * 0.6, y: 0 };
      };
      path(
        "scarfTail",
        closedCurve(
          [
            body.up(24, -322),
            body.up(42, -320),
            add(body.up(50, -262), tail(0.5)),
            add(body.up(47, -206), tail(1)),
            add(body.up(28, -204), tail(1)),
            add(body.up(32, -262), tail(0.5)),
          ],
          0.8,
        ),
      );
    }

    function lerpPoint(a, b, t) {
      return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) };
    }

    function drawHead(body) {
      var at = function (points) {
        return transformPath(points, body.skull, body.headAngle);
      };
      path(
        "head",
        closedCurve(
          at([
            [-34, -60],
            [-30, -104],
            [4, -122],
            [34, -112],
            [45, -92],
            [47, -78],
            [45, -70],
            [52, -57],
            [59, -46],
            [55, -41],
            [50, -39],
            [52.5, -34],
            [50.5, -30],
            [51.5, -25.5],
            [48.5, -20],
            [49, -11],
            [41, -2],
            [27, 2],
            [8, -8],
            [-12, -24],
          ]),
          0.85,
        ),
      );
      ellipse("cheek", at([[25, -36]])[0], 12, 8, body.headAngle);
      path(
        "brow",
        open(
          at([
            [22, -84],
            [32, -88],
            [42, -84],
          ]),
        ),
      );
      path(
        "eye",
        closedCurve(
          at([
            [24, -68],
            [32, -74],
            [40, -71],
            [41, -66],
            [33, -63],
          ]),
          0.8,
        ),
      );
      ellipse(
        "iris",
        at([[35 + body.gaze.x * 3, -68.5 - body.gaze.y * 2.4]])[0],
        3.6,
        4.8,
        body.headAngle,
      );
      var drop = body.lid * 10;
      path(
        "lid",
        closedCurve(
          at([
            [23, -69],
            [31, -76],
            [41, -73],
            [42, -71 + drop * 0.6],
            [33, -73 + drop],
            [24, -68 + drop * 0.2],
          ]),
          0.8,
        ),
      );
      path(
        "lash",
        open(
          at([
            [22, -67 + drop * 0.15],
            [32, -73.5 + drop],
            [41, -71 + drop * 0.55],
            [45, -73 + drop * 0.9],
          ]),
        ),
      );
      path(
        "lips",
        closedCurve(
          at([
            [41, -30.5],
            [48, -34.5],
            [52.8, -33.4],
            [50.6, -30.2],
            [51.8, -26.4],
            [47, -24.4],
          ]),
          0.8,
        ),
      );

      // The hair is fixed to the skull; only its length trails.
      var lock = function (x, y, level) {
        var drift = body.hair(level);
        var point = at([[x, y]])[0];
        // Tips hang down rather than tilting with the head.
        var hang = add(body.skull, { x: x, y: y });
        return {
          x: lerp(point.x, hang.x, level * 0.75) + drift.x,
          y: lerp(point.y, hang.y, level * 0.75) + drift.y * 0.4,
        };
      };
      path(
        "hairBack",
        closedCurve(
          [
            lock(-20, -110, 0),
            lock(-52, -80, 0),
            lock(-58, -40, 0.25),
            lock(-60, 0, 0.6),
            lock(-52, 34, 1),
            lock(-24, 38, 1),
            lock(-4, 20, 0.7),
            lock(0, -20, 0.2),
            lock(0, -70, 0),
          ],
          0.95,
        ),
      );
      path(
        "hair",
        closedCurve(
          [
            lock(43, -96, 0),
            lock(34, -120, 0),
            lock(6, -134, 0),
            lock(-28, -124, 0),
            lock(-52, -94, 0),
            lock(-58, -50, 0.2),
            lock(-58, -6, 0.6),
            lock(-46, 30, 1),
            lock(-24, 28, 1),
            lock(-12, -4, 0.6),
            lock(-10, -36, 0.25),
            lock(-2, -66, 0.05),
            lock(14, -90, 0),
          ],
          0.95,
        ),
      );
      path(
        "hairShine",
        open([
          lock(8, -122, 0),
          lock(-22, -104, 0),
          lock(-38, -66, 0.1),
          lock(-42, -24, 0.45),
          lock(-40, 8, 0.8),
        ]),
      );
    }

    function drawArm(body, side) {
      var arm = body.arms[side];
      var forearm = Math.atan2(arm.wrist.y - arm.elbow.y, arm.wrist.x - arm.elbow.x);
      var sleeve = lerpPoint(arm.elbow, arm.wrist, 0.93);
      path(side + "Arm", limb(arm.shoulder, arm.elbow, sleeve, [30, 31, 27, 24, 22, 20, 19]));
      // A resting hand hangs; a reaching one opens, its fingers almost straight.
      var r = arm.raised;
      var along = forearm - (1 - r) * 0.1 - r * 0.12;
      var hand = [
        [-10, -10],
        [10, -12],
        [26, -13],
        [40, lerp(-9, -14, r)],
        [lerp(58, 74, r), lerp(0, -12, r)],
        [lerp(57, 73, r), lerp(5, -8, r)],
        [lerp(52, 60, r), lerp(8, -4, r)],
        [lerp(50, 64, r), lerp(13, 0, r)],
        [lerp(42, 50, r), lerp(13, 4, r)],
        [28, 11],
        [10, 10],
        [-10, 9],
      ];
      path(side + "Hand", closedCurve(transformPath(hand, arm.wrist, along), 0.8));
      if (side !== "near") return;
      path(
        "armFold",
        open([
          add(arm.shoulder, { x: -18, y: 34 }),
          lerpPoint(arm.shoulder, arm.elbow, 0.6),
          add(arm.elbow, rotate({ x: -2, y: -14 }, forearm)),
        ]),
      );
      path(
        "cuff",
        limb(
          lerpPoint(arm.elbow, arm.wrist, 0.84),
          lerpPoint(arm.elbow, arm.wrist, 0.89),
          lerpPoint(arm.elbow, arm.wrist, 0.94),
          [20, 20, 19.5],
        ),
      );
    }

    function draw(time) {
      var body = pose(time);
      drawLegs(body);
      drawCoat(body);
      drawHead(body);
      drawArm(body, "far");
      drawArm(body, "near");
      var left = Math.min(body.ball.near.x, body.ball.far.x);
      var right = Math.max(body.ball.near.x, body.ball.far.x);
      ellipse("shadow", { x: (left + right) / 2 - 14, y: 5 }, (right - left) / 2 + 96, 11, 0);
      nodes.shadow.setAttribute(
        "opacity",
        round(0.34 - Math.max(body.feet.near.lift, body.feet.far.lift) * 0.002),
      );
      return body;
    }

    // Subtracts the start of the sub-composition the figure lives in, if any.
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

    var api = {
      cue: cue,
      draw: draw,
      element: group,
      nodes: nodes,
      /** Joints in pixels at `time`, for placing things against the figure and for tests. */
      joints: function (time) {
        var body = pose(time);
        var out = {
          head: toPixels(body.skull),
          headAngle: body.headAngle / DEGREES,
          pelvis: toPixels(body.pelvis),
          nearBall: toPixels(body.ball.near),
          farBall: toPixels(body.ball.far),
          nearPlanted: body.feet.near.planted,
          farPlanted: body.feet.far.planted,
          nearWrist: toPixels(body.arms.near.wrist),
          farWrist: toPixels(body.arms.far.wrist),
          nearMissed: body.arms.near.missed,
          farMissed: body.arms.far.missed,
          hairTip: body.hair(1),
          hem: body.cloth(1),
        };
        ["near", "far"].forEach(function (side) {
          var arm = body.arms[side];
          var angle =
            Math.atan2(arm.wrist.y - arm.elbow.y, arm.wrist.x - arm.elbow.x) - 0.12 * arm.raised;
          out[side + "Fingertip"] = toPixels(
            add(
              arm.wrist,
              rotate({ x: lerp(57, 73, arm.raised), y: lerp(3, -10, arm.raised) }, angle),
            ),
          );
          out[side + "Shoulder"] = toPixels(arm.shoulder);
        });
        return out;
      },
      /** How far the hand can go from the shoulder, in pixels. */
      reach: (UPPER_ARM + FOREARM) * scale,
    };
    var onSeek = function (event) {
      draw(localTime(event.detail.time));
    };
    window.addEventListener("hf-seek", onSeek);
    api.remove = function () {
      window.removeEventListener("hf-seek", onSeek);
      group.remove();
    };
    if (plan === null) plan = planWalks([], startX / scale);
    draw(0);
    return api;
  }

  window.glintFigure = {
    create: create,
    motionPath: motionPath,
    followChain: followChain,
    followOffset: followOffset,
  };
})();
