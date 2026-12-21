/*
 * End-to-end check without Figma. Opens the real plugin window in Chrome under
 * the same restrictions Figma applies, runs the real code.js against a strict
 * stand-in for the Figma API, redraws the resulting layers using their
 * auto-layout settings only, and compares that with the original design.
 *
 * Needs Playwright:  npm i playwright && node test/run.js
 */
const fs = require('fs'), path = require('path'), vm = require('vm');
const { chromium } = require('playwright');
const root = path.join(__dirname, '..'), out = process.env.OUT || path.join(__dirname, 'out');
fs.mkdirSync(out, { recursive: true });

const allowed = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'))).networkAccess.allowedDomains.join(' ');
const CSP = `default-src 'unsafe-inline' 'unsafe-eval' data: blob: ${allowed}; frame-src data: blob: about:`;

// ---------- stand-in Figma API: throws where Figma would ----------
function mockFigma(emit) {
  const images = {}; let n = 0; const loaded = new Set();
  const fail = (m) => { throw new Error(m); };
  const isAuto = (p) => p && p.layoutMode && p.layoutMode !== 'NONE';
  function paints(v) { v.forEach((p) => { if (p.type === 'SOLID') for (const k of 'rgb') if (!(p.color[k] >= 0 && p.color[k] <= 1)) fail('bad colour'); if (p.gradientStops) { if (p.gradientStops.length < 2) fail('stops'); p.gradientStops.forEach((s) => { if (!(s.position >= 0 && s.position <= 1) || !('a' in s.color)) fail('bad stop'); }); if (p.gradientTransform.flat().some((x) => !isFinite(x))) fail('bad transform'); } }); }
  class Node {
    constructor(type) { Object.assign(this, { id: ++n, type, name: type, x: 0, y: 0, width: 100, height: 100, fills: [], strokes: [], effects: [], opacity: 1, rotation: 0, parent: null, _h: 'FIXED', _v: 'FIXED', _pos: 'AUTO' }); if (type === 'FRAME') { this.children = []; this.layoutMode = 'NONE'; } }
    resize(w, h) { if (!(w >= 0.01 && h >= 0.01)) fail(`resize ${w}x${h}`); this.width = w; this.height = h; }
    appendChild(c) { if (c.parent) c.parent.children = c.parent.children.filter((x) => x !== c); this.children.push(c); c.parent = this; }
    set layoutPositioning(v) { if (v === 'ABSOLUTE' && !isAuto(this.parent)) fail('ABSOLUTE needs an auto-layout parent'); this._pos = v; }
    get layoutPositioning() { return this._pos; }
    _size(k, v) { if (v === 'FILL' && !isAuto(this.parent)) fail('FILL needs an auto-layout parent'); if (v === 'HUG' && !isAuto(this) && this.type !== 'TEXT') fail('HUG needs auto-layout or text'); this[k] = v; }
    set layoutSizingHorizontal(v) { this._size('_h', v); } set layoutSizingVertical(v) { this._size('_v', v); }
  }
  for (const p of ['paddingTop', 'paddingLeft', 'paddingRight', 'paddingBottom']) Object.defineProperty(Node.prototype, p, { set(v) { if (!(v >= 0)) fail('negative padding'); this['_' + p] = v; }, get() { return this['_' + p] || 0; } });
  const styleOf = (list, id) => list.find((s) => s.id === id) || fail('no such style');
  Object.assign(Node.prototype, {
    async setFillStyleIdAsync(id) { const s = styleOf(figma.paintStyles, id); if (this.runs) this.runs.forEach((r) => { r.fills = s.paints; }); else this.fills = s.paints; this.fillStyle = id; },
    async setStrokeStyleIdAsync(id) { this.strokes = styleOf(figma.paintStyles, id).paints; this.strokeStyle = id; },
    async setTextStyleIdAsync(id) { const s = styleOf(figma.textStyles, id); if (!loaded.has(s.fontName.family + s.fontName.style)) fail('font'); this.runs.forEach((r) => Object.assign(r, { font: s.fontName, size: s.fontSize, ls: s.letterSpacing.value, tc: s.textCase })); this.lineHeight = s.lineHeight; this.textStyle = id; },
    async setRangeFillStyleIdAsync(a, b, id) { this.runs.find((r) => r.a === a && r.b === b).fills = styleOf(figma.paintStyles, id).paints; },
    async setRangeTextStyleIdAsync(a, b, id) { const s = styleOf(figma.textStyles, id); Object.assign(this.runs.find((r) => r.a === a && r.b === b), { font: s.fontName, size: s.fontSize }); },
    getStyledTextSegments() { return this.runs.map((r) => ({ start: r.a, end: r.b, fills: r.fills, fontName: r.font, fontSize: r.size, lineHeight: this.lineHeight, letterSpacing: { unit: 'PIXELS', value: r.ls || 0 }, textCase: r.tc || 'ORIGINAL', textDecoration: r.deco || 'NONE' })); }
  });
  // Motion: same rules as the real API.
  Object.assign(Node.prototype, {
    applyManualKeyframeTrack(field, track) {
      let top = this; while (top.parent && top.parent !== figma.currentPage) top = top.parent;
      if (top === this) fail('top-level frames cannot be animated'); if (!top.parent) fail('not on the page');
      const name = field.type === 'PROPERTY' ? field.name : `${field.collection}.${field.index}`, want = /XY$/.test(name) ? 'VECTOR' : field.type === 'PROPERTY' ? 'FLOAT' : 'COLOR';
      if (!/^(TRANSLATION_[XY]|ROTATION|SCALE_XY|OPACITY|WIDTH|HEIGHT|fills\.0)$/.test(name)) fail('field ' + name);
      let t = -1;
      track.keyframes.forEach((k) => { if (!(k.timelinePosition > t)) fail('keyframes out of order'); t = k.timelinePosition; if (k.value.type !== want) fail('value type'); if (Object.values(want === 'FLOAT' ? { v: k.value.value } : k.value.value).some((v) => !isFinite(v))) fail('not a number'); if (/WIDTH|HEIGHT/.test(name) && !(k.value.value > 0)) fail('size'); const b = k.easing.easingFunctionCubicBezier; if ((k.easing.type === 'CUSTOM_CUBIC_BEZIER') !== !!b) fail('easing'); });
      (this.tracks = this.tracks || {})[name] = track.keyframes;
    },
    setTimelineDuration(id, d) { if (!(d > 0)) fail('duration'); figma.duration = d; }
  });
  Object.defineProperty(Node.prototype, 'timelines', { get() { return [{ id: 'T', duration: 2 }]; } });
  class Text extends Node {
    constructor() { super('TEXT'); this.runs = []; this.characters = ''; }
    set textAutoResize(v) { this._ar = v; this._h = v === 'WIDTH_AND_HEIGHT' ? 'HUG' : 'FIXED'; this._v = v === 'NONE' ? 'FIXED' : 'HUG'; if (this._fill && v === 'HEIGHT') this._h = 'FILL'; }
    get textAutoResize() { return this._ar; }
    set layoutSizingHorizontal(v) { this._size('_h', v); this._fill = v === 'FILL'; } set layoutSizingVertical(v) { this._size('_v', v); }
    get fills() { return this.runs && this.runs[0] ? this.runs[0].fills : []; } set fills(v) { /* set per range */ }
    _f(f) { if (!loaded.has(f.family + f.style)) fail('font not loaded'); }
    set fontName(f) { this._f(f); this._font = f; }
    _r(a, b, k, v) { if (a < 0 || b > this.characters.length || b <= a) fail('bad range'); let r = this.runs.find((x) => x.a === a && x.b === b); if (!r) this.runs.push((r = { a, b })); r[k] = v; }
    setRangeFontName(a, b, v) { this._f(v); this._r(a, b, 'font', v); } setRangeFontSize(a, b, v) { this._r(a, b, 'size', v); } setRangeFills(a, b, v) { paints(v); this._r(a, b, 'fills', v); }
    setRangeLetterSpacing(a, b, v) { this._r(a, b, 'ls', v.value); } setRangeTextCase(a, b, v) { this._r(a, b, 'tc', v); } setRangeTextDecoration(a, b, v) { this._r(a, b, 'deco', v); }
  }
  const styles = ['Thin', 'Light', 'Regular', 'Medium', 'Semi Bold', 'Bold', 'Extra Bold', 'Italic', 'Semi Bold Italic', 'Bold Italic'];
  const figma = {
    currentUser: { id: 'test-user', name: 'Test' },
    clientStorage: (() => { const st = {}; return { getAsync: async (k) => st[k], setAsync: async (k, v) => { st[k] = JSON.parse(JSON.stringify(v)); }, deleteAsync: async (k) => { delete st[k]; } }; })(), openExternal() {},
    showUI() {}, ui: { postMessage: (m) => emit(m), onmessage: null }, viewport: { center: { x: 0, y: 0 }, scrollAndZoomIntoView() {} }, currentPage: new Node('FRAME'),
    listAvailableFontsAsync: async () => ['Inter', 'Roboto Mono', 'Noto Serif', 'Geist', 'Geist Mono'].flatMap((family) => styles.map((style) => ({ fontName: { family, style } }))),
    loadFontAsync: async (f) => { loaded.add(f.family + f.style); },
    createFrame: () => new Node('FRAME'), createRectangle: () => new Node('RECTANGLE'), createText: () => new Text(),
    createNodeFromSvg: (svg) => { const f = new Node('FRAME'); f.svg = svg; f.width = +/width="([\d.]+)/.exec(svg)[1]; f.height = +/height="([\d.]+)/.exec(svg)[1]; return f; },
    createImageAsync: async (u) => { if (!/\.(png|jpe?g|gif)($|\?)/.test(u)) throw new Error('unsupported'); const hash = 'i' + ++n; images[hash] = u; return { hash }; },
    paintStyles: [], textStyles: [], getLocalPaintStylesAsync: async () => figma.paintStyles, getLocalTextStylesAsync: async () => figma.textStyles,
    createPaintStyle() { const s = { id: 'S' + ++n, paints: [] }; figma.paintStyles.push(s); return s; },
    createTextStyle() { const s = { id: 'S' + ++n }; figma.textStyles.push(s); return s; },
    createImage: (b) => { const hash = 'i' + ++n; images[hash] = 'data:image/png;base64,' + Buffer.from(b).toString('base64'); return { hash }; }, images
  };
  const plain = { set(t, k, v) { if ((k === 'fills' || k === 'strokes') && v) paints(v); t[k] = v; return true; } };
  for (const k of ['createFrame', 'createRectangle', 'createText']) { const o = figma[k]; figma[k] = () => new Proxy(o(), plain); }
  return figma;
}

