/*
 * Glintmotion element effects.
 *
 * Puts a stack of effects on any element (text, image, video, SVG, a whole group) from one
 * attribute, and keeps it a pure function of the timeline time:
 *
 *   <h1 data-glint-effects='[{"effect":"glow","color":"#ff5a1f","radius":24}]'>Hello</h1>
 *
 * A parameter changes over time through keyframes, in seconds of the composition it is in:
 *
 *   {"effect":"wave","keyframes":[{"at":0,"amount":40},{"at":1.2,"amount":0,"ease":"power3.out"}]}
 *
 * Effects run in stack order. Nothing accumulates: every frame is computed from its time alone,
 * so playing, seeking and going backwards give the same picture.
 *
 * Script: window.glintEffects.apply(element, stack), .remove(element), .catalog.
 */
(function () {
  if (window.glintEffects) return;

  var SVG = "http://www.w3.org/2000/svg";
  var ATTRIBUTE = "data-glint-effects";

  var n = function (value, min, max, unit, label) {
    return { type: "number", default: value, min: min, max: max, unit: unit || "", label: label };
  };
  var color = function (value, label) {
    return { type: "color", default: value, label: label };
  };
  var AMOUNT = n(1, 0, 1, "", "Amount");
  var SEED = n(1, 0, 999, "", "Seed");
  var SPEED = n(0, 0, 60, "/s", "Changes per second (0 holds still)");

  // ── SVG filter building blocks ────────────────────────────────────────────
  // A filter effect returns primitives: [tag, attributes, children]. `in` defaults to the
  // previous primitive, "SRC" names what the effect receives, and `result` names are local.

  var LUMA = [0.2126, 0.7152, 0.0722];
  var IDENTITY = [1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0];

  function blend(matrix, amount) {
    return matrix.map(function (value, index) {
      return IDENTITY[index] + (value - IDENTITY[index]) * amount;
    });
  }
  function matrix(values, extra) {
    return [
      "feColorMatrix",
      Object.assign({ type: "matrix", values: values.map(round).join(" ") }, extra),
    ];
  }
  function transfer(red, green, blue, extra) {
    return [
      "feComponentTransfer",
      extra || {},
      [
        ["feFuncR", red],
        ["feFuncG", green],
        ["feFuncB", blue],
      ],
    ];
  }
  function table(values) {
    return { type: "table", tableValues: values.map(round).join(" ") };
  }
  function linear(slope, intercept) {
    return { type: "linear", slope: round(slope), intercept: round(intercept) };
  }
  function flood(css, opacity, result) {
    return ["feFlood", { "flood-color": css, "flood-opacity": round(opacity), result: result }];
  }
  function clip(source, mask, result) {
    return ["feComposite", { in: source, in2: mask, operator: "in", result: result }];
  }
  function merge() {
    return [
      "feMerge",
      {},
      Array.prototype.map.call(arguments, function (name) {
        return ["feMergeNode", { in: name }];
      }),
    ];
  }
  function mix(top, bottom, amount) {
    return [
      "feComposite",
      {
        in: top,
        in2: bottom,
        operator: "arithmetic",
        k1: 0,
        k2: round(amount),
        k3: round(1 - amount),
        k4: 0,
      },
    ];
  }
  function noise(frequency, octaves, seed, type, result) {
    return [
      "feTurbulence",
      {
        type: type,
        baseFrequency: frequency,
        numOctaves: octaves,
        seed: seed,
        stitchTiles: "noStitch",
        result: result,
      },
    ];
  }
  function displace(source, map, scale, x, y, result) {
    return [
      "feDisplacementMap",
      {
        in: source,
        in2: map,
        scale: round(scale),
        xChannelSelector: x || "R",
        yChannelSelector: y || "G",
        result: result,
      },
    ];
  }
  function polar(angle, distance) {
    var radians = (angle * Math.PI) / 180;
    return { x: Math.cos(radians) * distance, y: Math.sin(radians) * distance };
  }
  function round(value) {
    return Math.round(value * 1e5) / 1e5;
  }
  function rgb(css) {
    var parsed = window.gsap.utils.splitColor(css);
    return [parsed[0] / 255, parsed[1] / 255, parsed[2] / 255];
  }
  function saturation(amount) {
    var k = 1 - amount;
    return [
      LUMA[0] * k + amount,
      LUMA[1] * k,
      LUMA[2] * k,
      0,
      0,
      LUMA[0] * k,
      LUMA[1] * k + amount,
      LUMA[2] * k,
      0,
      0,
      LUMA[0] * k,
      LUMA[1] * k,
      LUMA[2] * k + amount,
      0,
      0,
      0,
      0,
      0,
      1,
      0,
    ];
  }
  function gray(extra) {
    return matrix(saturation(0), extra);
  }
  /** The random seed of a moving texture: a new one `speed` times a second. */
  function liveSeed(p, time) {
    return Math.round(p.seed) + Math.floor(time * p.speed + 1e-6) * 7;
  }
  /** Maps luminance onto a list of colours. */
  function toneMap(colors, amount) {
    var stops = colors.map(rgb);
    var channel = function (index) {
      return table(
        stops.map(function (stop) {
          return stop[index];
        }),
      );
    };
    return [
      gray({ in: "SRC", result: "luma" }),
      transfer(channel(0), channel(1), channel(2), { in: "luma", result: "toned" }),
      mix("toned", "SRC", amount),
    ];
  }
  /** A finished look: saturation and tint matrix, then one curve per channel. */
  function grade(spec) {
    return {
      group: "grade",
      params: { amount: AMOUNT },
      filter: function (p) {
        return [
          matrix(spec.matrix || IDENTITY, { in: "SRC", result: "graded" }),
          transfer(table(spec.curves[0]), table(spec.curves[1]), table(spec.curves[2]), {
            result: "curved",
          }),
          mix("curved", "SRC", p.amount),
        ];
      },
    };
  }
  function gradeOf(sat, red, green, blue) {
    return grade({ matrix: saturation(sat), curves: [red, green, blue] });
  }

  // ── CSS mask building blocks ──────────────────────────────────────────────

  function px(value) {
    return round(value) + "px";
  }
  function edge(position, feather) {
    return round(position) + "% , transparent " + round(position + feather) + "%";
  }

  var EFFECTS = {
    // Light
    glow: {
      group: "light",
      params: {
        color: color("#ffffff", "Colour"),
        radius: n(20, 0, 200, "px", "Radius"),
        amount: n(1, 0, 4, "", "Strength"),
      },
      filter: function (p) {
        return [
          ["feGaussianBlur", { in: "SRC", stdDeviation: round(p.radius / 2), result: "soft" }],
          matrix([1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, p.amount * 1.6, 0], {
            result: "halo",
          }),
          flood(p.color, 1, "ink"),
          clip("ink", "halo", "tinted"),
          merge("tinted", "SRC"),
        ];
      },
    },
    neon: {
      group: "light",
      params: {
        color: color("#ff3d81", "Colour"),
        radius: n(28, 0, 200, "px", "Radius"),
        amount: AMOUNT,
      },
      filter: function (p) {
        return [
          flood(p.color, p.amount, "ink"),
          ["feMorphology", { in: "SRC", operator: "dilate", radius: 1, result: "thick" }],
          ["feGaussianBlur", { in: "thick", stdDeviation: round(p.radius / 2), result: "far" }],
          ["feGaussianBlur", { in: "thick", stdDeviation: round(p.radius / 7), result: "near" }],
          clip("ink", "far", "farInk"),
          clip("ink", "near", "nearInk"),
          merge("farInk", "farInk", "nearInk", "nearInk", "SRC"),
        ];
      },
    },
    bloom: {
      group: "light",
      params: {
        threshold: n(0.6, 0, 1, "", "Threshold"),
        radius: n(30, 0, 200, "px", "Radius"),
        amount: n(0.8, 0, 2, "", "Strength"),
      },
      filter: function (p) {
        var slope = 1 / Math.max(0.05, 1 - p.threshold);
        var cut = linear(slope, -p.threshold * slope);
        return [
          transfer(cut, cut, cut, { in: "SRC", result: "bright" }),
          ["feGaussianBlur", { in: "bright", stdDeviation: round(p.radius / 2), result: "spread" }],
          [
            "feComposite",
            {
              in: "spread",
              in2: "SRC",
              operator: "arithmetic",
              k1: 0,
              k2: round(p.amount),
              k3: 1,
              k4: 0,
            },
          ],
        ];
      },
    },
    "drop-shadow": {
      group: "light",
      params: {
        color: color("#000000", "Colour"),
        opacity: n(0.35, 0, 1, "", "Opacity"),
        radius: n(24, 0, 200, "px", "Softness"),
        distance: n(16, 0, 400, "px", "Distance"),
        angle: n(90, 0, 360, "deg", "Angle"),
      },
      filter: function (p) {
        var offset = polar(p.angle, p.distance);
        return [
          ["feGaussianBlur", { in: "SRC", stdDeviation: round(p.radius / 2), result: "soft" }],
          ["feOffset", { in: "soft", dx: round(offset.x), dy: round(offset.y), result: "moved" }],
          flood(p.color, p.opacity, "ink"),
          clip("ink", "moved", "shadow"),
          merge("shadow", "SRC"),
        ];
      },
    },
    "long-shadow": {
      group: "light",
      params: {
        color: color("#000000", "Colour"),
        opacity: n(0.25, 0, 1, "", "Opacity"),
        distance: n(60, 0, 256, "px", "Length"),
        angle: n(45, 0, 360, "deg", "Angle"),
      },
      filter: function (p) {
        // Doubling: each step lays the trail so far over a copy of itself, twice as far.
        var steps = 7;
        var unit = p.distance / Math.pow(2, steps);
        var out = [["feOffset", { in: "SRC", dx: 0, dy: 0, result: "trail0" }]];
        for (var i = 0; i < steps; i += 1) {
          var offset = polar(p.angle, unit * Math.pow(2, i));
          out.push([
            "feOffset",
            { in: "trail" + i, dx: round(offset.x), dy: round(offset.y), result: "copy" + i },
          ]);
          var pair = merge("copy" + i, "trail" + i);
          pair[1] = { result: "trail" + (i + 1) };
          out.push(pair);
        }
        out.push(
          flood(p.color, p.opacity, "ink"),
          clip("ink", "trail" + steps, "shadow"),
          merge("shadow", "SRC"),
        );
        return out;
      },
    },
    "inner-shadow": {
      group: "light",
      params: {
        color: color("#000000", "Colour"),
        opacity: n(0.5, 0, 1, "", "Opacity"),
        radius: n(16, 0, 200, "px", "Softness"),
        distance: n(6, 0, 200, "px", "Distance"),
        angle: n(90, 0, 360, "deg", "Angle"),
      },
      filter: function (p) {
        var offset = polar(p.angle, p.distance);
        return [
          flood(p.color, p.opacity, "ink"),
          ["feComposite", { in: "ink", in2: "SRC", operator: "out", result: "outside" }],
          ["feGaussianBlur", { in: "outside", stdDeviation: round(p.radius / 2), result: "soft" }],
          ["feOffset", { in: "soft", dx: round(offset.x), dy: round(offset.y), result: "moved" }],
          ["feComposite", { in: "moved", in2: "SRC", operator: "atop" }],
        ];
      },
    },
    outline: {
      group: "light",
      params: { color: color("#111111", "Colour"), width: n(4, 0, 40, "px", "Width") },
      filter: function (p) {
        return [
          [
            "feMorphology",
            { in: "SRC", operator: "dilate", radius: round(p.width), result: "thick" },
          ],
          flood(p.color, p.width > 0 ? 1 : 0, "ink"),
          clip("ink", "thick", "line"),
          merge("line", "SRC"),
        ];
      },
    },
    bevel: {
      group: "light",
      params: {
        depth: n(4, 0, 20, "", "Depth"),
        radius: n(3, 0.1, 30, "px", "Softness"),
        angle: n(225, 0, 360, "deg", "Light angle"),
        amount: n(0.7, 0, 1, "", "Strength"),
      },
      filter: function (p) {
        return [
          [
            "feGaussianBlur",
            { in: "SourceAlphaLocal", stdDeviation: round(p.radius), result: "bump" },
          ],
          [
            "feSpecularLighting",
            {
              in: "bump",
              surfaceScale: round(p.depth),
              specularConstant: round(p.amount),
              specularExponent: 18,
              "lighting-color": "#ffffff",
              result: "shine",
            },
            [["feDistantLight", { azimuth: round(p.angle), elevation: 40 }]],
          ],
          clip("shine", "SRC", "lit"),
          merge("SRC", "lit"),
        ];
      },
    },

    // Colour
    brightness: {
      group: "colour",
      params: { amount: n(1.2, 0, 4, "x", "Brightness") },
      css: function (p) {
        return { filter: "brightness(" + round(p.amount) + ")" };
      },
    },
    contrast: {
      group: "colour",
      params: { amount: n(1.2, 0, 4, "x", "Contrast") },
      css: function (p) {
        return { filter: "contrast(" + round(p.amount) + ")" };
      },
    },
    saturate: {
      group: "colour",
      params: { amount: n(1.4, 0, 4, "x", "Saturation") },
      css: function (p) {
        return { filter: "saturate(" + round(p.amount) + ")" };
      },
    },
    grayscale: {
      group: "colour",
      params: { amount: AMOUNT },
      css: function (p) {
        return { filter: "grayscale(" + round(p.amount) + ")" };
      },
    },
    sepia: {
      group: "colour",
      params: { amount: AMOUNT },
      css: function (p) {
        return { filter: "sepia(" + round(p.amount) + ")" };
      },
    },
    invert: {
      group: "colour",
      params: { amount: AMOUNT },
      css: function (p) {
        return { filter: "invert(" + round(p.amount) + ")" };
      },
    },
    "hue-shift": {
      group: "colour",
      params: { angle: n(90, -360, 360, "deg", "Angle") },
      css: function (p) {
        return { filter: "hue-rotate(" + round(p.angle) + "deg)" };
      },
    },
    exposure: {
      group: "colour",
      params: { stops: n(0.5, -4, 4, "EV", "Stops") },
      filter: function (p) {
        var gain = Math.pow(2, p.stops);
        return [
          matrix([gain, 0, 0, 0, 0, 0, gain, 0, 0, 0, 0, 0, gain, 0, 0, 0, 0, 0, 1, 0], {
            in: "SRC",
            "color-interpolation-filters": "linearRGB",
          }),
        ];
      },
    },
    gamma: {
      group: "colour",
      params: { gamma: n(1.2, 0.2, 4, "", "Gamma") },
      filter: function (p) {
        var curve = {
          type: "gamma",
          amplitude: 1,
          exponent: round(1 / Math.max(0.05, p.gamma)),
          offset: 0,
        };
        return [transfer(curve, curve, curve, { in: "SRC" })];
      },
    },
    temperature: {
      group: "colour",
      params: { warmth: n(0.4, -1, 1, "", "Warmth"), tint: n(0, -1, 1, "", "Green to magenta") },
      filter: function (p) {
        var w = p.warmth * 0.22;
        var t = p.tint * 0.14;
        return [
          matrix(
            [
              1 + w + t / 2,
              0,
              0,
              0,
              0,
              0,
              1 - t,
              0,
              0,
              0,
              0,
              0,
              1 - w + t / 2,
              0,
              0,
              0,
              0,
              0,
              1,
              0,
            ],
            { in: "SRC" },
          ),
        ];
      },
    },
    "color-fill": {
      group: "colour",
      params: { color: color("#ff5a1f", "Colour"), amount: AMOUNT },
      filter: function (p) {
        return [
          flood(p.color, 1, "ink"),
          clip("ink", "SRC", "filled"),
          mix("filled", "SRC", p.amount),
        ];
      },
    },
    duotone: {
      group: "colour",
      params: {
        shadows: color("#1b1464", "Shadows"),
        highlights: color("#ffd9a0", "Highlights"),
        amount: AMOUNT,
      },
      filter: function (p) {
        return toneMap([p.shadows, p.highlights], p.amount);
      },
    },
    tritone: {
      group: "colour",
      params: {
        shadows: color("#10131f", "Shadows"),
        midtones: color("#c2452d", "Midtones"),
        highlights: color("#fff1d6", "Highlights"),
        amount: AMOUNT,
      },
      filter: function (p) {
        return toneMap([p.shadows, p.midtones, p.highlights], p.amount);
      },
    },
    posterize: {
      group: "colour",
      params: { levels: n(5, 2, 16, "", "Levels") },
      filter: function (p) {
        var levels = Math.max(2, Math.round(p.levels));
        var steps = [];
        for (var i = 0; i < levels; i += 1) steps.push(round(i / (levels - 1)));
        var curve = { type: "discrete", tableValues: steps.join(" ") };
        return [transfer(curve, curve, curve, { in: "SRC" })];
      },
    },
    threshold: {
      group: "colour",
      params: { level: n(0.5, 0, 1, "", "Level"), softness: n(0.02, 0.001, 0.5, "", "Softness") },
      filter: function (p) {
        var slope = 1 / Math.max(0.002, p.softness * 2);
        var curve = linear(slope, 0.5 - p.level * slope);
        return [gray({ in: "SRC" }), transfer(curve, curve, curve)];
      },
    },
    solarize: {
      group: "colour",
      params: { amount: AMOUNT },
      filter: function (p) {
        var curve = table([0, 0.7, 1, 0.7, 0]);
        return [
          transfer(curve, curve, curve, { in: "SRC", result: "solar" }),
          mix("solar", "SRC", p.amount),
        ];
      },
    },
    "channel-swap": {
      group: "colour",
      params: { amount: AMOUNT },
      filter: function (p) {
        return [
          matrix(blend([0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0], p.amount), {
            in: "SRC",
          }),
        ];
      },
    },
    "luma-key": {
      group: "colour",
      params: { level: n(0.1, 0, 1, "", "Level"), softness: n(0.1, 0.01, 1, "", "Softness") },
      filter: function (p) {
        var gain = 1 / Math.max(0.01, p.softness);
        return [
          matrix(
            [
              1,
              0,
              0,
              0,
              0,
              0,
              1,
              0,
              0,
              0,
              0,
              0,
              1,
              0,
              0,
              LUMA[0] * gain,
              LUMA[1] * gain,
              LUMA[2] * gain,
              0,
              -p.level * gain,
            ],
            { in: "SRC", result: "key" },
          ),
          ["feComposite", { in: "SRC", in2: "key", operator: "in" }],
        ];
      },
    },

    // Finished looks
    "grade-film": gradeOf(
      0.88,
      [0.05, 0.27, 0.53, 0.79, 0.97],
      [0.04, 0.25, 0.51, 0.77, 0.95],
      [0.07, 0.27, 0.49, 0.72, 0.9],
    ),
    "grade-teal-orange": gradeOf(
      1.12,
      [0, 0.2, 0.54, 0.84, 1],
      [0.03, 0.25, 0.5, 0.76, 0.97],
      [0.09, 0.32, 0.49, 0.67, 0.88],
    ),
    "grade-gallery": gradeOf(
      0.94,
      [0.03, 0.28, 0.55, 0.81, 1],
      [0.03, 0.27, 0.54, 0.8, 0.985],
      [0.03, 0.26, 0.52, 0.77, 0.955],
    ),
    "grade-golden-hour": gradeOf(
      1.08,
      [0.04, 0.31, 0.61, 0.87, 1],
      [0.02, 0.25, 0.52, 0.78, 0.96],
      [0.02, 0.19, 0.41, 0.64, 0.84],
    ),
    "grade-moonlight": gradeOf(
      0.55,
      [0, 0.14, 0.34, 0.6, 0.86],
      [0.01, 0.18, 0.4, 0.67, 0.92],
      [0.06, 0.29, 0.54, 0.8, 1],
    ),
    "grade-bleach": gradeOf(
      0.35,
      [0, 0.16, 0.52, 0.88, 1],
      [0, 0.16, 0.52, 0.88, 1],
      [0, 0.17, 0.52, 0.87, 0.99],
    ),
    "grade-matte": gradeOf(
      0.82,
      [0.12, 0.31, 0.53, 0.74, 0.91],
      [0.12, 0.31, 0.53, 0.74, 0.91],
      [0.14, 0.33, 0.54, 0.74, 0.9],
    ),
    "grade-noir": gradeOf(
      0,
      [0, 0.11, 0.47, 0.87, 1],
      [0, 0.11, 0.47, 0.87, 1],
      [0, 0.11, 0.47, 0.87, 1],
    ),
    "grade-pastel": gradeOf(
      0.72,
      [0.16, 0.42, 0.65, 0.85, 1],
      [0.15, 0.4, 0.63, 0.83, 0.98],
      [0.18, 0.43, 0.66, 0.85, 1],
    ),
    "grade-vivid": gradeOf(
      1.45,
      [0, 0.21, 0.52, 0.81, 1],
      [0, 0.21, 0.52, 0.81, 1],
      [0, 0.21, 0.52, 0.81, 1],
    ),
    "grade-forest": gradeOf(
      0.84,
      [0.02, 0.21, 0.46, 0.75, 0.95],
      [0.04, 0.28, 0.54, 0.79, 0.97],
      [0.04, 0.23, 0.43, 0.66, 0.86],
    ),
    "grade-rose": gradeOf(
      0.9,
      [0.07, 0.33, 0.6, 0.84, 1],
      [0.03, 0.24, 0.49, 0.75, 0.95],
      [0.06, 0.28, 0.53, 0.78, 0.97],
    ),

    // Blur and focus
    blur: {
      group: "blur",
      params: { radius: n(12, 0, 200, "px", "Radius") },
      css: function (p) {
        return { filter: "blur(" + px(p.radius) + ")" };
      },
    },
    "blur-x": {
      group: "blur",
      params: { radius: n(24, 0, 200, "px", "Radius") },
      filter: function (p) {
        return [["feGaussianBlur", { in: "SRC", stdDeviation: round(p.radius) + " 0" }]];
      },
    },
    "blur-y": {
      group: "blur",
      params: { radius: n(24, 0, 200, "px", "Radius") },
      filter: function (p) {
        return [["feGaussianBlur", { in: "SRC", stdDeviation: "0 " + round(p.radius) }]];
      },
    },
    "soft-focus": {
      group: "blur",
      params: { radius: n(14, 0, 100, "px", "Radius"), amount: n(0.5, 0, 1, "", "Strength") },
      filter: function (p) {
        return [
          ["feGaussianBlur", { in: "SRC", stdDeviation: round(p.radius), result: "soft" }],
          ["feBlend", { in: "soft", in2: "SRC", mode: "screen", result: "dream" }],
          mix("dream", "SRC", p.amount),
        ];
      },
    },
    sharpen: {
      group: "blur",
      params: { amount: n(0.6, 0, 3, "", "Strength") },
      filter: function (p) {
        var k = round(-p.amount);
        return [
          [
            "feConvolveMatrix",
            {
              in: "SRC",
              order: 3,
              kernelMatrix: [0, k, 0, k, round(1 + 4 * p.amount), k, 0, k, 0].join(" "),
              divisor: 1,
              edgeMode: "duplicate",
              preserveAlpha: "true",
            },
          ],
        ];
      },
    },
    "edge-detect": {
      group: "blur",
      params: { amount: AMOUNT },
      filter: function (p) {
        return [
          [
            "feConvolveMatrix",
            {
              in: "SRC",
              order: 3,
              kernelMatrix: "-1 -1 -1 -1 8 -1 -1 -1 -1",
              divisor: 1,
              edgeMode: "duplicate",
              preserveAlpha: "true",
              result: "edges",
            },
          ],
          mix("edges", "SRC", p.amount),
        ];
      },
    },
    emboss: {
      group: "blur",
      params: { amount: AMOUNT },
      filter: function (p) {
        return [
          [
            "feConvolveMatrix",
            {
              in: "SRC",
              order: 3,
              kernelMatrix: "-2 -1 0 -1 1 1 0 1 2",
              divisor: 1,
              edgeMode: "duplicate",
              preserveAlpha: "true",
              result: "relief",
            },
          ],
          mix("relief", "SRC", p.amount),
        ];
      },
    },

    // Distortion
    "rgb-split": {
      group: "distort",
      params: { distance: n(8, 0, 120, "px", "Distance"), angle: n(0, 0, 360, "deg", "Angle") },
      filter: function (p) {
        var offset = polar(p.angle, p.distance);
        var only = function (channel) {
          return [0, 1, 2]
            .map(function (row) {
              return [0, 1, 2, 3, 4].map(function (column) {
                return row === channel && column === channel ? 1 : 0;
              });
            })
            .concat([[channel === 0 ? 1 : 0, channel === 1 ? 1 : 0, channel === 2 ? 1 : 0, 0, 0]])
            .flat();
        };
        // Alpha stays the source's on each plate, so dark text keeps its colour where plates overlap.
        var plate = function (channel) {
          var values = only(channel);
          values[15] = values[16] = values[17] = 0;
          values[18] = 1;
          return values;
        };
        return [
          matrix(plate(0), { in: "SRC", result: "red" }),
          ["feOffset", { in: "red", dx: round(offset.x), dy: round(offset.y), result: "redMoved" }],
          matrix(plate(1), { in: "SRC", result: "green" }),
          matrix(plate(2), { in: "SRC", result: "blue" }),
          [
            "feOffset",
            { in: "blue", dx: round(-offset.x), dy: round(-offset.y), result: "blueMoved" },
          ],
          ["feBlend", { in: "redMoved", in2: "green", mode: "screen", result: "redGreen" }],
          ["feBlend", { in: "redGreen", in2: "blueMoved", mode: "screen" }],
        ];
      },
    },
    wave: {
      group: "distort",
      params: {
        amount: n(24, 0, 300, "px", "Height"),
        scale: n(120, 10, 1000, "px", "Length"),
        seed: SEED,
        speed: SPEED,
      },
      filter: function (p, time) {
        return [
          noise("0.00001 " + round(1 / p.scale), 1, liveSeed(p, time), "fractalNoise", "map"),
          displace("SRC", "map", p.amount, "R", "A"),
        ];
      },
    },
    liquid: {
      group: "distort",
      params: {
        amount: n(40, 0, 400, "px", "Amount"),
        scale: n(160, 10, 1000, "px", "Size"),
        seed: SEED,
        speed: SPEED,
      },
      filter: function (p, time) {
        return [
          noise(round(1 / p.scale), 2, liveSeed(p, time), "fractalNoise", "map"),
          displace("SRC", "map", p.amount),
        ];
      },
    },
    "rough-edges": {
      group: "distort",
      params: {
        amount: n(6, 0, 60, "px", "Amount"),
        scale: n(24, 4, 300, "px", "Size"),
        seed: SEED,
        speed: SPEED,
      },
      filter: function (p, time) {
        return [
          noise(round(1 / p.scale), 3, liveSeed(p, time), "fractalNoise", "map"),
          displace("SRC", "map", p.amount),
        ];
      },
    },
    "hand-drawn": {
      group: "distort",
      params: {
        amount: n(5, 0, 40, "px", "Amount"),
        scale: n(60, 4, 300, "px", "Size"),
        seed: SEED,
        speed: n(8, 0, 60, "/s", "Redraws per second"),
      },
      filter: function (p, time) {
        return [
          noise(round(1 / p.scale), 2, liveSeed(p, time), "turbulence", "map"),
          displace("SRC", "map", p.amount),
        ];
      },
    },
    glitch: {
      group: "distort",
      params: {
        amount: n(40, 0, 300, "px", "Shift"),
        scale: n(40, 6, 400, "px", "Slice height"),
        split: n(6, 0, 60, "px", "Colour split"),
        seed: SEED,
        speed: n(12, 0, 60, "/s", "Changes per second"),
      },
      filter: function (p, time) {
        var steps = { type: "discrete", tableValues: "0.5 0.5 0.1 0.5 0.9 0.5 0.5" };
        return [
          noise("0.00001 " + round(1 / p.scale), 1, liveSeed(p, time), "fractalNoise", "bands"),
          transfer(steps, steps, steps, { in: "bands", result: "cuts" }),
          matrix([1, 0, 0, 0, 0, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], {
            in: "cuts",
            result: "map",
          }),
          displace("SRC", "map", p.amount, "R", "G", "torn"),
        ].concat(
          EFFECTS["rgb-split"].filter({ distance: p.split, angle: 0 }).map(function (primitive) {
            return primitive[1].in === "SRC"
              ? [primitive[0], Object.assign({}, primitive[1], { in: "torn" }), primitive[2]]
              : primitive;
          }),
        );
      },
    },
    thicken: {
      group: "distort",
      params: { width: n(3, 0, 40, "px", "Width") },
      filter: function (p) {
        return [["feMorphology", { in: "SRC", operator: "dilate", radius: round(p.width) }]];
      },
      zero: "width",
    },
    thin: {
      group: "distort",
      params: { width: n(2, 0, 40, "px", "Width") },
      filter: function (p) {
        return [["feMorphology", { in: "SRC", operator: "erode", radius: round(p.width) }]];
      },
      zero: "width",
    },
    gooey: {
      group: "distort",
      params: { radius: n(12, 0, 60, "px", "Radius") },
      filter: function (p) {
        return [
          ["feGaussianBlur", { in: "SRC", stdDeviation: round(p.radius), result: "soft" }],
          matrix([1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 20, -9], {
            in: "soft",
            result: "goo",
          }),
          merge("goo", "SRC"),
        ];
      },
    },

    // Texture
    grain: {
      group: "texture",
      params: {
        amount: n(0.18, 0, 1, "", "Strength"),
        scale: n(1.4, 0.5, 20, "px", "Size"),
        seed: SEED,
        speed: n(24, 0, 60, "/s", "Changes per second"),
      },
      filter: function (p, time) {
        return [
          noise(round(1 / p.scale), 2, liveSeed(p, time), "fractalNoise", "raw"),
          matrix(
            [0.6, 0.6, 0.6, 0, -0.4, 0.6, 0.6, 0.6, 0, -0.4, 0.6, 0.6, 0.6, 0, -0.4, 0, 0, 0, 0, 1],
            { in: "raw", result: "grey" },
          ),
          [
            "feComposite",
            {
              in: "SRC",
              in2: "grey",
              operator: "arithmetic",
              k1: 0,
              k2: 1,
              k3: round(p.amount),
              k4: round(-p.amount / 2),
              result: "grainy",
            },
          ],
          clip("grainy", "SRC"),
        ];
      },
    },
    paper: {
      group: "texture",
      params: {
        amount: n(0.5, 0, 1, "", "Strength"),
        scale: n(40, 4, 300, "px", "Size"),
        seed: SEED,
      },
      filter: function (p) {
        return [
          noise(round(1 / p.scale), 5, Math.round(p.seed), "fractalNoise", "fibres"),
          [
            "feDiffuseLighting",
            { in: "fibres", surfaceScale: 2, "lighting-color": "#ffffff", result: "lit" },
            [["feDistantLight", { azimuth: 45, elevation: 60 }]],
          ],
          ["feBlend", { in: "lit", in2: "SRC", mode: "multiply", result: "pressed" }],
          clip("pressed", "SRC", "kept"),
          mix("kept", "SRC", p.amount),
        ];
      },
    },
    "worn-print": {
      group: "texture",
      params: { amount: n(0.4, 0, 1, "", "Wear"), scale: n(10, 1, 200, "px", "Size"), seed: SEED },
      filter: function (p) {
        return dissolveBy(p.amount * 0.7, p.scale, 3, Math.round(p.seed), 9);
      },
    },
    scanlines: {
      group: "texture",
      params: { amount: n(0.4, 0, 1, "", "Strength"), size: n(4, 2, 40, "px", "Spacing") },
      css: function (p) {
        return {
          mask:
            "repeating-linear-gradient(0deg, #000 0 " +
            px(p.size / 2) +
            ", rgba(0,0,0," +
            round(1 - p.amount) +
            ") " +
            px(p.size / 2) +
            " " +
            px(p.size) +
            ")",
        };
      },
    },
    "dot-screen": {
      group: "texture",
      params: { size: n(12, 3, 80, "px", "Spacing"), fill: n(0.75, 0, 1.5, "", "Dot size") },
      css: function (p) {
        return {
          mask:
            "radial-gradient(circle at center, #000 " +
            px((p.size / 2) * p.fill) +
            ", transparent " +
            px((p.size / 2) * p.fill + 1) +
            ")",
          size: px(p.size) + " " + px(p.size),
        };
      },
    },

    // Reveals: `progress` 0 hides the element, 1 shows it whole
    dissolve: {
      group: "reveal",
      params: {
        progress: n(1, 0, 1, "", "Progress"),
        scale: n(40, 1, 400, "px", "Size"),
        seed: SEED,
      },
      filter: function (p) {
        return dissolveBy(1 - p.progress, p.scale, 3, Math.round(p.seed), 14);
      },
    },
    "linear-wipe": {
      group: "reveal",
      params: {
        progress: n(1, 0, 1, "", "Progress"),
        angle: n(90, 0, 360, "deg", "Direction"),
        feather: n(8, 0, 100, "%", "Feather"),
      },
      css: function (p) {
        return {
          mask:
            "linear-gradient(" +
            round(p.angle) +
            "deg, #000 " +
            edge(p.progress * (100 + p.feather) - p.feather, p.feather) +
            ")",
        };
      },
    },
    iris: {
      group: "reveal",
      params: {
        progress: n(1, 0, 1, "", "Progress"),
        feather: n(4, 0, 100, "%", "Feather"),
        x: n(50, 0, 100, "%", "Centre X"),
        y: n(50, 0, 100, "%", "Centre Y"),
      },
      css: function (p) {
        return {
          mask:
            "radial-gradient(circle farthest-corner at " +
            round(p.x) +
            "% " +
            round(p.y) +
            "%, #000 " +
            edge(p.progress * (100 + p.feather) - p.feather, p.feather) +
            ")",
        };
      },
    },
    "clock-wipe": {
      group: "reveal",
      params: { progress: n(1, 0, 1, "", "Progress"), angle: n(0, 0, 360, "deg", "Start angle") },
      css: function (p) {
        return {
          mask:
            p.progress >= 1
              ? "linear-gradient(#000, #000)"
              : "conic-gradient(from " +
                round(p.angle) +
                "deg, #000 " +
                round(p.progress * 360) +
                "deg, transparent 0)",
        };
      },
    },
    blinds: {
      group: "reveal",
      params: {
        progress: n(1, 0, 1, "", "Progress"),
        count: n(10, 1, 60, "", "Slats"),
        angle: n(90, 0, 360, "deg", "Direction"),
      },
      css: function (p) {
        var step = 100 / Math.max(1, Math.round(p.count));
        return {
          mask:
            "repeating-linear-gradient(" +
            round(p.angle) +
            "deg, #000 0 " +
            round(step * p.progress) +
            "%, transparent " +
            round(step * p.progress) +
            "% " +
            round(step) +
            "%)",
        };
      },
    },
    "fade-edges": {
      group: "reveal",
      params: { size: n(12, 0, 50, "%", "Width"), angle: n(90, 0, 360, "deg", "Direction") },
      css: function (p) {
        return {
          mask:
            "linear-gradient(" +
            round(p.angle) +
            "deg, transparent, #000 " +
            round(p.size) +
            "%, #000 " +
            round(100 - p.size) +
            "%, transparent)",
        };
      },
    },
    spotlight: {
      group: "reveal",
      params: {
        radius: n(30, 0, 150, "%", "Radius"),
        feather: n(30, 0, 100, "%", "Feather"),
        x: n(50, 0, 100, "%", "Centre X"),
        y: n(50, 0, 100, "%", "Centre Y"),
        dim: n(0.2, 0, 1, "", "Outside opacity"),
      },
      css: function (p) {
        return {
          mask:
            "radial-gradient(circle at " +
            round(p.x) +
            "% " +
            round(p.y) +
            "%, #000 " +
            round(p.radius) +
            "%, rgba(0,0,0," +
            round(p.dim) +
            ") " +
            round(p.radius + p.feather) +
            "%)",
        };
      },
    },
  };

  /** Cuts the source with noise: `missing` 0 keeps everything, 1 removes everything. */
  function dissolveBy(missing, scale, octaves, seed, hardness) {
    // Noise stays within 0.2 and 0.8, so the cut travels just past both ends of that range.
    var margin = 0.5 / hardness;
    var cut = missing <= 0 ? -1 : missing >= 1 ? 2 : 0.2 - margin + missing * (0.6 + 2 * margin);
    return [
      noise(round(1 / scale), octaves, seed, "fractalNoise", "raw"),
      matrix(
        [
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          hardness,
          round(0.5 - hardness * cut),
        ],
        { in: "raw", result: "holes" },
      ),
      ["feComposite", { in: "SRC", in2: "holes", operator: "in" }],
    ];
  }

  // ── Validation ────────────────────────────────────────────────────────────

  function fail(message) {
    throw new Error("[glint-effects] " + message);
  }

  function checkValue(name, key, spec, value) {
    if (spec.type === "color") {
      if (typeof value !== "string" || !CSS.supports("color", value))
        fail(name + "." + key + " must be a CSS colour, got " + JSON.stringify(value));
      return value;
    }
    if (typeof value !== "number" || !isFinite(value))
      fail(name + "." + key + " must be a number, got " + JSON.stringify(value));
    if (value < spec.min || value > spec.max)
      fail(
        name + "." + key + " must be between " + spec.min + " and " + spec.max + ", got " + value,
      );
    return value;
  }

  function checkEntry(entry) {
    var name = entry && entry.effect;
    if (!Object.prototype.hasOwnProperty.call(EFFECTS, name))
      fail("unknown effect " + JSON.stringify(name));
    var effect = EFFECTS[name];
    var base = {};
    Object.keys(effect.params).forEach(function (key) {
      base[key] =
        entry[key] === undefined
          ? effect.params[key].default
          : checkValue(name, key, effect.params[key], entry[key]);
    });
    Object.keys(entry).forEach(function (key) {
      if (key !== "effect" && key !== "keyframes" && !effect.params[key])
        fail(
          name +
            " has no parameter " +
            JSON.stringify(key) +
            "; it takes " +
            Object.keys(effect.params).join(", "),
        );
    });
    var last = -Infinity;
    var keyframes = (entry.keyframes || []).map(function (keyframe) {
      if (typeof keyframe.at !== "number" || !(keyframe.at >= last))
        fail(name + " keyframes need increasing `at` times in seconds");
      last = keyframe.at;
      var values = {};
      Object.keys(keyframe).forEach(function (key) {
        if (key === "at" || key === "ease") return;
        if (!effect.params[key]) fail(name + " has no parameter " + JSON.stringify(key));
        values[key] = checkValue(name, key, effect.params[key], keyframe[key]);
      });
      var ease = window.gsap.parseEase(keyframe.ease || "power2.inOut");
      if (typeof ease !== "function")
        fail(name + ": unknown ease " + JSON.stringify(keyframe.ease));
      return { at: keyframe.at, values: values, ease: ease };
    });
    return { name: name, effect: effect, base: base, keyframes: keyframes };
  }

  /** The parameters at `time`: each one runs between the keyframes that name it. */
  function valuesAt(entry, time) {
    var out = {};
    Object.keys(entry.base).forEach(function (key) {
      var before = null;
      var after = null;
      entry.keyframes.forEach(function (keyframe) {
        if (!(key in keyframe.values)) return;
        if (keyframe.at <= time) before = keyframe;
        else if (!after) after = keyframe;
      });
      if (!before && !after) out[key] = entry.base[key];
      else if (!before) out[key] = after.values[key];
      else if (!after) out[key] = before.values[key];
      else {
        var progress = after.ease((time - before.at) / (after.at - before.at));
        out[key] = window.gsap.utils.interpolate(before.values[key], after.values[key], progress);
        var spec = entry.effect.params[key];
        if (spec.type === "number") out[key] = Math.min(spec.max, Math.max(spec.min, out[key]));
      }
    });
    return out;
  }

  // ── Rendering ─────────────────────────────────────────────────────────────

  var counter = 0;
  var attached = new Map();
  var currentTime = 0;
  var defs = null;

  function defsRoot() {
    if (defs && defs.isConnected) return defs;
    var svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("data-layout-ignore", "");
    svg.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none";
    defs = document.createElementNS(SVG, "defs");
    svg.appendChild(defs);
    (document.body || document.documentElement).appendChild(svg);
    return defs;
  }

  function writeAttributes(node, attributes) {
    Object.keys(attributes).forEach(function (key) {
      var value = attributes[key];
      if (value === undefined) return;
      if (value === "SRC") value = "SourceGraphic";
      if (value === "SourceAlphaLocal") value = "SourceAlpha";
      if (node.getAttribute(key) !== String(value)) node.setAttribute(key, String(value));
    });
  }

  /** Writes primitives into `parent`, reusing its nodes when the structure is unchanged. */
  function writeNodes(parent, specs) {
    specs.forEach(function (spec, index) {
      var node = parent.children[index];
      if (!node || node.tagName !== spec[0]) {
        var fresh = document.createElementNS(SVG, spec[0]);
        if (node) parent.replaceChild(fresh, node);
        else parent.appendChild(fresh);
        node = fresh;
      }
      writeAttributes(node, spec[1]);
      if (spec[2]) writeNodes(node, spec[2]);
    });
    while (parent.children.length > specs.length) parent.lastElementChild.remove();
  }

  function filterNode(record, index) {
    if (record.filters[index]) return record.filters[index];
    var node = document.createElementNS(SVG, "filter");
    node.id = "glint-fx-" + record.id + "-" + index;
    // Room for glows and shadows outside the element's own box.
    writeAttributes(node, {
      x: "-50%",
      y: "-50%",
      width: "200%",
      height: "200%",
      "color-interpolation-filters": "sRGB",
    });
    defsRoot().appendChild(node);
    record.filters[index] = node;
    return node;
  }

  function render(record, time) {
    var filters = [];
    var masks = [];
    var sizes = [];
    record.stack.forEach(function (entry, index) {
      var values = valuesAt(entry, time);
      // feMorphology with radius 0 is defined as "no output" by some engines.
      if (entry.effect.zero && values[entry.effect.zero] <= 0) return;
      if (entry.effect.filter) {
        var node = filterNode(record, index);
        writeNodes(node, entry.effect.filter(values, time));
        filters.push("url(#" + node.id + ")");
        return;
      }
      var css = entry.effect.css(values);
      if (css.filter) filters.push(css.filter);
      if (css.mask) {
        masks.push(css.mask);
        sizes.push(css.size || "100% 100%");
      }
    });
    var style = record.element.style;
    style.filter = [record.authored.filter].concat(filters).filter(Boolean).join(" ");
    if (masks.length) {
      style.maskImage = masks.join(", ");
      style.maskSize = sizes.join(", ");
      style.maskComposite = "intersect";
    }
  }

  /** When the sub-composition holding `element` starts, so that its times are its own. */
  function compositionStart(element) {
    var start = 0;
    for (
      var at = element.closest("[data-composition-id]");
      at;
      at = at.parentElement && at.parentElement.closest("[data-composition-id]")
    )
      start += Number(at.getAttribute("data-start")) || 0;
    return start;
  }

  function apply(target, stack) {
    var element = typeof target === "string" ? document.querySelector(target) : target;
    if (!(element instanceof Element)) fail("no element for " + JSON.stringify(target));
    if (!window.gsap) fail("load GSAP before element-effects.js");
    if (!Array.isArray(stack)) fail("the stack must be an array of effects");
    var entries = stack.map(checkEntry);
    remove(element);
    counter += 1;
    var record = {
      id: counter,
      element: element,
      stack: entries,
      filters: [],
      authored: {
        filter: element.style.filter,
        maskImage: element.style.maskImage,
        maskSize: element.style.maskSize,
        maskComposite: element.style.maskComposite,
      },
    };
    record.start = compositionStart(element);
    attached.set(element, record);
    render(record, currentTime - record.start);
  }

  function remove(element) {
    var record = attached.get(element);
    if (!record) return;
    record.filters.forEach(function (node) {
      if (node) node.remove();
    });
    Object.assign(element.style, record.authored);
    attached.delete(element);
  }

  function seek(time) {
    currentTime = time;
    attached.forEach(function (record) {
      render(record, time - record.start);
    });
  }

  function scan(root) {
    root.querySelectorAll("[" + ATTRIBUTE + "]").forEach(function (element) {
      var source = element.getAttribute(ATTRIBUTE);
      var known = attached.get(element);
      if (known && known.source === source) return;
      var stack;
      try {
        stack = JSON.parse(source);
      } catch (error) {
        fail(
          "the attribute on " +
            (element.id ? "#" + element.id : element.tagName) +
            " is not valid JSON: " +
            error.message,
        );
      }
      apply(element, stack);
      attached.get(element).source = source;
    });
  }

  var catalog = Object.keys(EFFECTS).map(function (name) {
    return { name: name, group: EFFECTS[name].group, params: EFFECTS[name].params };
  });
  window.glintEffects = { apply: apply, remove: remove, seek: seek, scan: scan, catalog: catalog };

  // The engine announces every frame, in the studio preview and in the render alike.
  window.addEventListener("hf-seek", function (event) {
    scan(document);
    seek(event.detail.time);
  });
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", function () {
      scan(document);
    });
  else scan(document);
})();
