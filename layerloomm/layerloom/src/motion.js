/*
 * motion.js - reads CSS and Web Animations from a rendered design.
 *
 * Like extract.js, it doesn't interpret the CSS. It moves each animation to its
 * key moments, asks the browser where the element is, and stores the difference
 * from the element's resting state. Those become keyframes in Figma Motion.
 *
 * Result on each animated element: el.__motion = { time: {x, y, s, r, o, w, h, bg, fg} tracks }
 */
var Motion = (function () {
  'use strict';

  var EPS = 0.001, MAX_LENGTH = 20, MAX_REPEATS = 60;
  var EASE = { linear: null, ease: [0.25, 0.1, 0.25, 1], 'ease-in': [0.42, 0, 1, 1], 'ease-out': [0, 0, 0.58, 1], 'ease-in-out': [0.42, 0, 0.58, 1] };
  var USED = /^(transform|translate|scale|rotate|opacity|width|height|left|top|right|bottom|backgroundColor|color|offset|computedOffset|easing|composite|margin|marginTop|marginLeft|visibility|transformOrigin)$/;
  var num = function (v) { var n = parseFloat(v); return isFinite(n) ? n : 0; };
  var r3 = function (v) { return Math.round(v * 1000) / 1000; };

  /** 'cubic-bezier(...)' or a keyword to control points. null = linear, false = needs sampling. */
  function bezier(str) {
    if (str in EASE) return EASE[str];
    var m = /^cubic-bezier\(([^)]+)\)$/.exec(str || '');
    return m ? m[1].split(',').map(Number) : false;
  }
  // Keyframes are collected per kind of change, so two animations on one element
  // (say, a slide and a blink) don't disturb each other's easing.
  var KINDS = {
    move: /^(transform|translate|scale|rotate|left|top|right|bottom|margin|marginTop|marginLeft|transformOrigin)$/, o: /^(opacity|visibility)$/,
    w: /^width$/, h: /^height$/, bg: /^backgroundColor$/, fg: /^color$/
  };
  function flip(b) { return b && [1 - b[2], 1 - b[3], 1 - b[0], 1 - b[1]]; }

  /**
   * Read every animation, then put the page in its resting state.
   * Returns { duration, loop, count }.
   */
  function capture(win, keep, parseColor, warn) {
    var doc = win.document, groups = new Map(), list = [], skipped = {};
    try { list = doc.getAnimations(); } catch (e) { /* older engine */ }
    list.forEach(function (a) {
      var t = a.effect && a.effect.target, info;
      if (!t) return;
      if (t.closest('svg') && t.tagName.toLowerCase() !== 'svg') { if (keep) warn('Animations inside icons or drawings are not converted yet'); rest([a]); return; }
      var c = a.effect.getComputedTiming(), keys = a.effect.getKeyframes();
      if (!(c.duration > 0) || !keys.length) { rest([a]); return; }
      info = { anim: a, delay: c.delay / 1000, dur: c.duration / 1000, n: c.iterations, dir: c.direction, fill: c.fill, easing: c.easing, keys: keys };
      if (keep) keys.forEach(function (k) {
        Object.keys(k).forEach(function (p) {
          // Shorthands list every sub-property; only ones that really change matter.
          if (USED.test(p) || keys.every(function (q) { return q[p] === k[p]; })) return;
          skipped[p.replace(/[A-Z]/g, function (x) { return '-' + x.toLowerCase(); })] = 1;
        });
      });
      if (!groups.has(t)) groups.set(t, {});
      var slot = a.effect.pseudoElement || '';
      (groups.get(t)[slot] = groups.get(t)[slot] || []).push(info);
    });

    if (Object.keys(skipped).length) warn('These animated properties were skipped: ' + Object.keys(skipped).join(', '));

    // One shared timeline. Endless animations repeat in whole cycles to fill it,
    // so the result loops without a jump.
    var all = [], end = 0, cycle = 0;
    groups.forEach(function (g) { for (var k in g) all = all.concat(g[k]); });
    all.forEach(function (i) {
      if (i.n === Infinity) { cycle = Math.max(cycle, i.dur * (/alternate/.test(i.dir) ? 2 : 1)); end = Math.max(end, i.delay); }
      else end = Math.max(end, i.delay + i.dur * i.n);
    });
    if (cycle) end = Math.max(1, Math.ceil(end / cycle - 1e-6)) * cycle;
    if (end > MAX_LENGTH) { end = MAX_LENGTH; if (keep) warn('Long animations were cut at ' + MAX_LENGTH + ' seconds'); }

    var pose = findPose(), count = 0, raw = [];
    if (keep && end > 0) groups.forEach(function (g, el) {
      for (var slot in g) {
        var rows = {};
        for (var kind in KINDS) rows[kind] = sample(el, slot, g[slot], end, kind);
        raw.push({ el: el, slot: slot, rows: rows });
      }
    });
    rest(list);
    raw.forEach(function (x) {
      var tracks = toTracks(x.rows, state(x.el, x.slot));
      if (!tracks) return;
      count++;
      if (x.slot) { x.el.__pseudoMotion = x.el.__pseudoMotion || {}; x.el.__pseudoMotion[x.slot] = tracks; } else x.el.__motion = tracks;
    });
    return { duration: r3(end), loop: cycle > 0, count: count };

    // ---------- helpers ----------

    /** Pause an endless animation at a moment, skipping ahead past its delay. */
    function hold(a, t, at) {
      var ms = at * 1000;
      while (ms < t.delay) ms += t.duration;
      a.pause(); a.currentTime = ms;
    }

    /**
     * Endless animations have no finished state, and what the CSS says without
     * them can be a frame nobody ever sees (a full-strength flash, say). Pick the
     * moment in the loop that shows the design best, preferring the start.
     */
    function findPose() {
      var loops = [];
      groups.forEach(function (g, el) { for (var slot in g) { var inf = g[slot].filter(function (i) { return i.n === Infinity; }); if (inf.length) loops.push({ el: el, slot: slot, infos: inf }); } });
      if (!loops.length) return 0;
      var len = loops.reduce(function (m, l) { return l.infos.reduce(function (n, i) { return Math.max(n, i.dur * (/alternate/.test(i.dir) ? 2 : 1)); }, m); }, 0), best = 0, top = -Infinity;
      len = Math.min(len, MAX_LENGTH);
      // Where each layer sits without its animation: staying close keeps layouts tidy.
      loops.forEach(function (l) { l.infos.forEach(function (i) { i.anim.cancel(); }); l.home = state(l.el, l.slot); });
      for (var q = 0; q < 24; q++) {
        var at = len * q / 24, score = 0;
        loops.forEach(function (l) {
          l.infos.forEach(function (i) { hold(i.anim, { delay: i.delay * 1000, duration: i.dur * 1000 }, at); });
          var s = state(l.el, l.slot), filled = l.el.childNodes.length > 0 && !l.slot;
          if (Math.abs(s.x - l.home.x) > 1 || Math.abs(s.y - l.home.y) > 1 || Math.abs(s.r - l.home.r) > 1) score -= 0.06;
          // Content should be showing; bare decoration is better gone than half there.
          score += filled ? s.o - Math.min(1, Math.abs(s.sx - 1) * 2) * 0.5 : s.o > 0.95 ? 0.5 : s.o < 0.05 ? 0.4 : 0.2;
        });
        if (score > top + 0.02) { top = score; best = at; }
      }
      return best;
    }

    function rest(anims) {
      anims.forEach(function (a) {
        try {
          var t = a.effect && a.effect.getComputedTiming();
          if (t && t.iterations === Infinity) { if (pose === undefined || !(t.duration > 0)) a.cancel(); else hold(a, t, pose); } else a.finish();
        } catch (e) { try { a.cancel(); } catch (e2) { /* gone */ } }
      });
    }

    /** Where the element is right now, as one transform about its centre plus plain values. */
    function state(el, slot) {
      var s = win.getComputedStyle(el, slot || null), w = num(s.width), h = num(s.height);
      if (s.boxSizing !== 'border-box') {
        w += num(s.paddingLeft) + num(s.paddingRight) + num(s.borderLeftWidth) + num(s.borderRightWidth);
        h += num(s.paddingTop) + num(s.paddingBottom) + num(s.borderTopWidth) + num(s.borderBottomWidth);
      }
      var m = new DOMMatrix(), part = function (v, size) { return /%$/.test(v || '') ? num(v) / 100 * size : num(v); };
      if (s.translate && s.translate !== 'none') { var t = s.translate.split(' '); m = m.translate(part(t[0], w), part(t[1], h)); }
      var turn = 0;
      if (s.rotate && s.rotate !== 'none') { turn = num(s.rotate.split(' ').pop()); m = m.rotate(turn); }
      if (s.scale && s.scale !== 'none') { var k = s.scale.split(' '); m = m.scale(num(k[0]), k[1] === undefined ? num(k[0]) : num(k[1])); }
      if (s.transform && s.transform !== 'none') { if (/3d/.test(s.transform)) warn('3D movement was flattened to 2D'); m = m.multiply(new DOMMatrix(s.transform)); }
      var o = s.transformOrigin.split(' ').map(num), ox = o[0] - w / 2, oy = o[1] - h / 2;
      var sx = Math.sqrt(m.a * m.a + m.b * m.b), det = m.a * m.d - m.b * m.c;
      var moved = s.position !== 'static', side = function (v) { return moved && v !== 'auto' ? num(v) : 0; };
      return {
        x: m.e + ox - (m.a * ox + m.c * oy) + side(s.left) + num(s.marginLeft), y: m.f + oy - (m.b * ox + m.d * oy) + side(s.top) + num(s.marginTop),
        sx: sx, sy: sx ? det / sx : Math.sqrt(m.c * m.c + m.d * m.d), r: Math.atan2(m.b, m.a) * 180 / Math.PI,
        o: s.visibility === 'hidden' ? 0 : +s.opacity, w: w, h: h, bg: parseColor(s.backgroundColor), fg: parseColor(s.color)
      };
    }

    /** Visit all key moments of one element. Each row: time, state, easing into it. */
    function sample(el, slot, infos, total, kind) {
      var part = infos.map(function (i) {
        var keys = i.keys.filter(function (k) { return Object.keys(k).some(function (p) { return KINDS[kind].test(p); }); });
        return keys.length ? Object.assign({}, i, { keys: keys }) : null;
      }).filter(Boolean);
      if (!part.length) return null;
      var marks = {}; // time -> easing used by the stretch that ends there
      function mark(t, ease) {
        if (t < -1e-6 || t > total + 1e-6) return;
        t = Math.round(Math.max(0, Math.min(total, t)) * 10000) / 10000;
        if (!(t in marks) || (ease && !marks[t])) marks[t] = ease || marks[t] || null;
      }
      var spins = kind === 'move' && part.some(function (i) { return i.keys.some(function (k) { return /rotate|matrix/.test(k.transform || '') || k.rotate; }); });
      var still = win.getComputedStyle(el, slot || null), org = still.transformOrigin.split(' ').map(num);
      var swings = spins && (Math.abs(org[0] - num(still.width) / 2) > 1 || Math.abs(org[1] - num(still.height) / 2) > 1);
      mark(0); mark(total);
      part.forEach(function (i) {
        if (i.delay > 0) { mark(i.delay); if (!/backwards|both/.test(i.fill)) mark(i.delay - EPS); }
        var reps = Math.min(MAX_REPEATS, Math.ceil(Math.min(i.n, (total - i.delay) / i.dur) - 1e-6));
        for (var n = 0; n < reps; n++) {
          var start = i.delay + n * i.dur, back = i.dir === 'reverse' || (i.dir === 'alternate' && n % 2) || (i.dir === 'alternate-reverse' && !(n % 2));
          var keys = i.keys.slice().sort(function (a, b) { return a.computedOffset - b.computedOffset; });
          if (n && !/alternate/.test(i.dir)) mark(start - EPS); // the jump back to the beginning
          mark(start);
          for (var k = 0; k < keys.length - 1; k++) {
            var from = keys[k].computedOffset, to = keys[k + 1].computedOffset;
            if (to <= from) continue;
            var e = keys[k].easing !== 'linear' || i.easing === 'linear' || keys.length > 2 ? keys[k].easing : i.easing, b = bezier(e);
            if (back) b = flip(b);
            var a0 = start + (back ? 1 - to : from) * i.dur, a1 = start + (back ? 1 - from : to) * i.dur;
            if (n && !/alternate/.test(i.dir) && Math.abs(a0 - start) < 1e-6) a0 = start;
            // steps() and linear() curves: follow the browser closely instead.
            // So does turning about an off-centre point, where the centre travels along an arc.
            var hold = /^steps?/.test(e), steps = hold && +(/steps\((\d+)/.exec(e) || [0, 1])[1];
            var parts = hold ? Math.min(60, steps) : b === false || swings || (i.easing !== 'linear' && keys.length > 2) ? 16 : 1;
            for (var q = 1; q <= parts; q++) {
              var at = a0 + (a1 - a0) * q / parts, last = Math.abs(at - start - i.dur) < 1e-6 && n < reps - 1 && !/alternate/.test(i.dir);
              mark(last ? at - EPS : at, hold ? 'hold' : parts === 1 && b ? b : 'linear');
            }
          }
        }
        var stop = i.delay + i.dur * i.n;
        if (stop < total && !/forwards|both/.test(i.fill)) { mark(stop - EPS, marks[Math.round(stop * 10000) / 10000]); mark(stop + EPS); }
      });
      infos.forEach(function (i) { i.anim.pause(); });
      function seek(t) { infos.forEach(function (i) { i.anim.currentTime = t * 1000; }); return state(el, slot); }
      var times = Object.keys(marks).map(Number).sort(function (a, b) { return a - b; }), prev = null, angle = 0;
      return times.map(function (t, n) {
        // The very end of a loop must show the finish, not the first frame again.
        var at = n === times.length - 1 && part.some(function (i) { return i.n === Infinity && !/alternate/.test(i.dir); }) ? t - 0.0001 : t;
        if (spins && prev) { // count full turns by following the angle in small steps
          for (var q = 1; q <= 24; q++) { var p = seek(prev.t + (at - prev.t) * q / 24), d = p.r - prev.r; d -= 360 * Math.round(d / 360); angle += d; prev.r = p.r; }
        }
        var st = seek(at);
        if (!prev) { angle = st.r; prev = { r: st.r }; }
        prev.t = at; st.r = spins ? angle : st.r;
        return { t: t, s: st, e: marks[t] };
      });
    }

    function toTracks(rows, base) {
      var out = {}, any = false;
      var kindOf = { x: 'move', y: 'move', r: 'move', s: 'move' };
      function track(name, get, same) {
        var mine = rows[kindOf[name] || name]; if (!mine) return;
        var pts = mine.map(function (r) { return { t: r3(r.t), v: get(r.s), e: r.e === 'linear' ? null : r.e }; });
        // Drop points that change nothing.
        pts = pts.filter(function (p, i) { return !i || i === pts.length - 1 || !(same(pts[i - 1].v, p.v) && same(p.v, pts[i + 1].v)); });
        while (pts.length > 1 && same(pts[pts.length - 1].v, pts[pts.length - 2].v)) pts.pop();
        if (pts.length > 1) { out[name] = pts; any = true; }
      }
      var close = function (tol) { return function (a, b) { return Math.abs(a - b) <= tol; }; };
      var sameColor = function (a, b) { return 'rgba'.split('').every(function (k) { return Math.abs(a[k] - b[k]) < 0.004; }); };
      track('x', function (s) { return r3(s.x - base.x); }, close(0.02));
      track('y', function (s) { return r3(s.y - base.y); }, close(0.02));
      track('r', function (s) { var v = s.r - base.r; return Math.abs(v - Math.round(v)) < 0.03 ? Math.round(v) : r3(v); }, close(0.05));
      var ratio = function (a, b) { return r3(b ? a / b : a); };
      track('s', function (s) { return { x: ratio(s.sx, base.sx), y: ratio(s.sy, base.sy) }; }, function (a, b) { return Math.abs(a.x - b.x) < 0.0015 && Math.abs(a.y - b.y) < 0.0015; });
      track('o', function (s) { return r3(s.o); }, close(0.002));
      if (base.w) track('w', function (s) { return Math.max(0.01, r3(s.w)); }, close(0.05));
      if (base.h) track('h', function (s) { return Math.max(0.01, r3(s.h)); }, close(0.05));
      if (base.bg) track('bg', function (s) { return s.bg || base.bg; }, sameColor);
      if (base.fg) track('fg', function (s) { return s.fg || base.fg; }, sameColor);
      return any ? out : null;
    }
  }

  return { capture: capture, bezier: bezier };
})();
