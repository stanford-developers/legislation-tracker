/* The Sankey diagram on each tracker page (/california/, /federal/).
 *
 * Every bill in a two-chamber legislature walks the same path, so the layout is fixed rather
 * than computed by a general Sankey library: one column per step, the bills
 * still moving along the top, and the bills that stopped at each step dropping
 * to a node along the bottom of the next column. Node and band heights are
 * proportional to bill counts.
 *
 * On a narrow screen (a phone) the same diagram turns on its side: the steps
 * run top to bottom, the bills still moving down the left, the bills that
 * stopped peeling off to the right, and the outcomes along the bottom row.
 *
 * Bill data is the JSON the page embeds from _data/<tracker>/bills.yml. Each
 * bill's `stage` is the furthest step it reached (see script/update.rb):
 * 0 introduced … 5 on the executive's desk, 6 signed, 7 vetoed. The chart's
 * data-executive attribute names the executive ("Governor", "President").
 *
 * Each bill carries the topics script/update.rb found for it (rules in
 * script/topics.yml); hand tags from _data/<tracker>/topics.yml, embedded
 * beside the bills, are added on top. Topics overlap, so several can be
 * chosen at once, matching bills with any of them (or, switched, all of
 * them). Choosing topics, or bipartisan or one-party bills, redraws the
 * diagram for those bills alone.
 *
 * Above the table, a search box narrows the rows (not the diagram) to bills
 * whose number, title or sponsors match. Long last actions fold to two lines.
 *
 * Colors come from CSS classes, so the light/dark toggle restyles the chart
 * without a redraw.
 */
