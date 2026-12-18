/*
 * extract.js - turns a rendered HTML document into a plain tree of layers.
 *
 * It never parses CSS itself. The browser lays the page out, then we read back
 * each element's computed style and position. Auto-layout is worked out from
 * where things actually landed, so flexbox, grid, tables and plain blocks all
 * go through the same code.
 *
 * Output node types: frame, text, image, svg (see README "How it works").
 */
var Extractor = (function () {
  'use strict';

  var TOL = 1.01; // positions closer than this many px count as equal

  // ---------- small helpers ----------

  function px(v) { var n = parseFloat(v); return isFinite(n) ? n : 0; }
  function near(a, b, t) { return Math.abs(a - b) <= (t === undefined ? TOL : t); }
  function round(n) { return Math.round(n * 100) / 100; }

  /** Split on a separator, ignoring separators inside brackets or quotes. */
  function splitTop(str, sep) {
    var out = [], depth = 0, quote = '', cur = '';
    for (var i = 0; i < str.length; i++) {
      var ch = str[i];
      if (quote) { if (ch === quote) quote = ''; cur += ch; continue; }
      if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (depth === 0 && (sep === ' ' ? /\s/.test(ch) : ch === sep)) {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
      } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  var colorCtx = null, colorCache = {};
  /** Any CSS colour (rgb, oklch, color-mix result...) to 0..1 RGBA. */
  function parseColor(str) {
    if (!str || str === 'none') return null;
    if (colorCache[str]) return Object.assign({}, colorCache[str]);
    var c, m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/.exec(str);
    if (m) {
      c = { r: m[1] / 255, g: m[2] / 255, b: m[3] / 255, a: m[4] === undefined ? 1 : m[5] ? m[4] / 100 : +m[4] };
    } else {
      if (!colorCtx) {
        var cv = document.createElement('canvas'); cv.width = cv.height = 1;
        colorCtx = cv.getContext('2d', { willReadFrequently: true });
      }
      colorCtx.fillStyle = '#010203';
      colorCtx.fillStyle = str;
      if (colorCtx.fillStyle === '#010203') return null; // not a colour
      colorCtx.clearRect(0, 0, 1, 1);
      colorCtx.fillRect(0, 0, 1, 1);
      var d = colorCtx.getImageData(0, 0, 1, 1).data;
      c = { r: d[0] / 255, g: d[1] / 255, b: d[2] / 255, a: d[3] / 255 };
    }
    colorCache[str] = c;
    return Object.assign({}, c);
  }
  function solid(c) { return { type: 'SOLID', color: { r: c.r, g: c.g, b: c.b }, opacity: c.a }; }
  function hex(c) {
    function h(v) { return ('0' + Math.round(v * 255).toString(16)).slice(-2); }
    return '#' + h(c.r) + h(c.g) + h(c.b);
  }

  // ---------- gradients ----------

  function parseStops(parts, length) {
    var stops = [];
    parts.forEach(function (p) {
      var t = splitTop(p, ' '), c = parseColor(t[0]);
      if (!c) return;
      var pos = t.slice(1).map(function (v) {
        if (/%$/.test(v)) return px(v) / 100;
        if (/deg$/.test(v)) return px(v) / 360;
        if (/turn$/.test(v)) return px(v);
        return px(v) / (length || 1);
      });
      if (!pos.length) stops.push({ color: c, position: null });
      pos.forEach(function (q) { stops.push({ color: Object.assign({}, c), position: q }); });
    });
    if (stops.length < 2) return null;
    if (stops[0].position === null) stops[0].position = 0;
    if (stops[stops.length - 1].position === null) stops[stops.length - 1].position = 1;
    for (var i = 1; i < stops.length; i++) {
      if (stops[i].position !== null) { stops[i].position = Math.max(stops[i].position, stops[i - 1].position); continue; }
      var j = i; while (stops[j].position === null) j++;
      var from = stops[i - 1].position, step = (stops[j].position - from) / (j - i + 1);
      for (var k = i; k < j; k++) stops[k].position = from + step * (k - i + 1);
    }
    // CSS fades "transparent" without going through black. Figma does not, so
    // borrow the neighbour's colour for fully transparent stops.
    stops.forEach(function (s, n) {
      if (s.color.a > 0) return;
      var nb = [stops[n - 1], stops[n + 1]].filter(function (x) { return x && x.color.a > 0; })[0];
      if (nb) s.color = { r: nb.color.r, g: nb.color.g, b: nb.color.b, a: 0 };
    });
    stops.forEach(function (s) { s.position = Math.min(1, Math.max(0, s.position)); });
    return stops;
  }

  function position(str, w, h) {
    var t = splitTop(str || '50% 50%', ' ');
    function one(v, size) {
      if (v === 'left' || v === 'top') return 0;
      if (v === 'right' || v === 'bottom') return size;
      if (v === undefined || v === 'center') return size / 2;
      return /%$/.test(v) ? px(v) / 100 * size : px(v);
    }
    if (t[0] === 'top' || t[0] === 'bottom' || t[1] === 'left' || t[1] === 'right') t.reverse();
    return { x: one(t[0], w), y: one(t[1], h) };
  }

  /** CSS gradient to a Figma gradient paint for a box of w x h. */
  function parseGradient(str, w, h) {
    var m = /^(linear|radial|conic)-gradient\(([\s\S]*)\)$/.exec(str);
    if (!m || !w || !h) return null;
    var args = splitTop(m[2], ','), first = args[0], hasPrelude = !parseColor(splitTop(first, ' ')[0]);
    var pre = hasPrelude ? args.shift() : '', stops, T, d;

    if (m[1] === 'linear') {
      var ang = Math.PI;
      if (/^to /.test(pre)) {
        var r = /right/.test(pre), l = /left/.test(pre), t = /top/.test(pre), b = /bottom/.test(pre);
        if ((r || l) && (t || b)) ang = Math.atan2((r ? 1 : -1) * h, (t ? 1 : -1) * w);
        else ang = r ? Math.PI / 2 : l ? -Math.PI / 2 : t ? 0 : Math.PI;
      } else if (pre) ang = /rad$/.test(pre) ? px(pre) : /turn$/.test(pre) ? px(pre) * 2 * Math.PI : px(pre) * Math.PI / 180;
      d = { x: Math.sin(ang), y: -Math.cos(ang) };
      var L = Math.abs(w * d.x) + Math.abs(h * d.y);
      T = axis(d, L, w / 2, h / 2, 0.5);
      stops = parseStops(args, L);
      return stops && { type: 'GRADIENT_LINEAR', gradientTransform: T, gradientStops: stops };
    }
    if (m[1] === 'radial') {
      var at = pre.split(/\bat\b/), c = position(at[1], w, h), shape = at[0].trim();
      var dx = [c.x, w - c.x], dy = [c.y, h - c.y], rx, ry, size = /closest|farthest/.exec(shape);
      var closest = size && size[0] === 'closest', pick = closest ? Math.min : Math.max;
      var ex = pick(Math.abs(dx[0]), Math.abs(dx[1])), ey = pick(Math.abs(dy[0]), Math.abs(dy[1]));
      var lens = shape.match(/-?[\d.]+(px|%)/g);
      if (lens) {
        rx = /%/.test(lens[0]) ? px(lens[0]) / 100 * w : px(lens[0]);
        ry = lens[1] ? (/%/.test(lens[1]) ? px(lens[1]) / 100 * h : px(lens[1])) : rx;
      } else if (/circle/.test(shape)) {
        rx = ry = /side/.test(shape) ? pick(ex, ey) : Math.sqrt(ex * ex + ey * ey);
      } else {
        var k = /side/.test(shape) ? 1 : Math.SQRT2;
        rx = ex * k; ry = ey * k;
      }
      rx = Math.max(rx, 0.01); ry = Math.max(ry, 0.01);
      T = [[w / (2 * rx), 0, 0.5 - c.x / (2 * rx)], [0, h / (2 * ry), 0.5 - c.y / (2 * ry)]];
      stops = parseStops(args, rx);
      return stops && { type: 'GRADIENT_RADIAL', gradientTransform: T, gradientStops: stops };
    }
    var from = /from\s+(-?[\d.]+)(deg|turn|rad)/.exec(pre), a0 = 0;
    if (from) a0 = from[2] === 'deg' ? from[1] * Math.PI / 180 : from[2] === 'turn' ? from[1] * 2 * Math.PI : +from[1];
    var cc = position((pre.split(/\bat\b/)[1] || '').trim(), w, h);
    d = { x: Math.sin(a0), y: -Math.cos(a0) };
    T = axis(d, Math.max(w, h), cc.x, cc.y, 0.5);
    stops = parseStops(args, 360);
    return stops && { type: 'GRADIENT_ANGULAR', gradientTransform: T, gradientStops: stops };

    function axis(dir, len, cx, cy, mid) {
      var ux = dir.x, uy = dir.y, vx = -dir.y, vy = dir.x;
      return [
        [w * ux / len, h * uy / len, mid - (cx * ux + cy * uy) / len],
        [w * vx / len, h * vy / len, mid - (cx * vx + cy * vy) / len]
      ];
    }
  }

  function parseShadows(str, inner) {
    if (!str || str === 'none') return [];
    return splitTop(str, ',').map(function (s) {
      var parts = splitTop(s, ' '), nums = [], col = null, inset = false;
      parts.forEach(function (p) {
        if (p === 'inset') inset = true;
        else if (/^-?[\d.]+(px)?$/.test(p)) nums.push(px(p));
        else col = parseColor(p) || col;
      });
      if (!col || col.a === 0 || (!nums[0] && !nums[1] && !nums[2] && !nums[3])) return null;
      return {
        type: inset || inner ? 'INNER_SHADOW' : 'DROP_SHADOW', color: col,
        offset: { x: nums[0] || 0, y: nums[1] || 0 }, radius: nums[2] || 0, spread: nums[3] || 0,
        visible: true, blendMode: 'NORMAL'
      };
    }).filter(Boolean).reverse();
  }

  // ---------- geometry ----------

  var shift = 0; // vertical offset for content pinned to the bottom of the screen
  function rectOf(r) { return { x: r.left, y: r.top + shift, w: r.width, h: r.height }; }
  function union(list) {
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    list.forEach(function (r) {
      x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y);
      x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h);
    });
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  var AX = {
    H: { s: 'x', l: 'w', cs: 'y', cl: 'h', p0: 'l', p1: 'r', c0: 't', c1: 'b' },
    V: { s: 'y', l: 'h', cs: 'x', cl: 'w', p0: 't', p1: 'b', c0: 'l', c1: 'r' }
  };
  /** Group items whose spans overlap along one axis. */
  function cluster(items, s, l) {
    var sorted = items.slice().sort(function (a, b) { return a[s] - b[s]; }), out = [], end = -Infinity;
    sorted.forEach(function (it) {
      if (!out.length || it[s] >= end - 2) out.push([it]); else out[out.length - 1].push(it);
      end = Math.max(end, it[s] + it[l]);
    });
    return out;
  }

  function blankFrame(name, r) {
    return { type: 'frame', name: name, x: r.x, y: r.y, w: r.w, h: r.h, fills: [], children: [], meta: {} };
  }

  /**
   * Work out auto-layout for `frame` given its in-flow items.
   * Returns false when the items overlap in a way auto-layout can't express;
   * the caller then keeps fixed positions for that one frame.
   */
  function arrange(frame, pad, items, hint) {
    hint = hint || {};
    if (!items.length) return false;
    var box = { x: frame.x + pad.l, y: frame.y + pad.t, w: frame.w - pad.l - pad.r, h: frame.h - pad.t - pad.b };
    var dir = null, rows, i;

    if (items.length === 1) dir = hint.dir || 'V';
    else if (hint.dir && !hint.wrap) {
      dir = hint.dir;
      var a0 = AX[dir];
      items = items.slice().sort(function (a, b) { return a[a0.s] - b[a0.s]; });
    } else {
      rows = cluster(items, 'y', 'h');
      if (hint.wrap && hint.dir === 'H' && rows.length > 1 && tryWrap()) return true;
      if (rows.length > 1) { items = rows.map(function (g) { return g.length > 1 ? group(g, 'Row') : g[0]; }); dir = 'V'; }
      else {
        var cols = cluster(items, 'x', 'w');
        if (cols.length < 2) return false;
        items = cols.map(function (g) { return g.length > 1 ? group(g, 'Column') : g[0]; }); dir = 'H';
      }
    }

    function group(list, name) {
      var u = union(list), g;
      if (name === 'Row') { u.x = Math.min(u.x, box.x); u.w = Math.max(u.w, box.x + box.w - u.x); }
      g = blankFrame(name, u);
      if (!arrange(g, { t: 0, r: 0, b: 0, l: 0 }, list, { grid: hint.grid, align: hint.align, justify: hint.justify })) g.children = list;
      return g;
    }

    function tryWrap() {
      var gap = null, cross = null, ok = true, prevBottom = null;
      if (items.some(function (it) { return it.meta.grow; })) return false;
      rows.forEach(function (row) {
        row.sort(function (a, b) { return a.x - b.x; });
        if (!near(row[0].x, box.x)) ok = false;
        var top = row[0].y, bot = 0;
        row.forEach(function (it, n) {
          if (!near(it.y, top)) ok = false;
          bot = Math.max(bot, it.y + it.h);
          if (n) { var g = it.x - row[n - 1].x - row[n - 1].w; if (gap === null) gap = g; else if (!near(g, gap)) ok = false; }
        });
        if (prevBottom !== null) { var c = top - prevBottom; if (cross === null) cross = c; else if (!near(c, cross)) ok = false; }
        prevBottom = bot;
      });
      if (!ok || gap < 0 || cross < 0) return false;
      frame.children = [].concat.apply([], rows);
      frame.children.forEach(function (c) { c.meta.cls = 's'; });
      frame.layout = {
        dir: 'H', wrap: true, gap: round(gap || 0), crossGap: round(cross || 0), pad: padOut(pad),
        primary: 'MIN', counter: 'MIN', fitMain: false, fitCross: near(prevBottom, box.y + box.h)
      };
      return true;
    }

    var A = AX[dir], n = items.length, start = box[A.s], end = start + box[A.l];
    var lead = items[0][A.s] - start, lastIt = items[n - 1], trail = end - (lastIt[A.s] + lastIt[A.l]);
    var gaps = [], min = 0;
    for (i = 1; i < n; i++) gaps.push(items[i][A.s] - items[i - 1][A.s] - items[i - 1][A.l]);
    if (gaps.length) min = Math.min.apply(null, gaps);
    if (lead < -TOL) return false;
    var uniform = gaps.every(function (g) { return near(g, min); });
    pad = { t: pad.t, r: pad.r, b: pad.b, l: pad.l };

    // --- main axis
    var primary = 'MIN', j = hint.justify || '';
    var wantsCenter = /center|around|evenly/.test(j) || hint.center || (dir === 'H' && hint.textAlign === 'center');
    var wantsEnd = /end|right/.test(j) || (dir === 'H' && /right|end/.test(hint.textAlign || ''));
    if (/space-between/.test(j) && n > 1 && uniform && near(lead, 0) && near(trail, 0) && !items.some(function (it) { return it.meta.grow; })) primary = 'SPACE_BETWEEN';
    else if (wantsCenter && lead > 0.5 && near(lead, trail, 2)) primary = 'CENTER';
    else if (wantsEnd && lead > TOL && near(trail, 0)) primary = 'MAX';
    else if (lead > 0.5) { pad[A.p0] += lead; lead = 0; }

    // --- cross axis: classify every item against the content box
    var c0 = box[A.cs], c1 = c0 + box[A.cl], count = { s: 0, e: 0, c: 0 }, counter = 'MIN', k;
    // Blocks that all share the same side margins: use padding on the container.
    var m0 = items[0][A.cs] - c0, m1 = c1 - items[0][A.cs] - items[0][A.cl];
    if (dir === 'V' && m0 >= 0 && m1 >= 0 && m0 + m1 > TOL && items.every(function (x) { return x.meta.stretch && near(x.x - c0, m0) && near(c1 - x.x - x.w, m1); })) {
      pad.l += m0; pad.r += m1; c0 += m0; c1 -= m1;
    }
    for (i = 0; i < n; i++) {
      var it = items[i], lo = it[A.cs] - c0, hi = c1 - it[A.cs] - it[A.cl];
      if (lo < -TOL) return false;
      it.meta.lo = lo;
      it.meta.hi = hi;
      it.meta.cls = near(lo, 0) && near(hi, 0) ? 'fill' : dir === 'V' && it.meta.stretch && hi > 0 ? 'm' : near(lo, 0) ? 's' : near(lo, hi, 2) ? 'c' : near(hi, 0) ? 'e' : 'o';
      if (count[it.meta.cls] !== undefined) count[it.meta.cls]++;
    }
    var offs = items.filter(function (x) { return /[om]/.test(x.meta.cls); }).length;
    if (dir === 'H' && /baseline/.test(hint.align || '') && (offs || count.s + count.c + count.e < n)) {
      counter = 'BASELINE';
      items.forEach(function (x) { if (x.meta.cls !== 'fill' || n > 1) x.meta.cls = 's'; });
    } else {
      var best = /center/.test(hint.align || '') ? 'c' : /end/.test(hint.align || '') ? 'e' : 's';
      for (k in count) if (count[k] > count[best]) best = k;
      counter = best === 'c' ? 'CENTER' : best === 'e' ? 'MAX' : 'MIN';
      // Short rounding differences inside a row of mixed heights: accept them.
      items = items.map(function (x) {
        var want = x.meta.cls === 'fill' || x.meta.cls === best;
        return want ? x : wrapCross(x);
      });
    }

    function wrapCross(x) {
      var r = { x: x.x, y: x.y, w: x.w, h: x.h }; r[A.cs] = c0; r[A.cl] = c1 - c0;
      var f = blankFrame(labelOf(x) + ' position', r), cls = x.meta.cls, p = { t: 0, r: 0, b: 0, l: 0 };
      if (cls === 'o' || cls === 'm') p[A.c0] = round(x.meta.lo);
      if (cls === 'm') p[A.c1] = round(x.meta.hi);
      f.children = [x];
      f.meta = { cls: 'fill', grow: x.meta.grow, autoStart: x.meta.autoStart };
      if (cls === 'm') x.meta.grow = true; // fills the row between its margins
      x.meta.cls = 's';
      f.layout = {
        dir: dir === 'V' ? 'H' : 'V', gap: 0, pad: p, counter: 'MIN',
        primary: cls === 'c' ? 'CENTER' : cls === 'e' ? 'MAX' : 'MIN', fitMain: false, fitCross: true
      };
      return f;
    }

    // --- uneven gaps: pick one spacing, the rest becomes padding
    if (!uniform) {
      // Prefer the most common gap, if tighter spots can give up some padding.
      var tally = {}, common = null;
      gaps.forEach(function (g) { var key = Math.round(g); tally[key] = (tally[key] || 0) + 1; if (tally[key] > 1 && (common === null || tally[key] > tally[Math.round(common)])) common = g; });
      if (common !== null && common > min + TOL) {
        var give = [], fits = gaps.every(function (g, q) {
          var need = common - g; if (need <= TOL) return true;
          var pv = items[q]; if (pv.type !== 'frame' || !pv.layout || pv.meta.visual || pv.clip || pv.meta['fix' + dir] || pv.layout.pad[A.p1] < need) return false;
          give.push([pv, need]); return true;
        });
        if (fits) {
          give.forEach(function (gv) { gv[0].layout.pad[A.p1] = round(gv[0].layout.pad[A.p1] - gv[1]); gv[0][A.l] -= gv[1]; });
          gaps = gaps.map(function (g) { return Math.max(g, common); }); min = common;
        }
      }
      for (i = 1; i < n; i++) {
        var extra = gaps[i - 1] - min;
        if (near(extra, 0)) continue;
        var t = items[i], push = t.meta.autoStart && near(trail, 0);
        if (!push && t.type === 'frame' && t.layout && !t.meta.visual && !t.clip) {
          t.layout.pad[A.p0] = round(t.layout.pad[A.p0] + extra); t[A.s] -= extra; t[A.l] += extra;
          continue;
        }
        var rr = { x: t.x, y: t.y, w: t.w, h: t.h }; rr[A.s] -= extra; rr[A.l] += extra;
        var w = blankFrame(labelOf(t) + ' spacing', rr), wp = { t: 0, r: 0, b: 0, l: 0 };
        if (!push) wp[A.p0] = round(extra);
        w.meta = { cls: t.meta.cls, grow: push || t.meta.grow };
        t.meta.cls = 'fill';
        w.children = [t];
        w.layout = { dir: dir, gap: 0, pad: wp, primary: push ? 'MAX' : 'MIN', counter: 'MIN', fitMain: !push, fitCross: true };
        items[i] = w;
      }
    }

    // --- grid and table rows: equal columns stretch, otherwise the widest does
    if (hint.grid && dir === 'H' && n > 1) {
      var full = near(lead, 0) && near(trail, 0), ws = items.map(function (x) { return x.w; }), max = Math.max.apply(null, ws);
      var equal = ws.every(function (v) { return near(v, max, 2); });
      items.forEach(function (x) { x.meta.grow = full && (equal || x.w === max); if (!x.meta.grow) x.meta.fixedMain = true; });
    }

    frame.children = items;
    frame.layout = {
      noStretch: dir === 'H' && !/^(|normal|stretch)$/.test(hint.align || ''),
      dir: dir, gap: primary === 'SPACE_BETWEEN' ? 0 : round(min), pad: padOut(pad), primary: primary, counter: counter,
      fitMain: near(lead, 0) && near(trail, 0) && primary !== 'SPACE_BETWEEN' && !items.some(function (x) { return x.meta.grow; }),
      fitCross: items.some(function (x) { return near(x[A.cl], box[A.cl]); })
    };
    return true;
  }
  function labelOf(n) { return n.name || (n.chars || 'Layer').replace(/\s+/g, ' ').slice(0, 24); }
  function padOut(p) {
    function f(v) { return Math.max(0, round(v)); }
    return { t: f(p.t), r: f(p.r), b: f(p.b), l: f(p.l) };
  }

  /** Decide Fixed / Hug / Fill for every layer, from the top down. */
  function sizeTree(node, sh, sv) {
    node.sizeH = sh; node.sizeV = sv;
    if (node.type !== 'frame') return;
    var L = node.layout;
    function natural(c, ax) {
      if (c.type === 'text') return ax === 'H' ? (c.lines > 1 || c.truncate || c.fixedWidth ? 'FIXED' : 'HUG') : 'HUG';
      if (c.type !== 'frame' || !c.layout || c.meta['fix' + ax]) return 'FIXED';
      return (c.layout.dir === ax ? c.layout.fitMain : c.layout.fitCross) && !c.meta.keep ? 'HUG' : 'FIXED';
    }
    if (!L) { node.children.forEach(function (c) { sizeTree(c, natural(c, 'H'), natural(c, 'V')); }); return; }
    var main = L.dir, cross = main === 'H' ? 'V' : 'H';
    var pm = main === 'H' ? sh : sv, pc = main === 'H' ? sv : sh, A = AX[main];
    var flow = node.children.filter(function (c) { return !c.absolute; }), definer = null;
    if (pc === 'HUG') definer = flow.slice().sort(function (a, b) { var d = b[A.cl] - a[A.cl]; return Math.abs(d) > TOL || cross === 'V' ? d : (b.ink || b.w) - (a.ink || a.w); })[0];
    node.children.forEach(function (c) {
      var m = natural(c, main), x = natural(c, cross);
      if (!c.absolute) {
        if (c.meta.grow && pm !== 'HUG') m = 'FILL';
        else if (c.meta.fixedMain) m = 'FIXED';
        if (c.meta.cls === 'fill' && c !== definer && !L.wrap && c.type !== 'svg' && L.counter !== 'BASELINE' && !c.meta['px' + cross] && !(cross === 'V' && (c.type === 'text' || L.noStretch))) x = 'FILL';
      }
      sizeTree(c, main === 'H' ? m : x, main === 'H' ? x : m);
    });
  }

  // ---------- reading the page ----------

  var REPLACED = /^(svg|img|canvas|video|iframe|object|embed|input|textarea|select|button|progress|meter|hr)$/;
  var SKIP = /^(script|style|link|meta|title|head|template|noscript|source|track|datalist|option|optgroup|base|param)$/;

  function create(win, warn) {
    var doc = win.document, jobs = [], vh = win.innerHeight;
    var cs = function (el, pseudo) { return win.getComputedStyle(el, pseudo || null); };

    function typed(el, prop) {
      try { var v = el.computedStyleMap().get(prop); return v ? String(v) : ''; } catch (e) { return ''; }
    }

    // --- page preparation: things geometry can't be read through directly

    var timeline = null;
    function prepare(keepMotion) {
      // Record animations if wanted, then leave the page in its resting state.
      timeline = Motion.capture(win, keepMotion, parseColor, warn);
      var all = Array.prototype.slice.call(doc.body ? doc.body.querySelectorAll('*') : []);
      all.unshift(doc.body);
      // ::before / ::after become real elements so they can be measured.
      all.forEach(function (el) {
        if (el.closest('svg') || REPLACED.test(el.tagName.toLowerCase()) && el.tagName !== 'BUTTON') return;
        ['::before', '::after'].forEach(function (which) { realisePseudo(el, which); });
      });
      // Rotation is stored on the layer, so measure elements un-rotated.
      all.forEach(function (el) {
        var s = cs(el), tr = s.transform, rot = 0;
        if (tr && tr !== 'none') {
          var m = /^matrix\(([^)]+)\)/.exec(tr);
          if (m) {
            var v = m[1].split(',').map(Number);
            rot = Math.atan2(v[1], v[0]) * 180 / Math.PI;
            if (Math.abs(rot) > 0.1) {
              var sx = Math.sqrt(v[0] * v[0] + v[1] * v[1]), sy = Math.sqrt(v[2] * v[2] + v[3] * v[3]);
              // Figma turns layers about their centre, so allow for another turning point.
              var og = s.transformOrigin.split(' ').map(px), ox = og[0] - el.offsetWidth / 2 || 0, oy = og[1] - el.offsetHeight / 2 || 0;
              var tx = v[4] - (v[0] * ox + v[2] * oy) + sx * ox, ty = v[5] - (v[1] * ox + v[3] * oy) + sy * oy;
              el.style.setProperty('transform', 'matrix(' + [sx, 0, 0, sy, tx, ty].join(',') + ')', 'important');
              el.__rot = rot;
            }
          }
        }
        if (s.rotate && s.rotate !== 'none' && /^-?[\d.]+deg$/.test(s.rotate)) {
          el.style.setProperty('rotate', 'none', 'important');
          el.__rot = (el.__rot || 0) + px(s.rotate);
        }
      });
    }

    /** Value a counter has at this pseudo-element, from counter-set / counter-reset nearby. */
    function counterValue(name, p, el) {
      function find(list, def) {
        var parts = (list || 'none').trim().split(/\s+/);
        for (var i = 0; i < parts.length; i++) if (parts[i] === name) { var v = parseInt(parts[i + 1], 10); return isNaN(v) ? (def || 0) : v; }
        return null;
      }
      // Only counters set right here: ones that count across siblings (list numbers) stay skipped.
      var s = cs(el), v = find(p.counterSet);
      if (v === null) v = find(p.counterReset);
      if (v === null) { v = find(s.counterSet); if (v === null) v = find(s.counterReset); if (v !== null && find(s.counterIncrement) !== null) v += find(s.counterIncrement, 1); }
      if (v !== null && find(p.counterIncrement) !== null) v += find(p.counterIncrement, 1);
      return v;
    }
    var counterStyles = null;
    function formatCounter(n, style) {
      style = style || 'decimal';
      if (counterStyles === null) {
        counterStyles = {};
        Array.prototype.forEach.call(doc.styleSheets, function (sh) {
          var rules; try { rules = sh.cssRules; } catch (e) { return; }
          Array.prototype.forEach.call(rules || [], function (r) { if (r.type === 11 || r.constructor && r.constructor.name === 'CSSCounterStyleRule') counterStyles[r.name] = r; });
        });
      }
      var pad = 0, padChar = '0', rule = counterStyles[style];
      if (rule) {
        var pm = (rule.pad || '').match(/(\d+)\s*(?:"([^"]*)"|'([^']*)')?/);
        if (pm) { pad = +pm[1]; padChar = pm[2] !== undefined ? pm[2] : pm[3] !== undefined ? pm[3] : '0'; }
        var sys = (rule.system || '').match(/extends\s+([\w-]+)/);
        style = sys ? sys[1] : rule.system && rule.system !== 'extends' ? '' : 'decimal';
        if (!style) return null;
      }
      var neg = n < 0, a = Math.abs(n), out;
      if (style === 'decimal' || style === 'decimal-leading-zero') out = String(a);
      else if (/^(lower|upper)-(alpha|latin)$/.test(style)) { out = ''; for (var k = a; k > 0; k = Math.floor((k - 1) / 26)) out = String.fromCharCode(97 + (k - 1) % 26) + out; out = out || String(a); }
      else if (/^(lower|upper)-roman$/.test(style) && a > 0 && a < 4000) {
        out = ''; [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']].forEach(function (q) { while (a >= q[0]) { out += q[1]; a -= q[0]; } });
      } else if (style === 'none') out = '';
      else return null;
      if (/^upper/.test(style)) out = out.toUpperCase();
      if (style === 'decimal-leading-zero') pad = Math.max(pad, 2);
      while (out.length < pad && padChar) out = padChar + out;
      return (neg ? '-' : '') + out;
    }
    /** Text of content built from strings and counter() calls, or null when it can't be worked out. */
    function counterText(content, p, el) {
      var re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|counter\(\s*([\w-]+)\s*(?:,\s*([\w-]+)\s*)?\)|(\S+)/g, out = '', m;
      while ((m = re.exec(content))) {
        if (m[1] !== undefined || m[2] !== undefined) out += (m[1] !== undefined ? m[1] : m[2]).replace(/\\(["'\\])/g, '$1');
        else if (m[3]) {
          var v = counterValue(m[3], p, el), f = v === null ? null : formatCounter(v, m[4]);
          if (f === null) return null;
          out += f;
        } else return null; // counters(), attr() and friends
      }
      return out;
    }

    function realisePseudo(el, which) {
      var p = cs(el, which), content = p.content;
      if (!content || content === 'none' || content === 'normal' || p.display === 'none') return;
      var text = '';
      if (/^\s*(url|image|linear-gradient|radial-gradient|attr)\(/.test(content) && !/counter/.test(content)) return; // images
      if (/counters?\(/.test(content)) {
        text = counterText(content, p, el);
        if (text === null) return;
      } else {
        var m = content.match(/"(?:[^"\\]|\\.)*"/g);
        if (m) text = m.map(function (q) { return q.slice(1, -1).replace(/\\(["\\])/g, '$1'); }).join('');
        else if (!/^["']/.test(content)) return;
      }
      var kids = Array.prototype.slice.call(el.children), before = kids.map(function (k) { return rectOf(k.getBoundingClientRect()); });
      var box0 = rectOf(el.getBoundingClientRect());
      var span = doc.createElement('span'), css = '';
      for (var i = 0; i < p.length; i++) css += p[i] + ':' + p.getPropertyValue(p[i]) + ';';
      span.style.cssText = css;
      // A computed width on an in-flow inline box is already resolved; let text size itself.
      if (p.display === 'inline') { span.style.width = 'auto'; span.style.height = 'auto'; }
      span.style.animation = 'none';
      if (el.__pseudoMotion && el.__pseudoMotion[which]) span.__motion = el.__pseudoMotion[which];
      if (text) span.textContent = text;
      span.setAttribute('data-layer', which === '::before' ? 'Before' : 'After');
      var off = which === '::before' ? 'data-no-before' : 'data-no-after';
      el.setAttribute(off, '');
      if (which === '::before') el.insertBefore(span, el.firstChild); else el.appendChild(span);
      var moved = kids.some(function (k, n) {
        var r = rectOf(k.getBoundingClientRect());
        return !near(r.x, before[n].x) || !near(r.y, before[n].y) || !near(r.w, before[n].w) || !near(r.h, before[n].h);
      }) || !near(rectOf(el.getBoundingClientRect()).h, box0.h);
      if (moved) { el.removeChild(span); el.removeAttribute(off); warn('A few decorative CSS details (::before / ::after) were skipped'); }
    }

    // --- visuals

    function bytesFrom(img, w, h) {
      return new Promise(function (res) {
        var k = Math.min(1, 4096 / Math.max(w, h, 1)), c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        c.toBlob(function (b) { b ? b.arrayBuffer().then(function (a) { res(new Uint8Array(a)); }) : res(null); }, 'image/png');
      });
    }
    /** Queue an image. Falls back to a grey box when it can't be read. */
    function imageFill(src, mode, ready) {
      var fill = { type: 'IMAGE', scaleMode: mode, bytes: null };
      jobs.push(new Promise(function (res) {
        var settled = false;
        function fail() {
          if (settled) return; settled = true;
          // Many sites only let their own pages read an image. Figma can still fetch it by address.
          if (/^https?:/.test(src)) fill.url = src;
          else warn('Some images are separate files on your computer, so they are grey boxes. Ask for images to be embedded in the HTML');
          res();
        }
        setTimeout(fail, 10000);
        function use(img, w, h) {
          if (!w || !h) return fail();
          try { bytesFrom(img, w, h).then(function (b) { if (settled) return; if (!b) return fail(); settled = true; fill.bytes = b; res(); }, fail); } catch (e) { fail(); }
        }
        if (ready) return use(ready, ready.naturalWidth || ready.width, ready.naturalHeight || ready.height);
        var im = new Image();
        if (!/^(data|blob):/.test(src)) im.crossOrigin = 'anonymous';
        im.onload = function () { use(im, im.naturalWidth || 512, im.naturalHeight || 512); };
        im.onerror = fail;
        im.src = src;
      }));
      return fill;
    }
    function scaleMode(fit) { return fit === 'contain' || fit === 'scale-down' ? 'FIT' : 'FILL'; }

    function backgrounds(s, w, h) {
      var fills = [], c = parseColor(s.backgroundColor);
      if (c && c.a > 0) fills.push(solid(c));
      if (s.backgroundImage && s.backgroundImage !== 'none') {
        var sizes = splitTop(s.backgroundSize, ',');
        splitTop(s.backgroundImage, ',').map(function (layer, i) {
          var size = sizes[i % sizes.length], url = /^url\(["']?([\s\S]*?)["']?\)$/.exec(layer);
          if (url) return imageFill(url[1], scaleMode(size));
          var cell = size.split(' ').map(px);
          if (/px/.test(size) && cell[0] < w - 1 && !/^repeating/.test(layer)) return tile(layer, cell[0], cell[1] || cell[0]);
          if (/^repeating/.test(layer)) { warn('Repeating stripes were skipped'); return null; }
          var g = parseGradient(layer, w, h);
          if (!g) warn('One or more unusual gradients were skipped');
          return g;
        }).reverse().forEach(function (f) { if (f) fills.push(f); });
      }
      return fills;
    }

    /** A small repeating gradient, such as a dot grid, becomes a tiled image. */
    function tile(layer, w, h) {
      var g = parseGradient(layer, w, h), K = 4;
      if (!g || w < 1 || h < 1 || w * h > 250000) { warn('One or more background patterns were skipped'); return null; }
      var c = document.createElement('canvas'); c.width = Math.round(w * K); c.height = Math.round(h * K);
      var x = c.getContext('2d'), img = x.createImageData(c.width, c.height), T = g.gradientTransform, st = g.gradientStops;
      for (var j = 0, o = 0; j < c.height; j++) for (var i = 0; i < c.width; i++, o += 4) {
        var nx = (i + 0.5) / c.width, ny = (j + 0.5) / c.height, u = T[0][0] * nx + T[0][1] * ny + T[0][2], v = T[1][0] * nx + T[1][1] * ny + T[1][2];
        var t = g.type === 'GRADIENT_LINEAR' ? u : g.type === 'GRADIENT_RADIAL' ? 2 * Math.sqrt((u - 0.5) * (u - 0.5) + (v - 0.5) * (v - 0.5)) : (Math.atan2(v - 0.5, u - 0.5) / (2 * Math.PI) + 1) % 1;
        var k = 0; while (k < st.length - 1 && t > st[k + 1].position) k++;
        var a = st[k], b = st[Math.min(k + 1, st.length - 1)], span = b.position - a.position, f = t <= a.position ? 0 : span > 0 ? Math.min(1, (t - a.position) / span) : 1;
        ['r', 'g', 'b', 'a'].forEach(function (q, n) { img.data[o + n] = 255 * (a.color[q] + (b.color[q] - a.color[q]) * f); });
      }
      x.putImageData(img, 0, 0);
      var fill = imageFill('', 'TILE', c); fill.scalingFactor = 1 / K;
      return fill;
    }

    /** CSS fades (mask-image) become a Figma mask layer underneath the content. */
    function applyMask(node, s) {
      var m = s.maskImage || s.webkitMaskImage;
      if (!m || m === 'none' || node.w < 1 || node.h < 1) return;
      var g = splitTop(m, ',').length === 1 ? parseGradient(m, node.w, node.h) : null;
      if (!g) { warn('One or more image masks were skipped'); return; }
      var part = function (name, fills) { var f = blankFrame(name, node); f.type = 'image'; f.fills = fills; f.absolute = true; f.sizeH = f.sizeV = 'FIXED'; f.constraints = { horizontal: 'STRETCH', vertical: 'STRETCH' }; return f; };
      var add = [part('Fade', [g])]; add[0].mask = true;
      if (node.fills.length) { add.push(part('Background', node.fills)); node.fills = []; }
      node.children = add.concat(node.children);
      node.clip = true;
    }

    function radii(s, w, h) {
      var r = ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'].map(function (k) {
        var v = s['border' + k + 'Radius'].split(' ')[0];
        return /%$/.test(v) ? px(v) / 100 * Math.min(w, h) : px(v);
      });
      var f = Math.min(1, w / Math.max(r[0] + r[1], r[2] + r[3], 0.01), h / Math.max(r[0] + r[3], r[1] + r[2], 0.01));
      return r.map(function (v) { return round(v * f); });
    }

    function visuals(node, el, s) {
      node.fills = s.webkitBackgroundClip === 'text' || s.backgroundClip === 'text' ? [] : backgrounds(s, node.w, node.h);
      var sides = ['Top', 'Right', 'Bottom', 'Left'].map(function (k) {
        var c = parseColor(s['border' + k + 'Color']), on = !/none|hidden/.test(s['border' + k + 'Style']);
        return { w: on && c && c.a > 0 ? px(s['border' + k + 'Width']) : 0, c: c, style: s['border' + k + 'Style'] };
      });
      var top = sides.slice().sort(function (a, b) { return b.w - a.w; })[0];
      if (top.w > 0) {
        node.strokes = [solid(top.c)];
        node.strokeWeights = sides.map(function (x) { return x.w; });
        if (top.style === 'dashed') node.dash = [top.w * 3, top.w * 3];
        if (top.style === 'dotted') node.dash = [top.w, top.w];
      }
      var r = radii(s, node.w, node.h);
      if (r.some(Boolean)) node.radius = r;
      var fx = parseShadows(s.boxShadow), blur = /blur\(([\d.]+)px\)/;
      var m = blur.exec(s.filter || ''); if (m && +m[1]) fx.push({ type: 'LAYER_BLUR', blurType: 'NORMAL', radius: +m[1] * 2, // Figma's blur value is twice the CSS one
        visible: true });
      var drop = /drop-shadow\((.*)\)/.exec(s.filter || ''); if (drop) fx = fx.concat(parseShadows(drop[1]));
      m = blur.exec(s.backdropFilter || s.webkitBackdropFilter || '');
      if (m && +m[1]) fx.push({ type: 'BACKGROUND_BLUR', blurType: 'NORMAL', radius: +m[1] * 2, visible: true });
      if (fx.length) node.effects = fx;
      if (+s.opacity < 1) node.opacity = +s.opacity;
      if (/hidden|clip|auto|scroll/.test(s.overflowX + s.overflowY) && el !== doc.body) node.clip = true;
      node.meta.visual = !!(node.fills.length || node.strokes || node.effects || node.opacity !== undefined);
    }

    // --- text

    function textStyle(el) {
      var s = cs(el), st = {
        families: splitTop(s.fontFamily, ',').map(function (f) { return f.replace(/^["']|["']$/g, ''); }),
        weight: +s.fontWeight || 400, italic: /italic|oblique/.test(s.fontStyle), size: px(s.fontSize),
        spacing: s.letterSpacing === 'normal' ? 0 : px(s.letterSpacing),
        textCase: s.textTransform === 'uppercase' ? 'UPPER' : s.textTransform === 'lowercase' ? 'LOWER' : s.textTransform === 'capitalize' ? 'TITLE' : 'ORIGINAL'
      };
      var fill = parseColor(s.webkitTextFillColor) || parseColor(s.color), clip = el;
      st.fills = fill ? [solid(fill)] : [];
      if (!fill || fill.a === 0) {
        // Gradient text: the colour lives on a background clipped to the text.
        while (clip && clip.nodeType === 1) {
          var b = cs(clip);
          if (b.webkitBackgroundClip === 'text' || b.backgroundClip === 'text') {
            var r = clip.getBoundingClientRect(), bg = backgrounds(b, r.width, r.height);
            if (bg.length) st.fills = bg;
            break;
          }
          clip = clip.parentElement;
        }
      }
      for (var p = el; p && p.nodeType === 1 && !st.deco; p = p.parentElement) {
        var d = cs(p).textDecorationLine;
        st.deco = /underline/.test(d) ? 'UNDERLINE' : /line-through/.test(d) ? 'STRIKETHROUGH' : '';
        if (!/^inline$/.test(cs(p).display)) break;
      }
      return st;
    }

    /** Inline content with no box of its own can live inside one text layer. */
    function plainInline(el, loose) {
      var tag = el.tagName.toLowerCase();
      if (tag === 'br') return true;
      if (REPLACED.test(tag)) return false;
      var s = cs(el);
      if (s.display !== 'inline' || /absolute|fixed/.test(s.position) || el.__rot || el.__motion) return false;
      if (!loose) {
        var c = parseColor(s.backgroundColor);
        var clipText = s.webkitBackgroundClip === 'text' || s.backgroundClip === 'text';
        if (!clipText && ((c && c.a > 0) || s.backgroundImage !== 'none')) return false;
        if (px(s.borderTopWidth) + px(s.borderBottomWidth) + px(s.borderLeftWidth) + px(s.borderRightWidth) + px(s.paddingLeft) + px(s.paddingRight) + px(s.marginLeft) + px(s.marginRight) > 0) return false;
      }
      return Array.prototype.every.call(el.children, function (k) { return plainInline(k, loose); });
    }

    function lineCount(rects) {
      var list = rects.filter(function (r) { return r.width > 0.01 && r.height > 0; }).sort(function (a, b) { return a.top - b.top; }), n = 0, bottom = -Infinity;
      list.forEach(function (r) { if (r.top + r.height / 2 > bottom) { n++; bottom = r.bottom; } else bottom = Math.max(bottom, Math.min(r.bottom, bottom + 1)); });
      return n;
    }

    /** Build one text layer from a run of inline DOM nodes. */
    function textRun(nodes, owner) {
      var chars = '', segs = [], rects = [], texts = [], os = cs(owner), pending = false;
      (function walk(list, parent) {
        list.forEach(function (nd) {
          if (nd.nodeType === 1) {
            if (nd.tagName === 'BR') { chars = chars.replace(/ $/, '') + '\n'; pending = false; if (segs.length) segs[segs.length - 1].end = chars.length; return; }
            if (cs(nd).display === 'none' || SKIP.test(nd.tagName.toLowerCase())) return;
            return walk(Array.prototype.slice.call(nd.childNodes), nd);
          }
          if (nd.nodeType !== 3 || !nd.data) return;
          var ws = cs(parent).whiteSpace, t = nd.data;
          if (/^pre|break-spaces/.test(ws) && ws !== 'pre-line') t = t.replace(/\r\n?/g, '\n');
          else {
            t = ws === 'pre-line' ? t.replace(/[ \t]*\n[ \t]*/g, '\n').replace(/[ \t]+/g, ' ') : t.replace(/[ \t\r\n\f]+/g, ' ');
            if (!chars || /[ \n]$/.test(chars)) t = t.replace(/^ /, '');
          }
          if (!t) return;
          var from = chars.length; chars += t;
          segs.push({ start: from, end: chars.length, el: parent });
          var rg = doc.createRange(); rg.selectNodeContents(nd); texts.push(nd);
          rects = rects.concat(Array.prototype.slice.call(rg.getClientRects()));
        });
      })(nodes, owner);
      var trimmed = /^pre/.test(os.whiteSpace) ? chars.replace(/\n$/, '') : chars.replace(/[ \n]+$/, '');
      rects = rects.filter(function (r) { return r.width > 0.01; });
      if (!trimmed.trim() || !rects.length) return null;
      segs = segs.filter(function (g) { return g.start < trimmed.length; });
      segs.forEach(function (g) { g.end = Math.min(g.end, trimmed.length); g.style = textStyle(g.el); delete g.el; });
      // merge neighbours with identical styling
      segs = segs.reduce(function (out, g) {
        var p = out[out.length - 1];
        if (p && JSON.stringify(p.style) === JSON.stringify(g.style)) p.end = g.end; else out.push(g);
        return out;
      }, []);
      var u = union(rects.map(rectOf)), lines = Math.max(lineCount(rects), trimmed.split('\n').length);
      var lh = os.lineHeight === 'normal' ? null : px(os.lineHeight);
      var h = lh ? lines * lh : u.h;
      var al = os.textAlign;
      return {
        type: 'text', name: '', x: u.x, y: u.y + u.h / 2 - h / 2, w: u.w, h: h, ink: u.w, chars: trimmed, segs: segs, lines: lines,
        lineHeight: lh, align: /center/.test(al) ? 'CENTER' : /right|end/.test(al) ? 'RIGHT' : al === 'justify' ? 'JUSTIFIED' : 'LEFT', meta: {},
        minW: minContent(owner, os, texts, u.w, lines)
      };
    }

    /**
     * A flex or grid item with min-width: auto never gets narrower than its
     * longest word in the browser. Figma has no such floor, so a Fill text
     * squeezed by its neighbours wraps letter by letter. Give it the floor.
     */
    function minContent(owner, os, texts, inkW, lines) {
      var par = owner.parentElement, ps = par && cs(par);
      if (!ps || !/flex|grid/.test(ps.display) || os.minWidth !== 'auto' || !/visible|clip/.test(os.overflowX)) return 0;
      if (/nowrap|pre$/.test(os.whiteSpace) || os.textWrapMode === 'nowrap') return lines === 1 ? round(inkW) : 0;
      var widest = 0, rg = doc.createRange();
      texts.forEach(function (nd) {
        var re = /\S+/g, m;
        while ((m = re.exec(nd.data))) {
          rg.setStart(nd, m.index); rg.setEnd(nd, m.index + m[0].length);
          widest = Math.max(widest, rg.getBoundingClientRect().width);
        }
      });
      return round(Math.min(widest, inkW));
    }

    // --- naming

    var NAMES = { header: 'Header', nav: 'Navigation', main: 'Main', footer: 'Footer', section: 'Section', aside: 'Sidebar', article: 'Article', button: 'Button', a: 'Link', ul: 'List', ol: 'List', li: 'List item', form: 'Form', label: 'Label', table: 'Table', thead: 'Table head', tbody: 'Table body', tr: 'Table row', td: 'Cell', th: 'Header cell', input: 'Input', select: 'Select', textarea: 'Text area', img: 'Image', svg: 'Icon', hr: 'Divider', figure: 'Figure' };
    function nameOf(el) {
      var tag = el.tagName.toLowerCase(), own = el.getAttribute('data-layer') || el.getAttribute('aria-label') || (tag === 'img' && el.getAttribute('alt')) || el.id;
      if (!own && el.classList.length) {
        own = Array.prototype.filter.call(el.classList, function (c) { return /^[a-z][a-z-_]{2,}$/i.test(c) && !/^(flex|grid|block|inline|hidden|relative|absolute|fixed|sticky|container|w-|h-|p-|m-|bg-|text-|font-|border|rounded|shadow|items-|justify-|gap-|space-|overflow|min-|max-|mx-|my-|mt-|mb-|px-|py-|col-|row-|transition|cursor|css-)/.test(c); })[0];
        if (own) own = own.replace(/[-_]+/g, ' ');
      }
      var base = own || NAMES[tag] || 'Frame';
      base = base.charAt(0).toUpperCase() + base.slice(1);
      if (tag === 'button') { var t = (el.textContent || '').replace(/\s+/g, ' ').trim(); if (t && t.length < 28) base = 'Button / ' + t; }
      return base.slice(0, 60);
    }

    // --- svg

    var SVG_PROPS = ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit', 'fill-rule', 'clip-rule', 'opacity', 'fill-opacity', 'stroke-opacity', 'stop-color', 'stop-opacity', 'font-size', 'font-family', 'font-weight', 'text-anchor', 'letter-spacing'];
    var COLOR_PROPS = { fill: 'fill-opacity', stroke: 'stroke-opacity', 'stop-color': 'stop-opacity' };
    var SVGNS = 'http://www.w3.org/2000/svg';

    function svgMarkup(svg, w, h) {
      var copy = svg.cloneNode(true);
      (function bake(src, dst) {
        if (src.nodeType !== 1) return;
        var s = cs(src);
        if (s.display === 'none' && !/^(defs|symbol|lineargradient|radialgradient|stop|clippath|mask|pattern|style|title|desc|filter|marker)$/i.test(src.tagName)) { dst.setAttribute('display', 'none'); return; }
        SVG_PROPS.forEach(function (p) {
          if (/^(font|text-anchor|letter)/.test(p) && !/^(text|tspan)$/i.test(src.tagName)) return;
          if (/^stop/.test(p) && !/^stop$/i.test(src.tagName)) return;
          var v = s.getPropertyValue(p);
          if (!v) return;
          if (COLOR_PROPS[p] && v !== 'none' && !/^url/.test(v)) {
            var c = parseColor(v); if (!c) return;
            v = hex(c);
            if (c.a < 1) { dst.setAttribute(COLOR_PROPS[p], c.a * (parseFloat(s.getPropertyValue(COLOR_PROPS[p])) || 1)); dst.__fade = true; }
          }
          if (/-opacity$/.test(p) && dst.__fade) return;
          if (p === 'stroke-dasharray' && v !== 'none') v = v.replace(/px/g, '');
          if (p === 'letter-spacing' && v === 'normal') return;
          dst.setAttribute(p, v.replace(/px$/, ''));
        });
        dst.removeAttribute('style'); dst.removeAttribute('class');
        for (var i = 0; i < src.childNodes.length; i++) bake(src.childNodes[i], dst.childNodes[i]);
      })(svg, copy);

      // <use> often points at a sprite elsewhere in the page: copy it in.
      Array.prototype.slice.call(copy.querySelectorAll('use')).forEach(function (u) {
        var id = (u.getAttribute('href') || u.getAttribute('xlink:href') || '').slice(1), target = id && doc.getElementById(id);
        if (!target) return;
        var g = doc.createElementNS(SVGNS, 'g'), x = px(u.getAttribute('x')), y = px(u.getAttribute('y')), tr = (u.getAttribute('transform') || '') + ' translate(' + x + ' ' + y + ')';
        var vb = (target.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number), own = (copy.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
        if (vb.length === 4 && /symbol|svg/i.test(target.tagName)) {
          var uw = px(u.getAttribute('width')) || own[2] || w, uh = px(u.getAttribute('height')) || own[3] || h, k = Math.min(uw / vb[2], uh / vb[3]);
          tr += ' translate(' + (uw - vb[2] * k) / 2 + ' ' + (uh - vb[3] * k) / 2 + ') scale(' + k + ') translate(' + -vb[0] + ' ' + -vb[1] + ')';
        }
        ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin'].forEach(function (p) { if (u.getAttribute(p)) g.setAttribute(p, u.getAttribute(p)); });
        g.setAttribute('transform', tr.trim());
        (/symbol|svg/i.test(target.tagName) ? Array.prototype.slice.call(target.childNodes) : [target]).forEach(function (c) { g.appendChild(c.cloneNode(true)); });
        // Inherited colours inside the sprite resolve against the icon itself.
        Array.prototype.forEach.call(g.querySelectorAll('[fill=currentColor],[stroke=currentColor]'), function (e) {
          var cc = hex(parseColor(cs(svg).color) || { r: 0, g: 0, b: 0 });
          if (e.getAttribute('fill') === 'currentColor') e.setAttribute('fill', cc);
          if (e.getAttribute('stroke') === 'currentColor') e.setAttribute('stroke', cc);
        });
        u.parentNode.replaceChild(g, u);
      });
      Array.prototype.slice.call(copy.querySelectorAll('style,script,title,desc,animate,animateTransform,foreignObject')).forEach(function (n) { n.parentNode.removeChild(n); });
      if (!copy.getAttribute('viewBox')) copy.setAttribute('viewBox', '0 0 ' + (px(svg.getAttribute('width')) || w) + ' ' + (px(svg.getAttribute('height')) || h));
      copy.setAttribute('width', round(w)); copy.setAttribute('height', round(h));
      copy.removeAttribute('opacity');
      copy.setAttribute('xmlns', SVGNS);
      return new XMLSerializer().serializeToString(copy);
    }

    // --- elements

    function place(node, el, s) {
      var m = node.meta;
      if (el.hasAttribute && el.hasAttribute('data-ll-tap') && node.tap === undefined) node.tap = +el.getAttribute('data-ll-tap');
      m.grow = px(s.flexGrow) > 0;
      m.z = s.zIndex === 'auto' ? 0 : +s.zIndex || 0;
      m.positioned = s.position !== 'static';
      var tw = typed(el, 'width'), th = typed(el, 'height'), par = el.parentElement, pd = par ? cs(par).display : 'block';
      m.pxH = /px$/.test(tw); m.pxV = /px$/.test(th);
      // A block in normal flow takes its parent's width; it never shrinks to its content.
      var flowBlock = !/flex|grid/.test(pd) && /^(block|flex|grid|list-item|flow-root)$/.test(s.display) && s.float === 'none' && !node.absolute && !/absolute|fixed/.test(s.position) && el.tagName !== 'BUTTON';
      m.stretch = flowBlock && tw === 'auto' && (s.maxWidth === 'none' || node.w < px(s.maxWidth) - 1);
      m.fixH = (tw && tw !== 'auto' && !/content/.test(tw)) || flowBlock; m.fixV = m.pxV;
      if (/absolute|fixed/.test(s.position)) {
        node.absolute = true;
        var auto = function (p) { return typed(el, p) === 'auto'; };
        node.constraints = {
          horizontal: !auto('left') && !auto('right') ? 'STRETCH' : auto('left') && !auto('right') ? 'MAX' : 'MIN',
          vertical: !auto('top') && !auto('bottom') ? 'STRETCH' : auto('top') && !auto('bottom') ? 'MAX' : 'MIN'
        };
        // Pinned to both sides (a full-width bar or sheet): its size comes from the page, not its content.
        if (node.constraints.horizontal === 'STRETCH') m.fixH = true;
        if (node.constraints.vertical === 'STRETCH') m.fixV = true;
      }
      if (el.__rot) node.rotation = el.__rot;
      if (el.__motion) {
        node.motion = el.__motion;
        m.visual = true; // keeps the layer's own box: no merging, no borrowed padding
        if (node.motion.w) m.pxH = m.fixH = true;
        if (node.motion.h) m.pxV = m.fixV = true;
      }
      if (+s.opacity < 1 && node.opacity === undefined) node.opacity = +s.opacity;
      return node;
    }

    /** QR codes, heatmaps and pixel art: dozens of plain boxes become one drawing. */
    function mosaic(el, node) {
      var kids = Array.prototype.slice.call(el.children);
      if (kids.length < 40 || /\S/.test(ownText(el))) return null;
      var boxes = [];
      for (var i = 0; i < kids.length; i++) {
        var k = kids[i], c = cs(k), r = k.getBoundingClientRect();
        if (k.childNodes.length || k.__motion || k.__rot || REPLACED.test(k.tagName.toLowerCase()) || c.backgroundImage !== 'none' || px(c.borderTopWidth) || c.boxShadow !== 'none' || r.width > 40 || r.height > 40) return null;
        var f = parseColor(c.backgroundColor);
        if (f && f.a > 0 && c.display !== 'none' && c.visibility === 'visible' && +c.opacity > 0) boxes.push({ r: rectOf(r), c: f, o: f.a * c.opacity, q: radii(c, r.width, r.height)[0] });
      }
      if (!boxes.length) return null;
      var u = union(boxes.map(function (b) { return b.r; }));
      var svg = '<svg xmlns="' + SVGNS + '" width="' + round(u.w) + '" height="' + round(u.h) + '" viewBox="0 0 ' + round(u.w) + ' ' + round(u.h) + '">' + boxes.map(function (b) {
        return '<rect x="' + round(b.r.x - u.x) + '" y="' + round(b.r.y - u.y) + '" width="' + round(b.r.w) + '" height="' + round(b.r.h) + '"' + (b.q ? ' rx="' + b.q + '"' : '') + ' fill="' + hex(b.c) + '"' + (b.o < 1 ? ' fill-opacity="' + round(b.o) + '"' : '') + '/>';
      }).join('') + '</svg>';
      return { type: 'svg', name: 'Pattern', x: u.x, y: u.y, w: u.w, h: u.h, svg: svg, meta: {} };
    }

    function formText(el, s, node) {
      var tag = el.tagName.toLowerCase(), type = (el.type || '').toLowerCase(), ph = false, t = '';
      if (tag === 'select') t = el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent.trim() : '';
      else if (/checkbox|radio|range|color|file|image/.test(type)) {
        if (s.appearance !== 'none' && !node.fills.length) {
          var ac = parseColor(s.accentColor) || { r: 0.15, g: 0.39, b: 0.92, a: 1 };
          node.fills = [solid(el.checked ? ac : { r: 1, g: 1, b: 1, a: 1 })];
          node.strokes = [solid(el.checked ? ac : { r: 0.46, g: 0.46, b: 0.46, a: 1 })]; node.strokeWeights = [1, 1, 1, 1];
          node.radius = type === 'radio' ? [99, 99, 99, 99] : [3, 3, 3, 3];
        }
        return null;
      } else { t = type === 'password' ? '\u2022'.repeat((el.value || '').length) : el.value || ''; if (!t) { t = el.placeholder || ''; ph = true; } }
      if (!t) return null;
      var st = textStyle(el), area = tag === 'textarea';
      if (ph) { var pc = parseColor(cs(el, '::placeholder').color); if (pc) st.fills = [solid(pc)]; }
      var lh = s.lineHeight === 'normal' ? null : px(s.lineHeight), h = lh || st.size * 1.21;
      var x = node.x + px(s.borderLeftWidth) + px(s.paddingLeft), w = node.w - px(s.borderLeftWidth) - px(s.paddingLeft) - px(s.paddingRight) - px(s.borderRightWidth);
      var y = area ? node.y + px(s.borderTopWidth) + px(s.paddingTop) : node.y + (node.h - h) / 2;
      return { type: 'text', name: '', x: x, y: y, w: w, h: h, chars: t, segs: [{ start: 0, end: t.length, style: st }], lines: 1, fixedWidth: true, lineHeight: lh, align: /center/.test(s.textAlign) ? 'CENTER' : /right|end/.test(s.textAlign) ? 'RIGHT' : 'LEFT', meta: { grow: !area } };
    }

    function visit(el) {
      var old = shift;
      if (cs(el).position === 'fixed') {
        var b = el.getBoundingClientRect();
        if (near(b.bottom, vh, 2) && b.height < vh - 2) shift = pageH - b.bottom;
      }
      try { return read(el); } finally { shift = old; }
    }

    function read(el) {
      var tag = el.tagName.toLowerCase();
      if (SKIP.test(tag)) return null;
      var s = cs(el);
      if (s.display === 'none' || s.contentVisibility === 'hidden') return null;
      var r = rectOf(el.getBoundingClientRect());
      var hidden = s.visibility !== 'visible';

      if (tag === 'svg') {
        if (hidden || r.w < 0.5 || r.h < 0.5) return null;
        var icon = { type: 'svg', name: nameOf(el), x: r.x, y: r.y, w: r.w, h: r.h, svg: svgMarkup(el, r.w, r.h), meta: {} };
        return place(icon, el, s);
      }

      var node = blankFrame(nameOf(el), r);
      if (!hidden) visuals(node, el, s); else if (/hidden|clip|auto|scroll/.test(s.overflowX)) node.clip = true;

      if (/^(img|canvas|video|iframe|object|embed)$/.test(tag)) {
        if (hidden || r.w < 0.5 || r.h < 0.5) return null;
        node.type = 'image';
        if (tag === 'img') node.fills.push(el.complete && el.naturalWidth ? imageFill(el.currentSrc || el.src, scaleMode(s.objectFit), /^(data|blob):/.test(el.currentSrc || el.src) ? el : null) : imageFill(el.src || 'data:,', scaleMode(s.objectFit)));
        else if (tag === 'canvas') node.fills.push(imageFill('', 'FILL', el));
        else if (!node.fills.length) node.fills.push({ type: 'IMAGE', scaleMode: 'FILL', bytes: null });
        return place(node, el, s);
      }

      var pad = {
        t: px(s.borderTopWidth) + px(s.paddingTop), r: px(s.borderRightWidth) + px(s.paddingRight),
        b: px(s.borderBottomWidth) + px(s.paddingBottom), l: px(s.borderLeftWidth) + px(s.paddingLeft)
      };

      if (/^(input|textarea|select)$/.test(tag)) {
        if (el.type === 'hidden' || hidden) return null;
        var ft = formText(el, s, node);
        if (ft) arrange(node, tag === 'textarea' ? pad : { t: 0, b: 0, l: pad.l, r: pad.r }, [ft], { dir: tag === 'textarea' ? 'V' : 'H', align: 'center' });
        node.meta.keep = true;
        return place(node, el, s);
      }

      var dots = hidden ? null : mosaic(el, node);
      if (dots) { node.children = [dots]; arrange(node, pad, [dots], { align: 'center', justify: 'center' }) ; node.meta.keep = true; return place(node, el, s); }

      var flex = /flex/.test(s.display), grid = /grid/.test(s.display), flow = [], abs = [];
      collect(el, flow, abs, el, flex || grid, hidden);

      // Nothing to show: skip spacers and empty wrappers.
      if (!flow.length && !abs.length && (!node.meta.visual || r.w < 0.5 || r.h < 0.5)) {
        if (r.w < 0.5 || r.h < 0.5 || hidden) return null;
        if (!node.meta.visual && !el.__motion) { node.spacer = true; return place(node, el, s); }
      }

      if (!flex && !grid) {
        var edge = r.y + pad.t;
        flow.forEach(function (f) { if (f.meta.run && near(f.y, edge, 2.5)) f.y = edge; edge = f.y + f.h; });
      }
      var only = flow.length === 1 && !abs.length ? flow[0] : null, block = !flex && !grid;
      if (only && only.type === 'text' && only.meta.run) {
        if (block) { // the text owns the full width of its block, so alignment and wrapping carry over
          only.x = r.x + pad.l; only.w = Math.max(only.w, r.w - pad.l - pad.r);
          var ch = r.h - pad.t - pad.b;
          if (near(ch, only.h, 1.5)) only.y = r.y + pad.t;
          if (!only.lineHeight && ch > only.h && only.lines === 1 && ch < only.h * 1.6) { only.y = r.y + pad.t; only.h = ch; }
        }
        var clamp = s.webkitLineClamp && s.webkitLineClamp !== 'none' ? +s.webkitLineClamp : 0;
        if (clamp || (s.textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth)) {
          only.truncate = clamp || 1; only.lines = only.truncate; only.x = r.x + pad.l; only.w = r.w - pad.l - pad.r;
          if (only.lineHeight) only.h = only.truncate * only.lineHeight; else only.h = Math.min(only.h, r.h);
          only.y = r.y + pad.t; delete node.clip;
        }
        if (!node.meta.visual && !node.clip && !(pad.t + pad.r + pad.b + pad.l) && near(only.h, r.h, 2)) {
          only.x = r.x; only.w = r.w; only.meta = {};
          return place(only, el, s);
        }
      }

      var laid = arrange(node, pad, flow, {
        dir: flex ? (/column/.test(s.flexDirection) ? 'V' : 'H') : null, wrap: /^wrap/.test(s.flexWrap) && flex,
        justify: flex ? s.justifyContent : grid ? s.justifyItems : '', align: flex || grid ? s.alignItems : '',
        textAlign: block ? s.textAlign : '', center: tag === 'button' || (grid && /center/.test(s.placeItems + s.alignContent + s.justifyContent)),
        grid: grid || /^table/.test(s.display)
      });
      if (!laid) node.children = flow;
      if (laid && node.clip && flow.some(function (c) { return c.x + c.w > r.x + r.w + TOL || c.y + c.h > r.y + r.h + TOL; })) node.meta.keep = true;

      // Absolute layers go back in at the right depth.
      abs.forEach(function (a) {
        if (a.meta.z < 0) { node.children.unshift(a); return; }
        var at = node.children.length;
        for (var i = 0; i < node.children.length; i++) {
          var c = node.children[i];
          if (c.meta.order > a.meta.order && c.meta.positioned && c.meta.z >= a.meta.z || c.meta.z > a.meta.z) { at = i; break; }
        }
        node.children.splice(at, 0, a);
      });

      applyMask(node, s);
      place(node, el, s);
      if (el === doc.body) node.meta.isBody = true;
      // A plain wrapper around a single same-sized layer adds nothing.
      if (!node.meta.visual && !node.clip && !node.rotation && node.children.length === 1) {
        var c = node.children[0];
        if (!c.absolute && near(c.x, node.x) && near(c.y, node.y) && near(c.w, node.w) && near(c.h, node.h) && !(c.type === 'text')) {
          var keep = node.meta; c.meta.grow = keep.grow; c.meta.z = keep.z; c.meta.positioned = keep.positioned || c.meta.positioned;
          if (node.absolute) { c.absolute = true; c.constraints = node.constraints; }
          return c;
        }
      }
      return node;
    }

    var order = 0;
    /** Gather an element's children: text runs, in-flow boxes, absolute boxes. */
    function collect(el, flow, abs, owner, blockify, hidden) {
      var run = [], prevAutoEnd = false, loose = false;
      if (!blockify) {
        var boxed = Array.prototype.some.call(el.children, function (c) { return !plainInline(c) && plainInline(c, true); });
        if (boxed) {
          var rg = doc.createRange(); rg.selectNodeContents(el);
          // Highlighted words in a wrapping paragraph: keep one editable text layer.
          if (Array.prototype.every.call(el.children, function (c) { return plainInline(c, true); }) && /\S/.test(ownText(el)) && lineCount(Array.prototype.slice.call(rg.getClientRects())) > 1) {
            loose = true; warn('Highlights behind words inside paragraphs were dropped to keep the text editable');
          }
        }
      }
      function flush() {
        if (run.length && !hidden) {
          var t = textRun(run, el);
          if (t) { t.meta.run = true; t.meta.order = order++; flow.push(t); }
        }
        run = [];
      }
      Array.prototype.forEach.call(el.childNodes, function (nd) {
        if (nd.nodeType === 3) { run.push(nd); return; }
        if (nd.nodeType !== 1) return;
        var tag = nd.tagName.toLowerCase();
        if (SKIP.test(tag)) return;
        var s = cs(nd);
        if (s.display === 'none') return;
        if (!blockify && plainInline(nd, loose)) { run.push(nd); return; }
        if (s.display === 'contents') { flush(); collect(nd, flow, abs, owner, blockify, hidden); return; }
        // An unstyled inline wrapper around mixed content (a link with an icon): look through it.
        if (s.display === 'inline' && !nd.__motion && !REPLACED.test(tag) && !px(s.paddingLeft) && !px(s.borderTopWidth) && !px(s.borderBottomWidth) && !((parseColor(s.backgroundColor) || { a: 0 }).a) && !/absolute|fixed/.test(s.position)) {
          flush(); collect(nd, flow, abs, owner, false, hidden); return;
        }
        var out = /absolute|fixed/.test(s.position);
        if (!out) flush();
        var node = visit(nd);
        if (!node) return;
        node.meta.order = order++;
        if (out) { abs.push(node); return; }
        var v = blockify && /column/.test(cs(el).flexDirection);
        node.meta.autoStart = blockify && (prevAutoEnd || typed(nd, v ? 'margin-top' : 'margin-left') === 'auto');
        prevAutoEnd = typed(nd, v ? 'margin-bottom' : 'margin-right') === 'auto';
        if (s.display === 'list-item' && s.listStyleType !== 'none') marker(nd, node, s);
        if (node.spacer && !node.meta.grow) return; // invisible spacer: its size shows up as a gap
        flow.push(node);
      });
      flush();
    }
    function ownText(el) { return Array.prototype.map.call(el.childNodes, function (n) { return n.nodeType === 3 ? n.data : ''; }).join(''); }

    function marker(li, node, s) {
      if (node.type !== 'frame' && node.type !== 'text') return;
      var sibs = Array.prototype.filter.call(li.parentNode.children, function (c) { return c.tagName === 'LI'; });
      var label = /decimal/.test(s.listStyleType) ? (sibs.indexOf(li) + 1) + '.' : /circle/.test(s.listStyleType) ? '\u25E6' : '\u2022';
      var st = textStyle(li), mc = parseColor(cs(li, '::marker').color); if (mc) st.fills = [solid(mc)];
      var lh = s.lineHeight === 'normal' ? st.size * 1.21 : px(s.lineHeight), w = st.size * 0.62 * label.length;
      var t = { type: 'text', name: 'Marker', absolute: true, x: node.x - w - st.size * 0.4, y: node.y, w: w, h: lh, chars: label, segs: [{ start: 0, end: label.length, style: st }], lines: 1, lineHeight: lh, align: 'LEFT', meta: {} };
      if (node.type === 'text') { // give the text a frame so the bullet has somewhere to live
        var inner = Object.assign({}, node); inner.meta = {};
        Object.keys(node).forEach(function (k) { if (!/^(x|y|w|h|meta)$/.test(k)) delete node[k]; });
        node.type = 'frame'; node.name = 'List item'; node.fills = []; node.children = [];
        arrange(node, { t: 0, r: 0, b: 0, l: 0 }, [inner], {});
      }
      node.children.push(t);
    }

    var pageH = vh;

    /** Names the design already uses for its colours, e.g. --brand-green: #0b6b4b. */
    function colorNames() {
      var root = win.getComputedStyle(doc.documentElement), seen = {}, names = {};
      (function read(rules) {
        Array.prototype.forEach.call(rules || [], function (r) {
          if (r.style && /(^|,)\s*(:root|html|:host|body)\b/.test(r.selectorText || '')) for (var i = 0; i < r.style.length; i++) if (/^--/.test(r.style[i])) seen[r.style[i]] = r.style.getPropertyValue(r.style[i]).trim();
          if (r.cssRules) read(r.cssRules);
        });
      })([].concat.apply([], Array.prototype.map.call(doc.styleSheets, function (sh) { try { return Array.prototype.slice.call(sh.cssRules); } catch (e) { return []; } })));
      Object.keys(seen).forEach(function (k) {
        var v = root.getPropertyValue(k).trim() || seen[k], c = /^(#|rgb|hsl|okl|lab|lch|color|[a-z]+$)/i.test(v) ? parseColor(v) : null;
        if (!c || c.a < 0.999) return;
        var label = k.replace(/^--(color-|colour-|clr-|c-)?/, '').replace(/[-_]+/g, ' ').trim();
        if (label && !names[hex(c)]) names[hex(c)] = label.charAt(0).toUpperCase() + label.slice(1);
      });
      return names;
    }

    function run(title, keepMotion) {
      prepare(keepMotion);
      var body = doc.body, hs = cs(doc.documentElement), w = win.innerWidth;
      pageH = Math.max(doc.documentElement.scrollHeight, body.scrollHeight, 1);
      var contentH = Math.max(body.getBoundingClientRect().bottom + px(cs(body).marginBottom), 0);
      // Short designs shouldn't become a tall empty page.
      // ...unless something pinned to the screen (a sheet, a bar) sits below the content.
      var pinned = Array.prototype.some.call(body.querySelectorAll('*'), function (e) { var st = cs(e); if (st.position !== 'fixed' || st.display === 'none' || st.visibility !== 'visible') return false; var b = e.getBoundingClientRect(); return b.height > 0 && b.bottom > contentH + 1; });
      if (contentH > 0 && contentH < vh && pageH <= vh && !pinned && !doc.querySelector('[data-keep-height]')) pageH = Math.ceil(contentH);
      var node = visit(body);
      if (!node) node = blankFrame('Body', { x: 0, y: 0, w: w, h: 1 });
      var root = blankFrame(title, { x: 0, y: 0, w: w, h: pageH });
      var bodyBg = cs(body), bg = backgrounds(hs, w, pageH);
      if (!bg.length) { bg = backgrounds(bodyBg, w, pageH); if (node.type === 'frame' && node.meta.isBody) { node.fills = []; node.meta.visual = !!(node.strokes || node.effects); } }
      if (!bg.some(function (f) { return f.type === 'SOLID' && f.opacity === 1; })) bg.unshift(solid({ r: 1, g: 1, b: 1, a: 1 }));
      root.fills = bg; root.clip = true; root.meta.visual = true;
      if (!arrange(root, { t: 0, r: 0, b: 0, l: 0 }, [node], {})) root.children = [node];
      // Merge the body into the page frame when it is only a layout holder.
      if (node.type === 'frame' && node.layout && !node.meta.visual && !node.clip && near(node.x, 0) && near(node.y, 0) && near(node.w, w)) {
        root.children = node.children; root.layout = node.layout;
        if (!near(node.h, pageH)) root.layout.fitMain = root.layout.dir === 'V' ? false : root.layout.fitMain;
      }
      sizeTree(root, 'FIXED', root.layout && (root.layout.dir === 'V' ? root.layout.fitMain : root.layout.fitCross) ? 'HUG' : 'FIXED');
      if (timeline && timeline.count) root.timeline = timeline;
      root.colorNames = colorNames();
      return Promise.all(jobs).then(function () { relative(root, 0, 0); return root; });
    }

    /** Page coordinates to parent coordinates; drop working data. */
    function relative(n, ox, oy) {
      var ax = n.x, ay = n.y;
      n.x = round(ax - ox); n.y = round(ay - oy); n.w = round(n.w); n.h = round(n.h);
      delete n.meta; delete n.spacer; delete n.ink;
      if (n.children) n.children.forEach(function (c) { relative(c, ax, ay); });
    }

    /** A lone SVG file: no page frame, just the drawing. */
    function runSvg(title) {
      var svg = doc.querySelector('svg');
      if (!svg) throw new Error('No <svg> was found in this file.');
      var vb = (svg.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
      var w = /%/.test(svg.getAttribute('width') || '') ? 0 : px(svg.getAttribute('width')), h = /%/.test(svg.getAttribute('height') || '') ? 0 : px(svg.getAttribute('height'));
      if (!w && !h) { w = vb[2] || 300; h = vb[3] || 150; } else if (!w) w = vb[2] ? h * vb[2] / vb[3] : h; else if (!h) h = vb[2] ? w * vb[3] / vb[2] : w;
      return Promise.resolve({ type: 'svg', name: title, x: 0, y: 0, w: w, h: h, sizeH: 'FIXED', sizeV: 'FIXED', svg: svgMarkup(svg, w, h) });
    }

    return { run: run, runSvg: runSvg };
  }

  return { create: create, parseColor: parseColor, parseGradient: parseGradient };
})();