// ---------- redraw Figma layers with flexbox ----------
function draw(node, parent, images) {
  const rgba = (p) => `rgba(${p.color.r * 255},${p.color.g * 255},${p.color.b * 255},${p.opacity === undefined ? 1 : p.opacity})`;
  const auto = parent && parent.layoutMode && parent.layoutMode !== 'NONE' && node.layoutPositioning !== 'ABSOLUTE';
  let X = parent ? node.x : 0, Yy = parent ? node.y : 0;
  if (node.rotation && !auto) { const t = -node.rotation * Math.PI / 180, hw = node.width / 2, hh = node.height / 2; X += hw * Math.cos(t) - hh * Math.sin(t) - hw; Yy += hw * Math.sin(t) + hh * Math.cos(t) - hh; }
  const s = ['box-sizing:border-box', 'flex-shrink:0', auto ? 'position:relative' : `position:absolute;left:${X}px;top:${Yy}px`];
  const ph = parent && parent.layoutMode === 'HORIZONTAL';
  for (const [k, d, main] of [['_h', 'width', ph], ['_v', 'height', parent && !ph]]) {
    const v = node[k];
    if (v === 'FIXED') s.push(`${d}:${node[d]}px`);
    else if (v === 'HUG') s.push(`${d}:max-content`);
    else if (main) s.push(`flex:1 1 0;min-${d}:0`); else s.push('align-self:stretch');
  }
  if (node.rotation) s.push(`rotate:${-node.rotation}deg`);
  if (node.opacity < 1) s.push(`opacity:${node.opacity}`);
  if (node.minWidth) s.push(`min-width:${node.minWidth}px`);
  const bg = [];
  const grad = (p, w, h) => {
    const stops = p.gradientStops.map((x) => `rgba(${x.color.r * 255},${x.color.g * 255},${x.color.b * 255},${x.color.a}) ${x.position * 100}%`).join(','), T = p.gradientTransform;
    if (p.type === 'GRADIENT_LINEAR') { const ux = T[0][0] / w, uy = T[0][1] / h; return `linear-gradient(${Math.atan2(ux, -uy)}rad,${stops})`; }
    const rx = w / (2 * T[0][0]), ry = h / (2 * T[1][1]); return `radial-gradient(${rx}px ${ry}px at ${(0.5 - T[0][2]) * 2 * rx}px ${(0.5 - T[1][2]) * 2 * ry}px,${stops})`;
  };
  if (node.type !== 'TEXT') for (const p of [...node.fills].reverse()) bg.push(p.type === 'SOLID' ? `linear-gradient(${rgba(p)},${rgba(p)})` : p.scaleMode === 'TILE' ? `url(${images[p.imageHash]}) 0 0/${p.scalingFactor * Buffer.from(images[p.imageHash].split(',')[1], 'base64').readUInt32BE(16)}px auto repeat` : p.type === 'IMAGE' ? `url(${images[p.imageHash]}) center/${p.scaleMode === 'FIT' ? 'contain' : 'cover'} no-repeat` : grad(p, node.width, node.height));
  if (bg.length) s.push(`background:${bg.join(',')}`);
  if (node.topLeftRadius !== undefined) s.push(`border-radius:${node.topLeftRadius}px ${node.topRightRadius}px ${node.bottomRightRadius}px ${node.bottomLeftRadius}px`);
  const sh = node.effects.filter((e) => /SHADOW/.test(e.type)).map((e) => `${e.type === 'INNER_SHADOW' ? 'inset ' : ''}${e.offset.x}px ${e.offset.y}px ${e.radius}px ${e.spread}px rgba(${e.color.r * 255},${e.color.g * 255},${e.color.b * 255},${e.color.a})`);
  if (sh.length) s.push(`box-shadow:${sh.join(',')}`);
  const soft = node.effects.find((e) => e.type === 'LAYER_BLUR'); if (soft) s.push(`filter:blur(${soft.radius / 2}px)`);
  if (node.clipsContent) s.push('overflow:hidden');
  let inner = '';
  if (node.svg) inner = node.svg.replace('<svg', '<svg style="display:block"');
  if (node.type === 'TEXT') {
    s.push(node.lineHeight.unit === 'PIXELS' ? `line-height:${node.lineHeight.value}px` : 'line-height:normal', `text-align:${node.textAlignHorizontal.toLowerCase()}`, node._h === 'HUG' ? 'white-space:pre' : 'white-space:pre-wrap');
    if (node.textAutoResize === 'HEIGHT' && !node.maxLines) s.push('height:auto');
    if (node.maxLines) s.push(`overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:${node.maxLines}`);
    { const r = node.runs[0]; s.push(`font-size:${r.size}px;font-family:'${r.font.family}',sans-serif`); }
    inner = node.runs.map((r) => {
      const f = r.fills[0], W = { Thin: 100, Light: 300, Medium: 500, 'Semi Bold': 600, Bold: 700, 'Extra Bold': 800 }[r.font.style.replace(/ ?Italic/, '')] || 400;
      const col = !f ? '' : f.type === 'SOLID' ? `color:${rgba(f)}` : `color:transparent;-webkit-background-clip:text;background-image:${grad(f, node.width, node.height)}`;
      return `<span style="font:${/Italic/.test(r.font.style) ? 'italic ' : ''}${W} ${r.size}px '${r.font.family}',sans-serif;line-height:inherit;letter-spacing:${r.ls || 0}px;${col};${r.tc === 'UPPER' ? 'text-transform:uppercase;' : ''}${r.deco ? 'text-decoration:' + (r.deco === 'UNDERLINE' ? 'underline' : 'line-through') : ''}">${node.characters.slice(r.a, r.b).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</span>`;
    }).join('');
  }
  if (node.children && !node.svg) {
    if (node.layoutMode !== 'NONE') {
      const J = { MIN: 'flex-start', CENTER: 'center', MAX: 'flex-end', SPACE_BETWEEN: 'space-between', BASELINE: 'baseline' };
      s.push('display:flex', `flex-direction:${node.layoutMode === 'HORIZONTAL' ? 'row' : 'column'}`, `padding:${node.paddingTop}px ${node.paddingRight}px ${node.paddingBottom}px ${node.paddingLeft}px`, `justify-content:${J[node.primaryAxisAlignItems]}`, `align-items:${J[node.counterAxisAlignItems]}`, 'align-content:flex-start');
      if (node.layoutWrap === 'WRAP') s.push(`flex-wrap:wrap;gap:${node.counterAxisSpacing}px ${node.itemSpacing}px`);
      else if (node.itemSpacing >= 0) s.push(`gap:${node.itemSpacing}px`);
    }
    const fade = node.children.find((c) => c.isMask);
    if (fade) s.push(`-webkit-mask-image:${grad(fade.fills[0], fade.width, fade.height)}`);
    inner = node.children.filter((c) => !c.isMask).map((c, i) => { const neg = node.itemSpacing < 0 && i ? `<i style="margin-${node.layoutMode === 'HORIZONTAL' ? 'left' : 'top'}:${node.itemSpacing}px"></i>` : ''; return neg + draw(c, node, images); }).join('');
  }
  if (node.strokes.length) {
    const c = rgba(node.strokes[0]), w = node.strokeWeight !== undefined ? [0, 0, 0, 0].map(() => node.strokeWeight) : [node.strokeTopWeight, node.strokeRightWeight, node.strokeBottomWeight, node.strokeLeftWeight];
    inner += `<i style="position:absolute;inset:0;border-radius:inherit;pointer-events:none;border:${node.dashPattern ? 'dashed' : 'solid'} ${c};border-width:${w.join('px ')}px"></i>`;
  }
  return `<div data-id="${node.id}" data-n="${node.name.replace(/"/g, '')}" style="${s.join(';').replace(/"/g, "'")}">${inner}</div>`;
}

