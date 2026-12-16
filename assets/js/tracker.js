/* The Sankey diagram on each tracker page (/california/, /federal/).
 *
 * Every bill in a two-house legislature walks the same path, so the layout is fixed rather
 * than computed by a general Sankey library: one column per step, the bills
 * still moving along the top, and the bills that stopped at each step dropping
 * to a node along the bottom of the next column. Node and band heights are
 * proportional to bill counts.
 *
 * Bill data is the JSON the page embeds from _data/<tracker>/bills.yml. Each
 * bill's `stage` is the furthest step it reached (see script/update.rb):
 * 0 introduced … 5 on the executive's desk, 6 signed, 7 vetoed. The chart's
 * data-executive attribute names the executive ("Governor", "President").
 *
 * Topic tags are hand-kept in _data/<tracker>/topics.yml and embedded beside
 * the bills. Choosing a topic redraws the diagram for that topic's bills
 * alone; a bill with several topics counts under each.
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
  allBills.forEach(function (b) { b.topics = topicMap[b.number] || []; });
  var bills = allBills;
  var topic = null;
  var SVG = "http://www.w3.org/2000/svg";
  var EXEC = chart.getAttribute("data-executive") || "Governor";

  var STAGE_NAMES = [
    "Introduced",
    "In committee, first house",
    "On the floor, first house",
    "In committee, second house",
    "On the floor, second house",
    "On the " + EXEC + "'s desk",
    "Signed",
    "Vetoed"
  ];
  // Short labels drawn in the chart; the column headers say which house.
  var SHORT = ["Introduced", "Committee", "Floor", "Committee", "Floor", EXEC];
  var STOPPED_AT = [
    "Never sent to a committee",
    "Stopped in committee, first house",
    "Stopped on the floor, first house",
    "Stopped in committee, second house",
    "Stopped on the floor, second house"
  ];
  // The same places for bills that may still move.
  var WAITING_AT = [
    "Waiting to be sent to a committee",
    "In committee, first house",
    "On the floor, first house",
    "In committee, second house",
    "On the floor, second house"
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

  var colX;

  function layout(width) {
    var total = byId.m0 ? byId.m0.value : 0;
    var scale = (PLOT_H - MIN_GAP) / Math.max(total, 1);
    var step = (width - LEFT - RIGHT - NODE_W) / 6;
    colX = function (col) { return LEFT + col * step; };

    nodes.forEach(function (n) {
      n.x = LEFT + n.col * step;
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
    var width = Math.max(chart.clientWidth, 720);
    layout(width);
    chart.textContent = "";

    var svg = el("svg", {
      viewBox: "0 0 " + width + " " + (TOP + PLOT_H + BOTTOM),
      width: width, height: TOP + PLOT_H + BOTTOM, "aria-hidden": "true"
    }, chart);

    // Column headers for the two houses, each spanning its committee and
    // floor columns.
    [["House of origin", 1], ["Second house", 3]].forEach(function (h) {
      var x0 = colX(h[1]), x1 = colX(h[1] + 1) + NODE_W + 40;
      text(svg, x0, 14, h[0].toUpperCase(), "leg-house");
      el("line", { x1: x0, x2: x1, y1: 22, y2: 22, "class": "leg-house-rule" }, svg);
    });

    // Steps no bill has reached yet still get their column, as a zero and a
    // dashed placeholder, so the whole path reads from day one of a session.
    for (var c = 0; c <= 5; c++) {
      if (byId["m" + c]) continue;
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
      el("rect", { x: n.x, y: n.y, width: NODE_W, height: n.h, rx: 2 }, g);
      // A wider invisible target than the 10px bar.
      el("rect", { x: n.x - 8, y: n.y - 4, width: NODE_W + 16, height: n.h + 8, "class": "leg-hit" }, g);

      if (n.kind === "main") {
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
  });

  /* ---------- Topic filter ---------- */

  var topicBar = document.getElementById("leg-topic-bar");
  var tally = {};
  allBills.forEach(function (b) {
    b.topics.forEach(function (t) { tally[t] = (tally[t] || 0) + 1; });
  });
  var topicNames = Object.keys(tally).sort(function (a, b) { return tally[b] - tally[a] || a.localeCompare(b); });

  function chip(label, value, n) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "leg-chip";
    btn.setAttribute("aria-pressed", String(value === topic));
    btn.appendChild(document.createTextNode(label + " "));
    var c = document.createElement("span");
    c.className = "leg-chip-count";
    c.textContent = n;
    btn.appendChild(c);
    btn.addEventListener("click", function () { setTopic(value); });
    return btn;
  }

  function renderTopics() {
    if (!topicBar || !topicNames.length) return;
    topicBar.hidden = false;
    topicBar.textContent = "";
    topicBar.appendChild(chip("All topics", null, allBills.length));
    topicNames.forEach(function (t) { topicBar.appendChild(chip(t, t, tally[t])); });
  }

  function setTopic(t) {
    topic = t;
    bills = t ? allBills.filter(function (b) { return b.topics.indexOf(t) !== -1; }) : allBills;
    selected = null;
    build();
    draw();
    renderTopics();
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
      var show = (!topic || b.topics.indexOf(topic) !== -1) && (!selected || selected.test(b));
      r.hidden = !show;
      if (show) shown++;
    });
    var parts = [];
    if (topic) parts.push(topic);
    if (selected) parts.push(selected.name);
    title.textContent = parts.length ? parts.concat(plural(shown)).join(" · ") : allTitle;
    clear.hidden = !selected;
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
  var last = chart.clientWidth;
  window.addEventListener("resize", function () {
    if (chart.clientWidth !== last) {
      last = chart.clientWidth;
      draw();
    }
  });
})();
