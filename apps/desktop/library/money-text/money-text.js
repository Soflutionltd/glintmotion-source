/*
 * Glintmotion money text.
 *
 * Writes amounts the way their country does, fits the line to its place, and reveals it
 * behind a mask: the exact figure from the first visible pixel, never a counter of made-up
 * values.
 *
 *   glintMoney.create("#total", {
 *     text: "{amount} à financer",
 *     values: { amount: 20000 },
 *     currency: "EUR", locale: "fr-FR",
 *     maxWidth: 900, size: 72, minSize: 44,
 *     at: 7.8, duration: 0.7,
 *   });
 *
 * Numbers listed in `counts` are written as plain numbers ("12"), the others as money.
 * The export stops with the reason when a font is missing or the line cannot fit.
 *
 * Original code, Soflution. Licence: PolyForm Noncommercial 1.0.0.
 */
(function () {
  if (window.glintMoney) return;

  function fail(message) {
    throw new Error("[glint-money] " + message);
  }
  function smooth(t) {
    var u = Math.min(1, Math.max(0, t));
    return u * u * u * (u * (u * 6 - 15) + 10);
  }

  function formatMoney(value, options) {
    if (typeof value !== "number" || !isFinite(value))
      fail("an amount must be a number, got " + JSON.stringify(value));
    if (!/^[A-Z]{3}$/.test(String(options.currency)))
      fail(
        "currency must be a three-letter code such as EUR, got " + JSON.stringify(options.currency),
      );
    var locale;
    try {
      locale = Intl.getCanonicalLocales(options.locale)[0];
    } catch {
      fail("unknown locale " + JSON.stringify(options.locale));
    }
    if (!locale) fail("locale is required, e.g. fr-FR");
    // Cents show when there are some, never for a round amount.
    var cents = Math.round(value * 100) % 100 !== 0;
    var format = new Intl.NumberFormat(
      locale,
      Object.assign(
        { style: "currency", currency: options.currency },
        cents ? {} : { minimumFractionDigits: 0, maximumFractionDigits: 0 },
      ),
    );
    return format.format(value);
  }

  function compose(options) {
    var counts = options.counts || [];
    return String(options.text).replace(/\{([a-z][a-z0-9_]*)\}/gi, function (whole, key) {
      var value = (options.values || {})[key];
      if (value === undefined)
        fail("the text uses {" + key + "} but values has no " + JSON.stringify(key));
      if (counts.indexOf(key) === -1) return formatMoney(value, options);
      if (typeof value !== "number" || !isFinite(value))
        fail(key + " must be a number, got " + JSON.stringify(value));
      return new Intl.NumberFormat(options.locale).format(value);
    });
  }

  /** Whether the browser really has `family`, rather than drawing with a fallback. */
  function hasFont(style, family) {
    var context = document.createElement("canvas").getContext("2d");
    var width = function (stack) {
      context.font = style.fontStyle + " " + style.fontWeight + " 80px " + stack;
      return context.measureText("mmMWil 0123456789,€").width;
    };
    return ["monospace", "serif", "sans-serif"].some(function (generic) {
      return width(family + ", " + generic) !== width(generic);
    });
  }

  async function loadFont(style, text) {
    var font = style.fontStyle + " " + style.fontWeight + " 40px " + style.fontFamily;
    // The engine bounds this wait: past its limit it stops and names this block.
    await document.fonts.load(font, text);
    await document.fonts.ready;
    var family = style.fontFamily.split(",")[0].trim();
    var generic =
      /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-[a-z-]+|-apple-system|inherit)$/i;
    if (!generic.test(family) && !hasFont(style, family))
      fail("the font " + family + " is not available; add its file to the project");
  }

  var counter = 0;

  function create(target, options) {
    var element = typeof target === "string" ? document.querySelector(target) : target;
    if (!(element instanceof HTMLElement)) fail("no element for " + JSON.stringify(target));
    ["text", "locale", "maxWidth", "size", "at", "duration"].forEach(function (key) {
      if (options[key] === undefined) fail("needs `" + key + "`");
    });
    if (!(options.duration > 0)) fail("duration must be above 0 s");
    var minSize = options.minSize === undefined ? options.size : options.minSize;
    if (!(options.maxWidth > 0) || !(minSize > 0) || minSize > options.size)
      fail("needs maxWidth above 0 and 0 < minSize <= size");
    var line = compose(options);
    var inner = document.createElement("span");
    inner.textContent = line;
    element.textContent = "";
    element.appendChild(inner);
    Object.assign(inner.style, { display: "inline-block", whiteSpace: "nowrap" });
    element.style.fontVariantNumeric = "lining-nums tabular-nums";
    element.style.whiteSpace = "nowrap";
    element.style.fontSize = options.size + "px";

    var fit = null;
    function draw(time) {
      var shown = fit ? smooth((time - options.at) / options.duration) : 0;
      // The mask opens along the writing direction; its vertical margin keeps accents and commas.
      var hidden = (1 - shown) * 100;
      var rtl = getComputedStyle(element).direction === "rtl";
      inner.style.clipPath =
        shown >= 1
          ? "none"
          : "inset(-30% " +
            (rtl ? "-2%" : hidden - 2 * shown + "%") +
            " -30% " +
            (rtl ? hidden - 2 * shown + "%" : "-2%") +
            ")";
      inner.style.visibility = shown > 0 ? "visible" : "hidden";
    }

    var ready = loadFont(getComputedStyle(element), line).then(function () {
      var widthAt = function (size) {
        element.style.fontSize = size + "px";
        return inner.offsetWidth;
      };
      var size = options.size;
      var width = widthAt(size);
      while (width > options.maxWidth && size > minSize) {
        size = Math.max(minSize, size - 1);
        width = widthAt(size);
      }
      if (width > options.maxWidth)
        fail(
          JSON.stringify(line) +
            " is " +
            width +
            " px wide at its smallest size, " +
            minSize +
            " px: it needs " +
            (width - options.maxWidth) +
            " px more than maxWidth (" +
            options.maxWidth +
            ")",
        );
      element.style.minWidth = width + "px";
      fit = { text: line, size: size, width: width };
      draw(lastTime);
      return fit;
    });
    // The export waits for this, and stops with its message when it fails.
    counter += 1;
    var engine = (window.__hf = window.__hf || {});
    (engine.buildReady = engine.buildReady || {})["glint-money-" + (element.id || counter)] = ready;

    function localTime(time) {
      var start = 0;
      for (
        var at = element.closest("[data-composition-id]");
        at;
        at = at.parentElement && at.parentElement.closest("[data-composition-id]")
      )
        start += Number(at.getAttribute("data-start")) || 0;
      return time - start;
    }
    var lastTime = 0;
    window.addEventListener("hf-seek", function (event) {
      lastTime = localTime(event.detail.time);
      draw(lastTime);
    });
    draw(0);
    return {
      ready: ready,
      text: line,
      draw: function (time) {
        lastTime = time;
        draw(time);
      },
    };
  }

  window.glintMoney = { create: create, format: formatMoney };
})();
