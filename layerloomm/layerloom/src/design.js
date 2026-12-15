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
    Array.prototype.slice.call(tpl.querySelectorAll('helmet')).forEach(function (h) {
      while (h.firstChild) document.head.appendChild(h.firstChild);
      h.remove();
    });
    var props = {}, self, queued = false, root = document.createElement('div');
    root.style.display = 'contents';
    try {
      var spec = JSON.parse((logic && logic.getAttribute('data-props')) || '{}');
      Object.keys(spec).forEach(function (k) { if (k[0] !== '$' && spec[k] && typeof spec[k] === 'object' && 'default' in spec[k]) props[k] = spec[k].default; });
    } catch (e) { /* no settings */ }

    function DCLogic(p) { this.props = p || {}; this.state = this.state || {}; }
    DCLogic.prototype.setState = function (next, done) {
      var add = typeof next === 'function' ? next(this.state, this.props) : next;
      this.state = Object.assign({}, this.state, add); later(done);
    };
    DCLogic.prototype.forceUpdate = function (done) { later(done); };
    DCLogic.prototype.renderVals = function () { return {}; };
    function later(done) { if (!queued) { queued = true; setTimeout(function () { queued = false; draw(); if (done) done(); }, 0); } else if (done) setTimeout(done, 0); }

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

    function build(node, scope, into) {
      if (node.nodeType === 3) { into.appendChild(document.createTextNode(fill(node.data, scope))); return; }
      if (node.nodeType !== 1) return;
      var tag = node.tagName.toLowerCase(), kids = Array.prototype.slice.call(node.childNodes);
      if (tag === 'sc-for') {
        var list = value(whole(node.getAttribute('list') || '') || '', scope), as = node.getAttribute('as') || 'item';
        Array.prototype.forEach.call(list || [], function (item, i) { var s = Object.create(scope); s[as] = item; s.$index = i; kids.forEach(function (k) { build(k, s, into); }); });
        return;
      }
      if (tag === 'sc-if') {
        var w = whole(node.getAttribute('value') || '');
        if (w !== null && value(w, scope)) kids.forEach(function (k) { build(k, scope, into); });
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
      kids.forEach(function (k) { build(k, scope, el); });
      into.appendChild(el);
    }

    function draw() {
      var vals = self ? self.renderVals() || {} : {}, next = document.createDocumentFragment(), scope = Object.assign({}, props, vals);
      Array.prototype.slice.call(tpl.childNodes).forEach(function (n) { build(n, scope, next); });
      root.replaceChildren(next);
    }

    if (logic) {
      var React = window.React || { createRef: function () { return { current: null }; }, createElement: function () { return null; } };
      var Made = new Function('DCLogic', 'React', logic.textContent + '\n;return typeof Component === "undefined" ? null : Component;')(DCLogic, React);
      if (Made) self = new Made(props);
      if (self && !self.props) self.props = props;
    }
    tpl.replaceWith(root);
    draw();
    if (self && self.componentDidMount) self.componentDidMount();
  }

  return { unzip: unzip, prepare: prepare };
})();
