/*
 * design.js - gets a dropped design ready to render.
 *
 *  - opens .zip exports
 *  - puts the images, styles and scripts a page keeps in separate files back into it
 *  - fills in Claude Design pages (<x-dc>), which are templates until code runs
 */
var Design = (function () {
  'use strict';

  var MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf' };
  var extOf = function (p) { return (/\.([a-z0-9]+)$/i.exec(p) || ['', ''])[1].toLowerCase(); };
  var textOf = function (bytes) { return new TextDecoder().decode(bytes); };

  // ---------- zip ----------

  /** Read a .zip. Returns [{ path, bytes }]. */
  function unzip(buffer) {
    var v = new DataView(buffer), u = new Uint8Array(buffer), end = u.length - 22, out = [];
    while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
    if (end < 0) return Promise.reject(new Error('This .zip file could not be opened.'));
    var n = v.getUint16(end + 10, true), at = v.getUint32(end + 16, true), total = 0;
    for (var i = 0; i < n && v.getUint32(at, true) === 0x02014b50; i++) {
      var method = v.getUint16(at + 10, true), size = v.getUint32(at + 20, true), full = v.getUint32(at + 24, true), nl = v.getUint16(at + 28, true), xl = v.getUint16(at + 30, true), cl = v.getUint16(at + 32, true), local = v.getUint32(at + 42, true);
      var path = textOf(u.subarray(at + 46, at + 46 + nl));
      at += 46 + nl + xl + cl; total += full;
      if (/\/$|(^|\/)(__MACOSX|node_modules|\.git)\//.test(path)) continue;
      if (total > 300e6) return Promise.reject(new Error('This .zip file is too large to open here.'));
      var from = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
      out.push(inflate(path, method, u.slice(from, from + size)));
    }
    return Promise.all(out);
  }
  function inflate(path, method, data) {
    if (method === 0) return { path: path, bytes: data };
    if (method !== 8) return Promise.reject(new Error('This .zip file uses a format that is not supported.'));
    return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer().then(function (b) { return { path: path, bytes: new Uint8Array(b) }; });
  }

  // ---------- separate files ----------

  function isLocal(url) { return !!url && !/^([a-z][a-z0-9+.-]*:|\/\/|#|\{\{)/i.test(url); }
  function resolve(base, url) {
    var parts = base.split('/').slice(0, -1);
    decodeURI(url.split(/[?#]/)[0]).split('/').forEach(function (s) { if (s === '..') parts.pop(); else if (s && s !== '.') parts.push(s); });
    return parts.join('/');
  }
  function dataUrl(path, bytes) {
    var s = '', step = 0x8000;
    for (var i = 0; i < bytes.length; i += step) s += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    return 'data:' + (MIME[extOf(path)] || 'application/octet-stream') + ';base64,' + btoa(s);
  }

  /**
   * files: Map of path -> bytes. Loose files dropped beside the page are found
   * by name. Returns { html, missing, needsJs, width }.
   */
  function prepare(html, path, files) {
    var missing = {}, dc = /<x-dc[\s>]/i.test(html), byName = new Map();
    files.forEach(function (b, p) { byName.set(p.split('/').pop(), p); });
    function find(from, url) {
      var p; try { p = resolve(from, url); } catch (e) { return null; }
      if (files.has(p)) return p;
      return byName.get(p.split('/').pop()) || null;
    }
    function css(text, from) {
      return text.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, function (all, q, url) {
        if (!isLocal(url)) return all;
        var p = find(from, url);
        if (!p) { if (!/woff|ttf|otf|eot/.test(url)) missing[url.split('/').pop()] = 1; return all; }
        return 'url("' + dataUrl(p, files.get(p)) + '")';
      });
    }
    var attr = function (tag, name) { var m = new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i').exec(tag); return m ? m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3] : ''; };

    html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, function (all, attrs) {
      var src = attr(attrs, 'src');
      if (!isLocal(src)) return all;
      if (dc) return ''; // Claude Design's own runtime; replaced below
      var p = find(path, src);
      if (!p) { missing[src.split('/').pop()] = 1; return all; }
      return '<script' + attrs.replace(/\ssrc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, '') + '>' + textOf(files.get(p)).replace(/<\/script/gi, '<\\/script') + '<\/script>';
    });
    html = html.replace(/<link\b[^>]*>/gi, function (tag) {
      var href = attr(tag, 'href'), p;
      if (!/stylesheet/i.test(attr(tag, 'rel')) || !isLocal(href)) return tag;
      p = find(path, href);
      return p ? '<style>' + css(textOf(files.get(p)), p).replace(/<\/style/gi, '<\\/style') + '</style>' : '';
    });
    html = html.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, function (t) { return css(t, path); });
    html = html.replace(/(<(?:img|image|source|video|input)\b[^>]*?\s(?:src|href|xlink:href|poster)\s*=\s*)(["'])([^"']+)\2/gi, function (all, head, q, url) {
      if (!isLocal(url)) return all;
      var p = find(path, url);
      if (!p) { missing[url.split('/').pop()] = 1; return all; }
      return head + q + dataUrl(p, files.get(p)) + q;
    });
    html = html.replace(/\sstyle\s*=\s*"([^"]*url\([^"]*)"/gi, function (all, v) { return ' style="' + css(v, path).replace(/"/g, "'") + '"'; });

    var out = { missing: Object.keys(missing), needsJs: dc, width: 0 };
    if (dc) {
      // Other Claude Design pages this one builds on (<dc-import name="X">), put inside it.
      var defs = '', done = {};
      (function pull(text, depth) {
        var re = /<dc-import\b[^>]*?\sname\s*=\s*["']([\w.-]+)["']/gi, m;
        while ((m = re.exec(text))) {
          var name = m[1];
          if (done[name] || depth > 8) continue;
          done[name] = 1;
          var p = find(path, name + '.dc.html') || find(path, name + '.html');
          if (!p) { missing[name + '.dc.html'] = 1; continue; }
          var sub = prepare(textOf(files.get(p)), p, files).html;
          var body = /<x-dc[^>]*>([\s\S]*)<\/x-dc>/i.exec(sub), code = /<script\b([^>]*data-dc-script[^>]*)>([\s\S]*?)<\/script>/i.exec(sub);
          if (!body) { missing[name + '.dc.html'] = 1; continue; }
          defs += '<template data-dc-def="' + name + '" data-props="' + (code ? attr(code[1], 'data-props') : '{}').replace(/&/g, '&amp;').replace(/"/g, '&quot;') + '">' + body[1] + '</template>';
          if (code) defs += '<script type="text/x-dc-def" data-dc-def="' + name + '">' + code[2] + '<\/script>';
          pull(sub, depth + 1);
        }
      })(html, 0);
      if (defs) { var at = html.search(/<\/body\s*>(?![\s\S]*<\/body)/i); html = at < 0 ? html + defs : html.slice(0, at) + defs + html.slice(at); }
      var m = /"\$preview"\s*:\s*\{[^}]*"width"\s*:\s*(\d+)/.exec(html);
      if (m) out.width = Math.min(4000, Math.max(200, +m[1]));
      var run = '<script>(' + fillTemplate.toString() + ')();<\/script>', close = html.search(/<\/body\s*>(?![\s\S]*<\/body)/i);
      html = close < 0 ? html + run : html.slice(0, close) + run + html.slice(close);
    }
    out.html = html;
    return out;
  }

  // ---------- Claude Design pages ----------

  /**
   * Runs inside the design's own frame. Does the job of Claude Design's
   * support files for a single screen: {{values}}, <sc-for>, <sc-if> and <helmet>.
   */
  function fillTemplate() {
    var tpl = document.querySelector('x-dc'), logic = document.querySelector('script[data-dc-script]');
    if (!tpl) return;
    function hoist(scope) {
      Array.prototype.slice.call(scope.querySelectorAll('helmet')).forEach(function (h) {
        while (h.firstChild) document.head.appendChild(h.firstChild);
        h.remove();
      });
    }
    hoist(tpl);
    // Pages this one imports, by name.
    var defs = {};
    Array.prototype.forEach.call(document.querySelectorAll('template[data-dc-def]'), function (t) {
      var n = t.getAttribute('data-dc-def'), code = document.querySelector('script[data-dc-def="' + n + '"]');
      hoist(t.content);
      defs[n] = { nodes: Array.prototype.slice.call(t.content.childNodes), code: code ? code.textContent : '', spec: t.getAttribute('data-props') || '{}' };
    });
    var React = window.React || { createRef: function () { return { current: null }; }, createElement: function () { return null; } };

    function value(expr, scope) {
      expr = expr.trim();
      if (expr[0] === '!' && expr[1] !== '=') return !value(expr.slice(1), scope);
      if (/^(true|false|null)$/.test(expr)) return expr === 'null' ? null : expr === 'true';
      if (/^-?[\d.]+$/.test(expr)) return +expr;
      var q = /^(["'])([\s\S]*)\1$/.exec(expr); if (q) return q[2];
      return expr.replace(/\[(\w+)\]/g, '.$1').split('.').reduce(function (o, k) { return o === undefined || o === null ? undefined : o[k]; }, scope);
    }
    function whole(s) { var m = /^\s*\{\{([^{}]*)\}\}\s*$/.exec(s); return m && m[1]; }
    function fill(s, scope) { return s.replace(/\{\{([^{}]*)\}\}/g, function (all, e) { var v = value(e, scope); return v === undefined || v === null || v === false ? '' : String(v); }); }
    function cssText(o) { return Object.keys(o).map(function (k) { var v = o[k]; return k.replace(/[A-Z]/g, function (c) { return '-' + c.toLowerCase(); }) + ':' + (typeof v === 'number' && v && !/opacity|weight|index|flex|lineHeight|zoom|order|scale/i.test(k) ? v + 'px' : v); }).join(';'); }

    /** One running component: its template, its logic and its own state. */
    function component(nodes, code, specText, given) {
      var props = {}, self, queued = false, root = document.createElement('div'), kids = new Map();
      root.style.display = 'contents';
      try {
        var spec = JSON.parse(specText || '{}');
        Object.keys(spec).forEach(function (k) { if (k[0] !== '$' && spec[k] && typeof spec[k] === 'object' && 'default' in spec[k]) props[k] = spec[k].default; });
      } catch (e) { /* no settings */ }
      Object.assign(props, given || {});

      function DCLogic(p) { this.props = p || {}; this.state = this.state || {}; }
      DCLogic.prototype.setState = function (next, done) {
        var add = typeof next === 'function' ? next(this.state, this.props) : next;
        this.state = Object.assign({}, this.state, add); later(done);
      };
      DCLogic.prototype.forceUpdate = function (done) { later(done); };
      DCLogic.prototype.renderVals = function () { return {}; };
      function later(done) { if (!queued) { queued = true; setTimeout(function () { queued = false; draw(); if (done) done(); }, 0); } else if (done) setTimeout(done, 0); }

      function build(node, scope, into, key) {
        if (node.nodeType === 3) { into.appendChild(document.createTextNode(fill(node.data, scope))); return; }
        if (node.nodeType !== 1) return;
        var tag = node.tagName.toLowerCase(), list = Array.prototype.slice.call(node.childNodes);
        if (tag === 'sc-for') {
          var items = value(whole(node.getAttribute('list') || '') || '', scope), as = node.getAttribute('as') || 'item';
          Array.prototype.forEach.call(items || [], function (item, i) { var s = Object.create(scope); s[as] = item; s.$index = i; list.forEach(function (k, j) { build(k, s, into, key + '.' + i + '.' + j); }); });
          return;
        }
        if (tag === 'sc-if') {
          var w = whole(node.getAttribute('value') || '');
          if (w !== null && value(w, scope)) list.forEach(function (k, j) { build(k, scope, into, key + '.' + j); });
          return;
        }
        if (tag === 'dc-import') {
          var def = defs[node.getAttribute('name')], given = {};
          if (!def) return;
          Array.prototype.forEach.call(node.attributes, function (a) {
            if (a.name === 'name' || /^hint-/.test(a.name)) return;
            var e = whole(a.value);
            given[a.name] = e !== null ? value(e, scope) : fill(a.value, scope);
          });
          var kid = kids.get(key);
          if (!kid) { kid = component(def.nodes, def.code, def.spec, given); kids.set(key, kid); }
          else kid.update(given);
          into.appendChild(kid.root);
          return;
        }
        var el = node.cloneNode(false);
        Array.prototype.slice.call(node.attributes).forEach(function (a) {
          if (a.value.indexOf('{{') < 0) return;
          var e = whole(a.value), v = e !== null ? value(e, scope) : undefined;
          el.removeAttribute(a.name);
          if (typeof v === 'function') { if (/^on/.test(a.name)) el.addEventListener(a.name.slice(2).toLowerCase(), v); return; }
          if (e !== null && (v === undefined || v === null || v === false)) return;
          if (a.name === 'style' && v && typeof v === 'object') v = cssText(v);
          var name = /^classname$/i.test(a.name) ? 'class' : a.name;
          el.setAttribute(name, e !== null ? (v === true ? '' : String(v)) : fill(a.value, scope));
        });
        list.forEach(function (k, j) { build(k, scope, el, key + '.' + j); });
        into.appendChild(el);
      }

      function draw() {
        var vals = self ? self.renderVals() || {} : {}, next = document.createDocumentFragment(), scope = Object.assign({}, props, vals);
        nodes.forEach(function (n, j) { build(n, scope, next, String(j)); });
        root.replaceChildren(next);
      }

      if (code) {
        var Made = new Function('DCLogic', 'React', code + '\n;return typeof Component === "undefined" ? null : Component;')(DCLogic, React);
        if (Made) self = new Made(props);
        if (self && !self.props) self.props = props;
      }
      draw();
      function mounted() { if (self && self.componentDidMount) self.componentDidMount(); }
      if (given) setTimeout(mounted, 0); // imported: runs once it is on the page
      return {
        root: root, mounted: mounted,
        update: function (given) { Object.assign(props, given); if (self) self.props = props; draw(); }
      };
    }

    var main = component(Array.prototype.slice.call(tpl.childNodes), logic ? logic.textContent : '', logic && logic.getAttribute('data-props'));
    tpl.replaceWith(main.root);
    main.mounted();
  }

  return { unzip: unzip, prepare: prepare };
})();