(function () {
  "use strict";

  var dataEl = document.getElementById("leg-data");
  var chart = document.getElementById("leg-chart");
  if (!dataEl || !chart) return;

  var data = JSON.parse(dataEl.textContent);
  var allBills = data.bills || [];
  var topicsEl = document.getElementById("leg-topics");
  var topicMap = topicsEl ? JSON.parse(topicsEl.textContent) || {} : {};
  allBills.forEach(function (b) {
    var tags = (b.topics || []).slice();
    // A hand tag adds a topic; one written "-Topic" takes an automatic one away.
    (topicMap[b.number] || []).forEach(function (t) {
      if (t.charAt(0) === "-") tags = tags.filter(function (x) { return x !== t.slice(1); });
      else if (tags.indexOf(t) === -1) tags.push(t);
    });
    b.topics = tags;
  });
  var bills = allBills;
  var chosen = [];     // topics picked, in the order picked
  var matchAll = false; // false: a bill needs any chosen topic; true: all of them
  var sponsors = "";   // "", "both" (bipartisan) or "one" (one party)
  var SVG = "http://www.w3.org/2000/svg";
  var EXEC = chart.getAttribute("data-executive") || "Governor";

  var STAGE_NAMES = [
    "Introduced",
    "In committee, first chamber",
    "On the floor, first chamber",
    "In committee, second chamber",
    "On the floor, second chamber",
    "On the " + EXEC + "'s desk",
    "Signed",
    "Vetoed"
  ];
  // Short labels drawn in the chart; the column headers say which chamber.
  var SHORT = ["Introduced", "Committee", "Floor", "Committee", "Floor", EXEC];
  var STOPPED_AT = [
    "Never sent to a committee",
    "Stopped in committee, first chamber",
    "Stopped on the floor, first chamber",
    "Stopped in committee, second chamber",
    "Stopped on the floor, second chamber"
  ];
  // The same places for bills that may still move.
  var WAITING_AT = [
    "Waiting to be sent to a committee",
    "In committee, first chamber",
    "On the floor, first chamber",
    "In committee, second chamber",
    "On the floor, second chamber"
  ];

  function count(test) {
    var n = 0;
    for (var i = 0; i < bills.length; i++) if (test(bills[i])) n++;
    return n;
  }

  /* ---------- The graph: nodes and links, with bill filters ---------- */

  var nodes, links, byId;

  function build() {
    nodes = [];
    links = [];
    byId = {};

    for (var k = 0; k <= 5; k++) {
      (function (k) {
        addNode({ id: "m" + k, kind: "main", col: k, name: STAGE_NAMES[k], short: SHORT[k],
          test: function (b) { return b.stage >= k; } });
      })(k);
    }
    for (var s = 0; s <= 4; s++) {
      (function (s) {
        var here = function (b) { return b.stage === s; };
        var waiting = count(function (b) { return here(b) && !b.ended; });
        addNode({ id: "s" + s, kind: "sink", col: s + 1, test: here, waiting: waiting,
          name: waiting === count(here) ? WAITING_AT[s]
            : waiting ? STOPPED_AT[s] + ", or still there" : STOPPED_AT[s],
          short: waiting === count(here) ? "waiting" : waiting ? "stopped or waiting" : "stopped" });
      })(s);
    }
    addNode({ id: "o6", kind: "signed", col: 6, name: "Signed", short: "Signed",
      test: function (b) { return b.stage === 6; } });
    addNode({ id: "o7", kind: "vetoed", col: 6, name: "Vetoed", short: "Vetoed",
      test: function (b) { return b.stage === 7; } });
    addNode({ id: "o5", kind: "awaiting", col: 6, name: "Awaiting the " + EXEC, short: "Awaiting action",
      test: function (b) { return b.stage === 5; } });

    for (k = 0; k <= 4; k++) {
      addLink("m" + k, "m" + (k + 1), "advance");
      addLink("m" + k, "s" + k, "stop");
    }
    addLink("m5", "o6", "signed");
    addLink("m5", "o7", "vetoed");
    addLink("m5", "o5", "awaiting");
  }

  function addNode(n) {
    n.value = count(n.test);
    if (n.value > 0) {
      nodes.push(n);
      byId[n.id] = n;
    }
  }

  function addLink(from, to, kind) {
    var a = byId[from], b = byId[to];
    // Every node has one way in, so a band carries all of its target's bills.
    if (a && b) links.push({ source: a, target: b, value: b.value, kind: kind });
  }

  /* ---------- Layout ---------- */

  var NODE_W = 10;
  var TOP = 78;      // column headers and the labels above the top row
  var BOTTOM = 46;   // labels under the stopped nodes
  var RIGHT = 128;   // labels beside the outcome nodes
  var LEFT = 2;
  var PLOT_H = 380;
  var MIN_GAP = 36;  // between a column's top node and its bottom node
  var OUTCOME_GAP = 14;
  var MIN_H = 2;     // a single bill stays visible

  // The top-to-bottom layout for narrow screens.
  var NARROW = 600;  // chart widths below this use it
  var V_GUTTER = 126; // step labels, left of the bars; set to fit them in draw()
  var V_RIGHT = 84;   // labels beside the stopped nodes
  var V_TOP = 8;
  var V_STEP = 64;    // from one step's row to the next
  var V_BOTTOM = 46;  // labels under the outcome nodes
  var V_SLOT = 96;    // room each outcome's label needs along the bottom row

  var colX;
  var vertical = false;
  var plotRight;

  function rowY(row) { return V_TOP + row * V_STEP; }

  // Lays out the narrow version and returns its height.
  function layoutV(width) {
    var total = byId.m0 ? byId.m0.value : 0;
    var plotW = width - V_GUTTER - V_RIGHT;
    var scale = (plotW - MIN_GAP) / Math.max(total, 1);
    plotRight = V_GUTTER + plotW;

    nodes.forEach(function (n) {
      n.w = Math.max(n.value * scale, MIN_H);
      n.h = NODE_W;
      n.y = rowY(n.col);
      if (n.kind === "main") n.x = V_GUTTER;
      else if (n.kind === "sink") n.x = plotRight - n.w;
    });

    var x = V_GUTTER;
    ["o6", "o7", "o5"].forEach(function (id) {
      var n = byId[id];
      if (!n) return;
      n.x = x;
      x += Math.max(n.w, V_SLOT) + OUTCOME_GAP;
    });

    // Bands leave each node left to right, matching their targets' order.
    var outX = {};
    links.forEach(function (l) {
      var sx = outX[l.source.id] === undefined ? l.source.x : outX[l.source.id];
      l.w = Math.max(l.value * scale, MIN_H);
      l.x0 = sx;
      l.x1 = l.target.x;
      outX[l.source.id] = sx + l.w;
    });

    // A session with no outcomes yet ends at the last step's row.
    var outcomes = byId.o5 || byId.o6 || byId.o7;
    return outcomes ? rowY(6) + NODE_W + V_BOTTOM : rowY(5) + NODE_W + 12;
  }

  // A count and its label on one line, level with the middle of a bar.
  function countLabel(parent, x, y, n, label, small, cls) {
    var t = el("text", { x: x, y: y + NODE_W / 2 + 5 }, parent);
    var a = el("tspan", { "class": "leg-count" + (small ? " leg-count-sm" : "") + (cls || "") }, t);
    a.textContent = n;
    var b = el("tspan", { dx: 5, "class": "leg-label" + (small ? " leg-label-sm" : "") + (cls || "") }, t);
    b.textContent = label;
    return t;
  }

  function layout(width) {
    var total = byId.m0 ? byId.m0.value : 0;
    var scale = (PLOT_H - MIN_GAP) / Math.max(total, 1);
    var step = (width - LEFT - RIGHT - NODE_W) / 6;
    colX = function (col) { return LEFT + col * step; };

    nodes.forEach(function (n) {
      n.x = LEFT + n.col * step;
      n.w = NODE_W;
      n.h = Math.max(n.value * scale, MIN_H);
      if (n.kind === "main") n.y = TOP;
      else if (n.kind === "sink") n.y = TOP + PLOT_H - n.h;
    });

    var y = TOP;
    ["o6", "o7", "o5"].forEach(function (id) {
      var n = byId[id];
      if (!n) return;
      n.y = y;
      y += n.h + OUTCOME_GAP;
    });

    // Bands leave each node top to bottom in the order they were added, which
    // matches the vertical order of their targets, so none of them cross.
    var outY = {};
    links.forEach(function (l) {
      var sy = outY[l.source.id] === undefined ? l.source.y : outY[l.source.id];
      l.h = Math.max(l.value * scale, MIN_H);
      l.y0 = sy;
      l.y1 = l.target.y;
      outY[l.source.id] = sy + l.h;
    });
  }

  function bandPath(l) {
    if (vertical) {
      var a = l.source.y + NODE_W, b = l.target.y, m = (a + b) / 2;
      var u0 = l.x0, u1 = l.x1, w = l.w;
      return "M" + u0 + "," + a +
        "C" + u0 + "," + m + " " + u1 + "," + m + " " + u1 + "," + b +
        "L" + (u1 + w) + "," + b +
        "C" + (u1 + w) + "," + m + " " + (u0 + w) + "," + m + " " + (u0 + w) + "," + a + "Z";
    }
    var x0 = l.source.x + NODE_W, x1 = l.target.x, xm = (x0 + x1) / 2;
    return "M" + x0 + "," + l.y0 +
      "C" + xm + "," + l.y0 + " " + xm + "," + l.y1 + " " + x1 + "," + l.y1 +
      "L" + x1 + "," + (l.y1 + l.h) +
      "C" + xm + "," + (l.y1 + l.h) + " " + xm + "," + (l.y0 + l.h) + " " + x0 + "," + (l.y0 + l.h) + "Z";
  }

  function el(name, attrs, parent) {
    var e = document.createElementNS(SVG, name);
    for (var a in attrs) e.setAttribute(a, attrs[a]);
    if (parent) parent.appendChild(e);
    return e;
  }

  function text(parent, x, y, str, cls, anchor) {
    var t = el("text", { x: x, y: y, "class": cls }, parent);
    if (anchor) t.setAttribute("text-anchor", anchor);
    t.textContent = str;
    return t;
  }

  function plural(n) { return n + (n === 1 ? " bill" : " bills"); }

  /* ---------- Drawing ---------- */

  var tooltip = document.getElementById("leg-tooltip");
  var selected = null;

  function draw() {
    var cw = chart.clientWidth;
    vertical = cw > 0 && cw < NARROW;
    var width = vertical ? cw : Math.max(cw, 720);
    chart.textContent = "";
    var svg = el("svg", { width: width, "aria-hidden": "true" }, chart);

    // The left margin fits its widest label (a chamber header or a step
    // with its count), measured in the page's own font.
    if (vertical) {
      var widest = 0;
      ["FIRST CHAMBER", "SECOND CHAMBER"].forEach(function (h) {
        var t = text(svg, 0, 0, h, "leg-house");
        widest = Math.max(widest, t.getComputedTextLength());
        svg.removeChild(t);
      });
      SHORT.forEach(function (label, k) {
        var t = countLabel(svg, 0, 0, String(byId["m" + k] ? byId["m" + k].value : 0), label);
        widest = Math.max(widest, t.getComputedTextLength() + 5);
        svg.removeChild(t);
      });
      V_GUTTER = Math.ceil(8 + widest + 14);
    }

    var height;
    if (vertical) height = layoutV(width);
    else { layout(width); height = TOP + PLOT_H + BOTTOM; }
    svg.setAttribute("viewBox", "0 0 " + width + " " + height);
    svg.setAttribute("height", height);

    // Headers for the two chambers, each spanning its committee and floor
    // steps: across the top, or down the left edge on a narrow screen.
    [["First chamber", 1], ["Second chamber", 3]].forEach(function (h) {
      if (vertical) {
        var y0 = rowY(h[1]) - 22, y1 = rowY(h[1] + 1) + NODE_W + 4;
        text(svg, 8, y0 + 8, h[0].toUpperCase(), "leg-house");
        el("line", { x1: 0.5, x2: 0.5, y1: y0, y2: y1, "class": "leg-house-rule" }, svg);
        return;
      }
      var x0 = colX(h[1]), x1 = colX(h[1] + 1) + NODE_W + 40;
      text(svg, x0, 14, h[0].toUpperCase(), "leg-house");
      el("line", { x1: x0, x2: x1, y1: 22, y2: 22, "class": "leg-house-rule" }, svg);
    });

    // Steps no bill has reached yet still get their column, as a zero and a
    // dashed placeholder, so the whole path reads from day one of a session.
    for (var c = 0; c <= 5; c++) {
      if (byId["m" + c]) continue;
      if (vertical) {
        var gy = rowY(c);
        countLabel(svg, 8, gy, "0", SHORT[c], false, " leg-zero");
        el("rect", { x: V_GUTTER + 0.5, y: gy + 0.5, width: 28, height: NODE_W - 1, rx: 2, "class": "leg-ghost" }, svg);
        continue;
      }
      var x = colX(c);
      text(svg, x, TOP - 26, "0", "leg-count leg-zero");
      text(svg, x, TOP - 9, SHORT[c], "leg-label leg-zero");
      el("rect", { x: x + 0.5, y: TOP + 0.5, width: NODE_W - 1, height: 28, rx: 2, "class": "leg-ghost" }, svg);
    }

    var bandLayer = el("g", {}, svg);
    links.forEach(function (l) {
      l.elem = el("path", { d: bandPath(l), "class": "leg-band leg-band-" + l.kind }, bandLayer);
      bind(l.elem, l, "link");
    });

    nodes.forEach(function (n) {
      var g = el("g", { "class": "leg-node leg-node-" + n.kind, tabindex: 0, role: "button",
        "aria-label": n.name + ": " + plural(n.value) + ". Show these bills." }, svg);
      el("rect", { x: n.x, y: n.y, width: n.w, height: n.h, rx: 2 }, g);
      // A wider invisible target than the 10px bar.
      if (vertical) el("rect", { x: n.x - 4, y: n.y - 10, width: n.w + 8, height: n.h + 20, "class": "leg-hit" }, g);
      else el("rect", { x: n.x - 8, y: n.y - 4, width: NODE_W + 16, height: n.h + 8, "class": "leg-hit" }, g);

      if (vertical) {
        if (n.kind === "main") {
          countLabel(g, 8, n.y, String(n.value), n.short);
        } else if (n.kind === "sink") {
          // "stopped or waiting" puts "or waiting" on a second line.
          var words = n.short.split(" or ");
          countLabel(g, plotRight + 8, n.y, String(n.value), words[0] + (words[1] ? " or" : ""), true);
          if (words[1]) text(g, plotRight + 8, n.y + NODE_W / 2 + 20, words[1], "leg-label leg-label-sm");
        } else {
          text(g, n.x, n.y + NODE_W + 18, n.short, "leg-label");
          text(g, n.x, n.y + NODE_W + 35, String(n.value), "leg-count leg-count-sm");
        }
      } else if (n.kind === "main") {
        text(g, n.x, TOP - 26, String(n.value), "leg-count");
        text(g, n.x, TOP - 9, n.short, "leg-label");
      } else if (n.kind === "sink") {
        var cx = n.x + NODE_W / 2;
        text(g, cx, TOP + PLOT_H + 18, String(n.value), "leg-count leg-count-sm", "middle");
        text(g, cx, TOP + PLOT_H + 34, n.short, "leg-label leg-label-sm", "middle");
      } else {
        var ty = n.y + Math.max(n.h / 2, 8);
        text(g, n.x + NODE_W + 8, ty - 2, n.short, "leg-label");
        text(g, n.x + NODE_W + 8, ty + 15, String(n.value), "leg-count leg-count-sm");
      }
      bind(g, n, "node");
      if (selected && selected.id === n.id) g.classList.add("is-selected");
    });

    if (selected) markSelection();
  }

  function describe(item, type) {
    if (type === "node") {
      var line = item.name + ": " + plural(item.value);
      if (item.kind === "sink" && item.waiting && item.waiting < item.value) {
        line += " (" + (item.value - item.waiting) + " stopped, " + item.waiting + " may still move)";
      }
      return line;
    }
    return item.source.name + " → " + item.target.name + ": " + plural(item.value);
  }

  function filterOf(item, type) {
    return type === "node" ? item : item.target;
  }

  function bind(elem, item, type) {
    elem.addEventListener("pointermove", function (e) {
      tooltip.textContent = describe(item, type);
      tooltip.hidden = false;
      var pad = 14, w = tooltip.offsetWidth;
      var x = e.clientX + pad;
      if (x + w > window.innerWidth - 8) x = e.clientX - pad - w;
      tooltip.style.left = x + "px";
      tooltip.style.top = (e.clientY + pad) + "px";
      highlight(item, type);
    });
    elem.addEventListener("pointerleave", function () {
      tooltip.hidden = true;
      highlight(null);
    });
    elem.addEventListener("click", function () { select(filterOf(item, type)); });
    if (type === "node") {
      elem.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(item); }
      });
    }
  }

  // Hovering a node lights the bands into and out of it; hovering a band
  // lights just that band.
  function highlight(item, type) {
    chart.classList.toggle("is-hovering", !!item);
    links.forEach(function (l) {
      var on = item && (type === "link" ? l === item : l.source === item || l.target === item);
      l.elem.classList.toggle("is-lit", !!on);
    });
  }

  /* ---------- The table ---------- */

  var rows = Array.prototype.slice.call(document.querySelectorAll("#leg-rows tr"));
  var title = document.getElementById("leg-table-title");
  var clear = document.getElementById("leg-clear");
  var allTitle = title.textContent;
  var byNumber = {};
  allBills.forEach(function (b) { byNumber[b.number] = b; });

  // The "Last action" header sorts by date: newest first, then oldest first,
  // then back to the original order. Undated bills always sit at the bottom.
  var sortHead = document.getElementById("leg-sort-date");
  if (sortHead) {
    var tbody = document.getElementById("leg-rows");
    var original = rows.slice();
    var order = "none"; // "none", "descending" or "ascending"
    var sortBtn = document.createElement("button");
    sortBtn.type = "button";
    sortBtn.className = "leg-sort";
    sortBtn.innerHTML = sortHead.innerHTML + '<span class="leg-sort-arrow" aria-hidden="true"></span>';
    sortHead.innerHTML = "";
    sortHead.appendChild(sortBtn);
    sortBtn.addEventListener("click", function () {
      order = order === "none" ? "descending" : order === "descending" ? "ascending" : "none";
      var sorted = original.slice();
      if (order !== "none") {
        var dir = order === "descending" ? -1 : 1;
        sorted.sort(function (a, b) {
          var da = a.getAttribute("data-date"), db = b.getAttribute("data-date");
          if (!da || !db) return (da ? 0 : 1) - (db ? 0 : 1);
          return da < db ? -dir : da > db ? dir : 0;
        });
      }
      sorted.forEach(function (r) { tbody.appendChild(r); });
      sortHead.setAttribute("aria-sort", order);
      sortBtn.title = order === "none" ? "Sort by date, newest first"
        : order === "descending" ? "Sort by date, oldest first" : "Restore original order";
    });
    sortBtn.title = "Sort by date, newest first";
  }

  // Each bill's topics as small tags under its subject.
  rows.forEach(function (r) {
    var b = byNumber[r.getAttribute("data-number")];
    if (!b || !b.topics.length) return;
    var wrap = document.createElement("span");
    wrap.className = "leg-tags";
    b.topics.forEach(function (t) {
      var tag = document.createElement("span");
      tag.className = "leg-tag";
      tag.textContent = t;
      wrap.appendChild(tag);
    });
    r.children[1].appendChild(wrap);
    // A copy under the sponsors, which the phone layout shows instead.
    var copy = wrap.cloneNode(true);
    copy.className = "leg-tags leg-tags-card";
    r.children[2].appendChild(copy);
  });

  /* ---------- Search ---------- */

  // Lowercase, accents off, punctuation to spaces: "H.R. 633" -> "h r 633".
  function norm(str) {
    return String(str || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, " ").trim();
  }
  function compact(str) { return norm(str).replace(/ /g, ""); }

  // Each row's searchable text: both forms of its number, its title, the acts
  // it includes, and every sponsor's name.
  var haystack = {}, numbers = {};
  rows.forEach(function (r) {
    var key = r.getAttribute("data-number");
    var b = byNumber[key] || {};
    var shown = r.children[0].textContent;
    var names = (b.authors || []).concat(b.cosponsor_list || []).map(function (a) { return a.name; });
    haystack[key] = " " + norm([shown, key, b.title].concat(b.includes || [], names).join(" ")) + " ";
    numbers[key] = [compact(shown), compact(key)];
  });

  var searchWrap = document.getElementById("leg-search-wrap");
  var searchBox = document.getElementById("leg-search");
  var noMatch = document.getElementById("leg-no-match");
  var query = "";
  if (searchBox) {
    searchWrap.hidden = false;
    searchBox.addEventListener("input", function () {
      query = searchBox.value.trim();
      filterRows();
    });
  }

  // A query shaped like a bill number ("H.R. 633", "ab316") matches the
  // numbers it starts, and nothing else; bare digits ("633") match the digits
  // of a number. Otherwise every word of the query must start a word of the
  // row's text ("take it down", "schweik").
  function matchesSearch(r) {
    if (!query) return true;
    var key = r.getAttribute("data-number");
    var q = compact(query);
    if (/^[a-z]+[0-9]+$/.test(q)) {
      return numbers[key].some(function (n) { return n.indexOf(q) === 0; });
    }
    if (/^[0-9]+$/.test(q) && numbers[key].some(function (n) { return n.replace(/^[a-z]+/, "").indexOf(q) === 0; })) {
      return true;
    }
    var words = norm(query).split(" ").filter(Boolean);
    return words.length > 0 && words.every(function (w) { return haystack[key].indexOf(" " + w) !== -1; });
  }

  /* ---------- Last actions, folded to two lines ---------- */

  // CSS clamps each last action to two lines once this runs; a "More"
  // button appears only beside the ones that were cut short.
  var table = document.querySelector(".leg-table");
  if (table) table.classList.add("leg-clamp");
  var actions = rows.map(function (r) {
    var span = r.querySelector(".leg-action");
    if (!span) return null;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "leg-more-action";
    btn.textContent = "More";
    btn.setAttribute("aria-expanded", "false");
    btn.hidden = true;
    btn.addEventListener("click", function () {
      var open = span.classList.toggle("is-open");
      btn.textContent = open ? "Less" : "More";
      btn.setAttribute("aria-expanded", String(open));
    });
    span.insertAdjacentElement("afterend", btn);
    return { row: r, span: span, btn: btn };
  }).filter(Boolean);

  // Measure first, then show or hide, so the page lays out once. Rows out of
  // view (hidden, or the phone cards, which leave the column out) keep their
  // button as it was until they can be measured.
  function fitActions() {
    var cut = actions.map(function (a) {
      if (a.span.classList.contains("is-open")) return true;
      if (a.row.hidden || !a.span.clientHeight) return null;
      return a.span.scrollHeight > a.span.clientHeight + 1;
    });
    actions.forEach(function (a, i) { if (cut[i] !== null) a.btn.hidden = !cut[i]; });
  }

  /* ---------- Topic filter ---------- */

  var topicBar = document.getElementById("leg-topic-bar");
  var tally = {};
  allBills.forEach(function (b) {
    b.topics.forEach(function (t) { tally[t] = (tally[t] || 0) + 1; });
  });
  var topicNames = Object.keys(tally).sort(function (a, b) { return tally[b] - tally[a] || a.localeCompare(b); });
  // The most common topics show at once; the rest wait behind a toggle.
  var TOPICS_SHOWN = 10;
  var showAllTopics = false;

  // Each topic is a real checkbox with a drawn box beside its name, so it
  // reads (and works, by keyboard and screen reader) as multi-select.
  function chip(t, n) {
    var label = document.createElement("label");
    label.className = "leg-chip";
    var box = document.createElement("input");
    box.type = "checkbox";
    box.className = "leg-chip-input";
    box.checked = chosen.indexOf(t) !== -1;
    box.setAttribute("data-topic", t);
    box.addEventListener("change", function () { toggleTopic(t); });
    var mark = document.createElement("span");
    mark.className = "leg-chip-box";
    mark.setAttribute("aria-hidden", "true");
    var c = document.createElement("span");
    c.className = "leg-chip-count";
    c.textContent = n;
    label.appendChild(box);
    label.appendChild(mark);
    label.appendChild(document.createTextNode(t + " "));
    label.appendChild(c);
    return label;
  }

  function renderTopics() {
    if (!topicBar || !topicNames.length) return;
    topicBar.hidden = false;
    topicBar.textContent = "";
    var hidden = topicNames.length - TOPICS_SHOWN;
    topicNames.forEach(function (t, i) {
      // Keep the chosen topic visible even when the list is folded.
      if (showAllTopics || i < TOPICS_SHOWN || chosen.indexOf(t) !== -1 || hidden <= 2) topicBar.appendChild(chip(t, tally[t]));
    });
    // With two or more topics chosen, say how they combine.
    if (chosen.length > 1) {
      var mode = document.createElement("span");
      mode.className = "leg-match";
      mode.setAttribute("role", "group");
      mode.setAttribute("aria-label", "How chosen topics combine");
      [["Any of these", false], ["All of these", true]].forEach(function (m) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "leg-match-btn";
        b.textContent = m[0];
        b.setAttribute("aria-pressed", String(matchAll === m[1]));
        b.addEventListener("click", function () {
          matchAll = m[1];
          refilter();
          topicBar.querySelector('.leg-match-btn[aria-pressed="true"]').focus();
        });
        mode.appendChild(b);
      });
      topicBar.appendChild(mode);
    }
    if (chosen.length) {
      var clearTopics = document.createElement("button");
      clearTopics.type = "button";
      clearTopics.className = "leg-more";
      clearTopics.textContent = "Clear topics";
      clearTopics.addEventListener("click", function () {
        toggleTopic(null);
        var first = topicBar.querySelector(".leg-chip-input");
        if (first) first.focus();
      });
      topicBar.appendChild(clearTopics);
    }
    if (hidden > 2) {
      var more = document.createElement("button");
      more.type = "button";
      more.className = "leg-more";
      more.setAttribute("aria-expanded", String(showAllTopics));
      more.textContent = showAllTopics ? "Fewer topics" : "More topics (" + hidden + ")";
      more.addEventListener("click", function () {
        showAllTopics = !showAllTopics;
        renderTopics();
        topicBar.querySelector(".leg-more").focus();
      });
      topicBar.appendChild(more);
    }
  }

  /* ---------- Sponsors: bipartisan or one party ---------- */

  function bipartisan(b) { return !!b.bipartisan; }
  function matchesSponsors(b) {
    return !sponsors || (sponsors === "both" ? bipartisan(b) : !bipartisan(b));
  }
  function matchesTopic(b) {
    if (!chosen.length) return true;
    var has = function (t) { return b.topics.indexOf(t) !== -1; };
    return matchAll ? chosen.every(has) : chosen.some(has);
  }

  // "Deepfake", "Deepfake or Elections", "Deepfake, Elections and Studies".
  function topicPhrase() {
    var word = matchAll ? " and " : " or ";
    return chosen.length < 3 ? chosen.join(word) : chosen.slice(0, -1).join(", ") + word + chosen[chosen.length - 1];
  }

  var sponsorBar = document.getElementById("leg-sponsor-filter");
  var bipLine = document.getElementById("leg-bip");
  var hasParties = allBills.some(function (b) { return b.parties; });
  if (sponsorBar && hasParties) {
    sponsorBar.hidden = false;
    Array.prototype.forEach.call(sponsorBar.querySelectorAll("button"), function (btn) {
      btn.addEventListener("click", function () {
        sponsors = btn.getAttribute("data-value");
        Array.prototype.forEach.call(sponsorBar.querySelectorAll("button"), function (other) {
          other.setAttribute("aria-pressed", String(other === btn));
        });
        refilter();
      });
    });
  }

  function pct(n, d) { return Math.round(100 * n / d) + "%"; }

  // How many of the bills in view (the chosen topic, or all) became law,
  // "29 of 63 bills (46%) became law." An ongoing
  // session says so: "has become law so far".
  function outcomeLine(pool) {
    var n = pool.length;
    var signed = pool.filter(function (b) { return b.stage === 6; }).length;
    var done = !!data.session_ended;
    var tagged = chosen.length ? " tagged " + topicPhrase() : "";
    var line;
    if (n === 1) {
      line = "The only bill" + tagged + (signed
        ? (done ? " became law" : " has become law")
        : (done ? " did not become law" : " has not become law yet"));
    } else if (!signed) {
      line = "None of the " + plural(n) + tagged + (done ? " became law" : " have become law yet");
    } else {
      var share = Math.round(100 * signed / n);
      line = signed + " of " + plural(n) + tagged + (share >= 1 ? " (" + share + "%)" : "") +
        (done ? " became law" : (signed === 1 ? " has" : " have") + " become law so far");
    }
    return line + ".";
  }

  // Then how many had sponsors from both parties, and how that changes among
  // bills that got somewhere.
  function renderBipartisan() {
    if (!bipLine) return;
    var pool = allBills.filter(matchesTopic);
    if (!pool.length) {
      bipLine.textContent = "No bills have all of these topics. Choose \u201cAny of these\u201d to see bills with at least one.";
      bipLine.hidden = false;
      return;
    }
    var parts = [outcomeLine(pool)];
    var both = hasParties ? pool.filter(bipartisan).length : 0;
    var moved = pool.filter(function (b) { return b.stage >= 3; });
    var movedBoth = moved.filter(bipartisan).length;
    // Only what happened: no sentence for a count of zero.
    if (both) {
      parts.push(both + " of " + plural(pool.length) + (chosen.length ? " tagged " + topicPhrase() : "") +
        " (" + pct(both, pool.length) + ") had sponsors from both parties.");
      if (movedBoth) {
        parts.push("Of the " + plural(moved.length) + " that passed at least one chamber, " +
          (movedBoth === moved.length ? (moved.length === 1 ? "it was" : "all were")
            : movedBoth + " (" + pct(movedBoth, moved.length) + ") " + (movedBoth === 1 ? "was" : "were")) + " bipartisan.");
      }
    }
    // One sentence per line, so a statistic never breaks across two lines
    // mid-phrase; the first, what became law, leads in larger type.
    bipLine.textContent = "";
    parts.forEach(function (p, i) {
      var span = document.createElement("span");
      span.className = "leg-bip-line" + (i === 0 ? " leg-bip-lead" : "");
      span.textContent = p;
      bipLine.appendChild(span);
    });
    bipLine.hidden = false;
  }

  // Ticking a topic adds or removes it; "Clear topics" (null) empties the choice.
  function toggleTopic(t) {
    if (!t) chosen = [];
    else if (chosen.indexOf(t) === -1) chosen.push(t);
    else chosen.splice(chosen.indexOf(t), 1);
    refilter();
    var again = t && topicBar.querySelector('.leg-chip-input[data-topic="' + t.replace(/"/g, '\\"') + '"]');
    if (again) again.focus();
  }

  function refilter() {
    bills = allBills.filter(function (b) { return matchesTopic(b) && matchesSponsors(b); });
    selected = null;
    build();
    draw();
    renderTopics();
    renderBipartisan();
    filterRows();
  }

  function select(node) {
    selected = selected && selected.id === node.id ? null : node;
    markSelection();
    filterRows();
  }

  function filterRows() {
    var shown = 0;
    rows.forEach(function (r) {
      var b = byNumber[r.getAttribute("data-number")];
      var show = matchesTopic(b) && matchesSponsors(b) && (!selected || selected.test(b)) && matchesSearch(r);
      r.hidden = !show;
      if (show) shown++;
    });
    var parts = [];
    if (chosen.length) parts.push(topicPhrase());
    if (sponsors) parts.push(sponsors === "both" ? "Bipartisan" : "One party");
    if (selected) parts.push(selected.name);
    if (query) parts.push("\u201c" + query + "\u201d");
    title.textContent = parts.length ? parts.join(", ") + ": " + plural(shown) : allTitle;
    clear.hidden = !selected;
    if (noMatch) {
      noMatch.hidden = !(query && !shown);
      if (query && !shown) {
        noMatch.textContent = "No bills match \u201c" + query + "\u201d." +
          (parts.length > 1 ? " The search looks only at the bills the filters above leave in view." : "");
      }
    }
    fitActions();
  }

  function markSelection() {
    chart.classList.toggle("has-selection", !!selected);
    var groups = chart.querySelectorAll(".leg-node");
    nodes.forEach(function (n, i) {
      groups[i].classList.toggle("is-selected", !!selected && selected.id === n.id);
    });
    links.forEach(function (l) {
      l.elem.classList.toggle("is-selected", !!selected && l.target.id === selected.id);
    });
  }

  clear.addEventListener("click", function () { if (selected) select(selected); });

  build();
  draw();
  renderTopics();
  renderBipartisan();
  fitActions();
  // Text widths change once the web font arrives.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { draw(); fitActions(); });
  var last = chart.clientWidth;
  window.addEventListener("resize", function () {
    fitActions();
    if (chart.clientWidth !== last) {
      last = chart.clientWidth;
      draw();
    }
  });
})();