function outline(n, d = 0) {
  const L = n.layoutMode && n.layoutMode !== 'NONE' ? ` ${n.layoutMode[0]} gap ${n.itemSpacing} pad ${n.paddingTop}/${n.paddingRight}/${n.paddingBottom}/${n.paddingLeft} ${n.primaryAxisAlignItems}/${n.counterAxisAlignItems}${n.layoutWrap === 'WRAP' ? ' WRAP' : ''}` : n.type === 'FRAME' && !n.svg && n.children.length ? ' NO-AUTO-LAYOUT' : '';
  return `${'  '.repeat(d)}${n.svg ? 'SVG' : n.type} "${n.type === 'TEXT' ? n.characters.slice(0, 30) : n.name}" ${Math.round(n.width)}x${Math.round(n.height)} ${n._h}/${n._v}${n._pos === 'ABSOLUTE' ? ' ABS' : ''}${L}\n` + (n.svg ? '' : (n.children || []).map((c) => outline(c, d + 1)).join(''));
}

(async () => {
  // PRO_TEST=1: the real server/worker.js answers https://pro.test, with a fake store and a fake Paystack.
  const pro = process.env.PRO_TEST ? await (async () => {
    const { default: worker } = await import(path.join(root, 'server/worker.js'));
    const crypto = require('crypto'), kv = new Map(); let tx = null;
    const env = { PAYSTACK_SECRET: 'sk_test_x', OFFERS: JSON.stringify({ monthly: { plan: 'PLN_m', days: 31 }, lifetime: { amount: 4000000 } }), PRO: { get: async (k) => (kv.has(k) ? kv.get(k) : null), put: async (k, v) => { kv.set(k, v); } } };
    const real = global.fetch;
    global.fetch = async (u, init) => { if (String(u).startsWith('https://api.paystack.co/transaction/verify/')) return new Response(JSON.stringify({ status: true, data: { status: 'success', reference: 'r1', amount: 800000, metadata: tx.metadata, plan: { plan_code: tx.plan }, customer: { email: tx.email, customer_code: 'CUS_1' } } })); if (String(u).startsWith('https://api.paystack.co')) { tx = JSON.parse(init.body); return new Response(JSON.stringify({ status: true, data: { authorization_url: 'https://checkout.paystack.com/test' } })); } return real(u, init); };
    const call = (method, url, body, headers) => worker.fetch(new Request(url, { method, body: body || undefined, headers: headers || { 'content-type': 'application/json' } }), env);
    return { call, pay: async () => {
      if (!tx) return 'no checkout was started';
      const b = JSON.stringify({ event: 'charge.success', data: { status: 'success', reference: 'r1', amount: 800000, metadata: tx.metadata, plan: { plan_code: tx.plan }, customer: { email: tx.email, customer_code: 'CUS_1' } } });
      return (await call('POST', 'https://pro.test/paystack', b, { 'x-paystack-signature': crypto.createHmac('sha512', 'sk_test_x').update(b).digest('hex') })).status;
    } };
  })() : null;
  const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
  const ui = fs.readFileSync(path.join(root, 'ui.html'), 'utf8');
  const cases = process.argv.length > 2 ? process.argv.slice(2).map((a) => { const [f, w, s] = a.split(':'), [main, ...more] = f.split('+'); return [main, +w || 390, !!s, more]; })
    : [['examples/wallet-app.html', 390], ['examples/dashboard.html', 1440], ['examples/logo.svg', 390], ['test/scripted.html', 390, true], ['test/tricky.html', 390], ['test/react-tailwind.html', 390, true], ['examples/animated-onboarding.html', 390], ['test/motion.html', 390], ['test/claude-design.html', 800, true], ['test/counters-shortcuts.html', 600], ['test/taps.html', 390, true], ['test/dc-import.dc.html', 600, true, ['test/dc-base.dc.html']]];
  // Libraries the React sample links to, served from node_modules so the test runs offline.
  const libs = [[/tailwindcss/, '@tailwindcss/browser/dist/index.global.js'], [/react-dom/, 'react-dom/umd/react-dom.production.min.js'], [/react@/, 'react/umd/react.production.min.js'], [/babel/, '@babel/standalone/babel.min.js']];
  // The sample fonts, if installed, stand in for Google Fonts.
  const face = (n, pkg, w) => { const f = [root, path.join(root, '..')].map((d) => path.join(d, `node_modules/@fontsource/${pkg}/files/${pkg}-latin-${w}-normal.woff2`)).find((x) => fs.existsSync(x)); return f ? `@font-face{font-family:'${n}';font-weight:${w};src:url(data:font/woff2;base64,${fs.readFileSync(f).toString('base64')})}` : ''; };
  const fonts = [400, 500, 600, 700].map((w) => face('Geist', 'geist-sans', w)).join('') + [400, 500].map((w) => face('Geist Mono', 'geist-mono', w)).join('');
  const offline = (page) => page.route(/jsdelivr|unpkg|googleapis/, (r) => { if (/fonts.googleapis/.test(r.request().url())) return r.fulfill({ contentType: 'text/css', body: fonts, headers: { 'access-control-allow-origin': '*' } }); const l = libs.find((x) => x[0].test(r.request().url())); return l ? r.fulfill({ path: [root, path.join(root, '..')].map((d) => path.join(d, 'node_modules', l[1])).find((f) => fs.existsSync(f)), contentType: 'text/javascript' }) : r.abort(); });
  let bad = 0;
  for (const [file, width, scripts, extra] of cases) {
    const page = await browser.newPage({ viewport: { width: 880, height: 680 } });
    page.on('pageerror', (e) => console.log('  page error:', e.message));
    await page.route('http://plugin.test/', (r) => r.fulfill({ contentType: 'text/html', headers: { 'content-security-policy': CSP }, body: '<body style="margin:0"><iframe id="p" style="border:0;width:880px;height:680px"></iframe>' }));
    await offline(page);
    if (pro) await page.route('https://pro.test/**', async (r) => { const q = r.request(); const res = await pro.call(q.method(), q.url(), q.postData()); r.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) }); });
    await page.goto('http://plugin.test/');
    let frame, figma, report; const done = new Promise((r) => { report = r; });
    const early = [], deliver = (m) => frame.evaluate((x) => window.postMessage({ pluginMessage: x }, '*'), m);
    figma = mockFigma((m) => { if (frame) deliver(m); else early.push(m); if (m.type === 'report') report(m); });
    vm.runInNewContext(fs.readFileSync(path.join(root, 'code.js'), 'utf8').replace(/enabled: (true|false),\s*freePerMonth: \d+/, (m) => process.env.PLAN_LIMIT ? 'enabled: true, freePerMonth: ' + process.env.PLAN_LIMIT : 'enabled: false, freePerMonth: 12').replace(/server: '[^']*',/, (m) => "server: '" + (pro ? 'https://pro.test' : '') + "',"), { figma, __html__: '', console });
    await page.exposeFunction('toFigma', async (json) => { await figma.ui.onmessage(JSON.parse(json, (k, v) => (v && v.__b64 ? new Uint8Array(Buffer.from(v.__b64, 'base64')) : v))); });
    await page.evaluate((src) => {
      let q = Promise.resolve();
      window.addEventListener('message', (e) => { const m = e.data && e.data.pluginMessage; if (m) { const j = JSON.stringify(m, (k, v) => (v instanceof Uint8Array ? { __b64: btoa(Array.from(v, (c) => String.fromCharCode(c)).join('')) } : v)); q = q.then(() => window.toFigma(j)).catch((err) => console.error(err)); } });
      document.getElementById('p').src = 'data:text/html;charset=utf-8,' + encodeURIComponent(src);
    }, ui);
    await page.waitForTimeout(500);
    frame = page.frames().find((f) => f.url().startsWith('data:'));
    early.splice(0).forEach(deliver);
    await frame.setInputFiles('#file', [file].concat(extra || []).map((f) => path.resolve(root, f)));
    if (!file.endsWith('.svg')) { await frame.fill('#width', String(width)); await page.waitForTimeout(450); } if (scripts) await frame.check('#scripts');
    await frame.click('#go');
    const r = await Promise.race([done, new Promise((x) => setTimeout(() => x(null), 60000))]);
    await page.waitForTimeout(200);
    if (pro) { // over the limit: pay from the upgrade screen, then "Paystack" confirms
      await frame.fill('#email', 'buyer@example.com'); await frame.click('#offers button');
      await page.waitForTimeout(800); console.log('  paystack notice -> ' + (await pro.pay())); await page.waitForTimeout(6000);
      console.log('  after paying: ' + (await frame.textContent('#plan')) + ' | ' + (await frame.textContent('#wait')));
    }
    const base = path.basename(file).replace(/\.\w+$/, '');
    await page.screenshot({ path: path.join(out, base + '-window.png') });
    console.log(`\n${file} @${width}: ` + (await frame.textContent('#status')));
    if (figma.currentPage.children.length > 1) { const walk = (n, out) => { if (n.reactions && n.reactions.length) out.push(n.name + ' -> ' + (figma.currentPage.children.find((c) => c.id === n.reactions[0].actions[0].destinationId) || {}).name); (n.children || []).forEach((c) => walk(c, out)); return out; }; figma.currentPage.children.forEach((c) => console.log('  frame "' + c.name + '" ' + c.width + 'x' + c.height + ': ' + walk(c, []).join(', '))); }
    const top = figma.currentPage.children.find((c) => c.name === path.basename(file).replace(/\.html?$/, '')) || figma.currentPage.children[0];
    if (!r || !top) { bad++; await page.close(); continue; }
    fs.writeFileSync(path.join(out, base + '.txt'), outline(top));
    if (file.endsWith('.svg')) { await page.close(); continue; }
    const a = await browser.newPage({ viewport: { width, height: width < 600 ? 844 : 900 } }), b = await browser.newPage({ viewport: { width: Math.ceil(top.width), height: 900 } });
    await offline(a);
    let ref = path.resolve(root, file);
    if (/<x-dc/.test(fs.readFileSync(ref, 'utf8'))) { // no browser can open these alone, so compare with the filled-in page
      const D = vm.runInNewContext(fs.readFileSync(path.join(root, 'src/design.js'), 'utf8') + ';Design', { TextDecoder });
      const made = D.prepare(fs.readFileSync(ref, 'utf8'), file, new Map((extra || []).map((f) => [f, new Uint8Array(fs.readFileSync(path.resolve(root, f)))]))); ref = path.join(out, base + '-filled.html'); fs.writeFileSync(ref, made.html);
    }
    await a.goto('file://' + ref, { waitUntil: 'load' }); await a.waitForTimeout(scripts ? 1500 : 100); await a.evaluate(() => document.getAnimations().forEach((x) => { try { x.finish(); } catch (e) { x.pause(); x.currentTime = window.__pose || 0; } }));
    if (!file.endsWith('.svg')) { const h = Math.ceil(top.height); if (h > 900 || width < 600) await a.setViewportSize({ width, height: h }); }
    await offline(b); await b.setContent(`<!doctype html><style>${fonts}</style><body style="margin:0">${draw(top, null, figma.images)}`);
    const clip = { x: 0, y: 0, width: Math.ceil(top.width), height: Math.ceil(top.height) };
    const pa = await a.screenshot({ path: path.join(out, base + '-original.png'), fullPage: true }), pb = await b.screenshot({ path: path.join(out, base + '-layers.png'), clip, fullPage: true });
    const compare = (u, v) => b.evaluate(async ([x, y]) => {
      const load = (d) => new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.src = 'data:image/png;base64,' + d; });
      const [i, j] = [await load(x), await load(y)], w = Math.min(i.width, j.width), h = Math.min(i.height, j.height);
      const px = (im) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d'); g.drawImage(im, 0, 0); return g.getImageData(0, 0, w, h).data; };
      const p = px(i), q = px(j); let n = 0; for (let k = 0; k < p.length; k += 4) if (Math.abs(p[k] - q[k]) + Math.abs(p[k + 1] - q[k + 1]) + Math.abs(p[k + 2] - q[k + 2]) > 60) n++;
      return { pct: 100 * n / (w * h), sizes: [i.width, i.height, j.width, j.height] };
    }, [u.toString('base64'), v.toString('base64')]);
    for (const [k, c] of figma.currentPage.children.filter((c) => c !== top).entries()) { // tap states, drawn for a look
      const v = await browser.newPage({ viewport: { width: Math.ceil(c.width), height: Math.ceil(c.height) } }); await offline(v);
      await v.setContent(`<!doctype html><style>${fonts}</style><body style="margin:0">${draw(c, null, figma.images)}`); await v.screenshot({ path: path.join(out, base + '-state' + (k + 1) + '.png') }); fs.writeFileSync(path.join(out, base + '-state' + (k + 1) + '.txt'), outline(c)); await v.close();
    }
    const diff = await compare(pa, pb);
    if (diff) { console.log(`  different pixels: ${diff.pct.toFixed(2)}%   size ${diff.sizes.slice(0, 2)} vs ${diff.sizes.slice(2)}`); if (diff.pct > 5) bad++; }
    // ---------- play both and compare moments in time ----------
    const moving = []; (function walk(n) { if (n.tracks) moving.push({ id: n.id, tracks: n.tracks, text: n.type === 'TEXT', name: n.name }); (n.children || []).forEach(walk); })(top);
    if (moving.length) {
      console.log(`  animated layers: ${moving.length}, timeline ${figma.duration}s`);
      fs.writeFileSync(path.join(out, base + '-motion.json'), JSON.stringify(moving, null, 1));
      await b.evaluate(([list, total]) => {
        const P = { TRANSLATION_X: 1, TRANSLATION_Y: 1 };
        for (const m of list) {
          const el = document.querySelector(`[data-id="${m.id}"]`), still = getComputedStyle(el).rotate, r0 = still === 'none' ? 0 : parseFloat(still);
          // Each track becomes its own animation; x and y share 'translate', so nest them with composite add.
          for (const [name, keys] of Object.entries(m.tracks)) {
            const css = (v) => name === 'TRANSLATION_X' ? { translate: v + 'px 0px' } : name === 'TRANSLATION_Y' ? { translate: '0px ' + v + 'px' } : name === 'ROTATION' ? { rotate: r0 - v + 'deg' } : name === 'SCALE_XY' ? { scale: v.x + ' ' + v.y } : name === 'OPACITY' ? { opacity: v } : name === 'WIDTH' ? { width: v + 'px' } : name === 'HEIGHT' ? { height: v + 'px' } : m.text ? { color: `rgba(${v.r * 255},${v.g * 255},${v.b * 255},${v.a})` } : { background: `rgba(${v.r * 255},${v.g * 255},${v.b * 255},${v.a})` };
            const end = keys[keys.length - 1].timelinePosition, frames = [];
            keys.forEach((k, i) => { const nx = keys[i + 1], e = nx && nx.easing.easingFunctionCubicBezier; frames.push({ ...css(k.value.value), offset: total ? k.timelinePosition / total : 0, easing: nx && nx.easing.type === 'HOLD' ? 'steps(1, end)' : e ? `cubic-bezier(${e.x1},${e.y1},${e.x2},${e.y2})` : 'linear' }); });
            if (keys[0].timelinePosition > 0) frames.unshift({ ...css(keys[0].value.value), offset: 0 });
            if (end < total - 1e-6) frames.push({ ...css(keys[keys.length - 1].value.value), offset: 1 }); else frames[frames.length - 1].offset = 1;
            (m.text && name === 'fills.0' ? [...el.querySelectorAll('span')] : [el]).forEach((x) => x.animate(frames, { duration: total * 1000, fill: 'both', composite: P[name] ? 'add' : 'replace' }).pause());
          }
        }
      }, [moving, figma.duration]);
      await a.reload(); if (scripts) await a.waitForTimeout(1500);
      const worst = [];
      for (const f of [0, 0.08, 0.17, 0.29, 0.42, 0.55, 0.71, 0.86, 0.97]) {
        const ms = f * figma.duration * 1000;
        for (const pg of [a, b]) await pg.evaluate((x) => document.getAnimations().forEach((n) => { n.pause(); n.currentTime = x; }), ms);
        await a.waitForTimeout(60);
        const x = await a.screenshot({ clip }), y = await b.screenshot({ clip }), d = await compare(x, y);
        if (process.env.OUT) { fs.writeFileSync(path.join(out, `${base}-t${f}-a.png`), x); fs.writeFileSync(path.join(out, `${base}-t${f}-b.png`), y); }
        worst.push(d.pct); if (d.pct > diff.pct + 1.5) bad++;
      }
      console.log('  different pixels while playing: ' + worst.map((w) => w.toFixed(2) + '%').join('  '));
    }
    console.log(`  styles: ${figma.paintStyles.map((s) => s.name.replace('From HTML/', '')).join(', ')} | ${figma.textStyles.map((s) => s.name.replace('From HTML/', '')).join(', ')}`);
    const t = outline(top); console.log(`  frames without auto-layout: ${(t.match(/NO-AUTO-LAYOUT/g) || []).length}`);
    await page.close(); await a.close(); await b.close();
  }
  await browser.close();
  process.exit(bad ? 1 : 0);
})();
