/*
 * code.js - runs inside Figma. Receives the layer tree made by src/extract.js
 * and builds it with real Figma layers.
 *
 * Figma's plugin sandbox supports a slightly older JavaScript, so this file
 * avoids optional chaining, object spread and similar newer syntax.
 */

figma.showUI(__html__, { width: 880, height: 680, themeColors: true });

// ---------- free plan and Pro ----------

/**
 * Turn the free limit on with enabled: true. Put your payment page links and
 * the public key printed by `node tools/make-key.js init` here first.
 */
const PLAN = {
  enabled: true,
  freePerMonth: 12,
  // Your Cloudflare Worker (server/README.md). With it, paying unlocks Pro by itself.
  server: 'https://layerloom-pro.ehigiatorpowell1.workers.dev',
  offers: [
    { id: 'monthly', label: 'Pay \u20a68,000 monthly' },
    { id: 'lifetime', label: 'Pay \u20a640,000 once, Pro forever' }
  ],
  price: 'Charged in naira by Paystack. Your bank converts it automatically.',
  // Shown under the pay buttons. Edit to match how you run it.
  terms: 'We keep only your email, Figma ID and payment reference, to switch Pro on. Paystack handles your card; we never see it. Cancel monthly anytime from your Paystack receipt email. Refunds: ask within 7 days of paying.',
  // Without a server: payment page links and keys from tools/make-key.js.
  paystack: 'https://paystack.shop/pay/zhubw60pms',        // one-time
  paystackMonthly: 'https://paystack.shop/pay/8ya6l-cf21',  // monthly
  flutterwave: '',
  publicKey: ''
};

const thisMonth = () => { const d = new Date(); return d.getFullYear() + '-' + (d.getMonth() + 1); };
async function usage() {
  const u = await figma.clientStorage.getAsync('usage');
  return u && u.month === thisMonth() ? u : { month: thisMonth(), used: 0 };
}
async function planState() {
  const u = await usage(), license = await figma.clientStorage.getAsync('license');
  return {
    type: 'plan', enabled: PLAN.enabled, limit: PLAN.freePerMonth, used: u.used, price: PLAN.price, terms: PLAN.terms,
    paystack: PLAN.paystack, paystackMonthly: PLAN.paystackMonthly, flutterwave: PLAN.flutterwave, publicKey: PLAN.publicKey, license: license || null,
    server: PLAN.server.replace(/\/+$/, ''), offers: PLAN.offers, user: figma.currentUser && figma.currentUser.id,
    cache: (await figma.clientStorage.getAsync('proCache')) || null
  };
}
/** Set by the window once it has checked the saved key's signature. */
let pro = false;
async function allowed() {
  if (!PLAN.enabled || pro) return true;
  return (await usage()).used < PLAN.freePerMonth;
}
async function used() {
  if (!PLAN.enabled || pro) return;
  const u = await usage(); u.used++;
  await figma.clientStorage.setAsync('usage', u);
}

/** @type {Map<string, {family: string, styles: string[]}> | null} */
let fontIndex = null;
/** @type {Map<string, {font: FontName, swap: string}>} */
const fontCache = new Map();
/** @type {Set<string>} */
let substituted = new Set();
/** @type {Set<string>} */
let problems = new Set();
/** Right edge of the last import, so a batch lines up side by side. */
let cursor = null;
/** @type {SceneNode[]} */
let batch = [];
/** Images a design links to, fetched by Figma before the layers are built. */
let linked = new Map();
/** Colour names found in the designs' own CSS, keyed by hex. */
let colorNames = {};
/** Layers whose fill is animated; a style would clash with those keyframes. */
let colorAnimated = new Set();
/** Animated layers of the design being built, applied once it is on the page. */
let animated = [];

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

// What to use when CSS asks for a generic or system font.
const GENERIC = {
  sansserif: ['Inter'], systemui: ['Inter'], uisansserif: ['Inter'], applesystem: ['Inter'], blinkmacsystemfont: ['Inter'],
  serif: ['Noto Serif', 'Georgia', 'Times New Roman'], uiserif: ['Noto Serif', 'Georgia'],
  monospace: ['Roboto Mono', 'Courier New'], uimonospace: ['Roboto Mono'], sfmonoregular: ['Roboto Mono'],
  cursive: ['Caveat'], uirounded: ['Nunito']
};
const WEIGHTS = [
  [100, /thin|hairline/], [200, /(extra|ultra)light/], [800, /(extra|ultra)bold/], [600, /(semi|demi)bold/],
  [300, /light/], [500, /medium/], [700, /bold/], [900, /black|heavy/]
];

async function loadFontIndex() {
  if (fontIndex) return fontIndex;
  const index = new Map();
  const fonts = await figma.listAvailableFontsAsync();
  for (const f of fonts) {
    const key = norm(f.fontName.family);
    if (!index.has(key)) index.set(key, { family: f.fontName.family, styles: [] });
    index.get(key).styles.push(f.fontName.style);
  }
  fontIndex = index;
  return index;
}

function styleWeight(style) {
  const s = norm(style);
  for (const pair of WEIGHTS) if (/** @type {RegExp} */ (pair[1]).test(s)) return /** @type {number} */ (pair[0]);
  return 400;
}

/** Closest available style, e.g. weight 600 italic -> "Semi Bold Italic". */
function pickStyle(styles, weight, italic) {
  let best = styles[0], score = Infinity;
  for (const s of styles) {
    const isItalic = /italic|oblique/i.test(s);
    const odd = /condensed|expanded|narrow|wide|display|caption/i.test(s) ? 40 : 0;
    const sc = Math.abs(styleWeight(s) - weight) + (isItalic === italic ? 0 : 1000) + odd;
    if (sc < score) { score = sc; best = s; }
  }
  return best;
}

async function resolveFont(style) {
  const key = style.families.join() + '|' + style.weight + '|' + style.italic;
  const hit = fontCache.get(key);
  if (hit) {
    if (hit.swap) substituted.add(hit.swap);
    return hit.font;
  }
  const index = await loadFontIndex();
  const wanted = style.families[0] || '';
  const tries = [];
  for (const fam of style.families) {
    const n = norm(fam);
    if (index.has(n)) tries.push(index.get(n));
    else if (GENERIC[n]) for (const g of GENERIC[n]) if (index.has(norm(g))) tries.push(index.get(norm(g)));
  }
  if (index.has('inter')) tries.push(index.get('inter'));
  for (const entry of tries) {
    const font = { family: entry.family, style: pickStyle(entry.styles, style.weight, style.italic) };
    try {
      await figma.loadFontAsync(font);
      const swap = norm(entry.family) !== norm(wanted) && !GENERIC[norm(wanted)] ? wanted + ' → ' + entry.family : '';
      fontCache.set(key, { font: font, swap: swap });
      if (swap) substituted.add(swap);
      return font;
    } catch (e) { /* try the next family */ }
  }
  const last = { family: 'Inter', style: 'Regular' };
  await figma.loadFontAsync(last);
  fontCache.set(key, { font: last, swap: '' });
  return last;
}

// ---------- paints ----------

function toPaints(fills) {
  return (fills || []).map((f) => {
    if (f.type !== 'IMAGE') return f;
    if (f.bytes) {
      try {
        /** @type {any} */
        const paint = { type: 'IMAGE', scaleMode: f.scaleMode, imageHash: figma.createImage(f.bytes).hash };
        if (f.scalingFactor) paint.scalingFactor = f.scalingFactor;
        return paint;
      } catch (e) { problems.add('One or more images could not be read by Figma'); }
    }
    if (f.url && linked.get(f.url)) return { type: 'IMAGE', scaleMode: f.scaleMode, imageHash: linked.get(f.url) };
    return { type: 'SOLID', color: { r: 0.85, g: 0.86, b: 0.88 } };
  });
}

/** Fetch linked images that the plugin window wasn't allowed to read. */
async function loadLinked(tree) {
  const urls = new Set();
  (function walk(d) {
    for (const f of d.fills || []) if (f.url && !linked.has(f.url)) urls.add(f.url);
    (d.children || []).forEach(walk);
  })(tree);
  await Promise.all(Array.from(urls).map(async (url) => {
    const late = new Promise((res) => setTimeout(() => res(null), 15000));
    try {
      const image = await Promise.race([figma.createImageAsync(url), late]);
      linked.set(url, image ? image.hash : null);
    } catch (e) { linked.set(url, null); }
    if (!linked.get(url)) problems.add('Some linked images could not be downloaded, so they are grey boxes');
  }));
}

/** Run one property change; a layer should never be lost over a detail. */
function attempt(what, fn) {
  try { fn(); } catch (e) { problems.add(what); console.log(what, e); }
}

function applyVisuals(node, d) {
  node.fills = toPaints(d.fills);
  if (d.strokes) {
    attempt('Some borders could not be applied', () => {
      node.strokes = d.strokes;
      node.strokeAlign = 'INSIDE';
      const w = d.strokeWeights;
      if (w[0] === w[1] && w[1] === w[2] && w[2] === w[3]) node.strokeWeight = w[0];
      else { node.strokeTopWeight = w[0]; node.strokeRightWeight = w[1]; node.strokeBottomWeight = w[2]; node.strokeLeftWeight = w[3]; }
      if (d.dash) node.dashPattern = d.dash;
    });
  }
  if (d.radius) {
    node.topLeftRadius = d.radius[0]; node.topRightRadius = d.radius[1];
    node.bottomRightRadius = d.radius[2]; node.bottomLeftRadius = d.radius[3];
  }
  if (d.effects) attempt('Some shadows or blurs could not be applied', () => { node.effects = d.effects; });
}

// ---------- layers ----------

const MIN = 0.01;
const size = (v) => Math.max(MIN, v);

let tapNodes = null; // [node, tap id] while a frame is built

/** Build one page frame and place it in the row. Returns [frame, tapped layers]. */
async function placeFrame(tree) {
  tapNodes = [];
  const root = await build(tree);
  const taps = tapNodes; tapNodes = null;
  figma.currentPage.appendChild(root);
  if (tree.type === 'frame') applySizing(root, tree, false);
  if (!cursor) cursor = { x: Math.round(figma.viewport.center.x - root.width / 2), y: Math.round(figma.viewport.center.y - Math.min(root.height, 900) / 2) };
  root.x = cursor.x; root.y = cursor.y;
  cursor.x += Math.ceil(root.width) + 80;
  batch.push(root);
  return [root, taps];
}

async function setTap(node, dest) {
  const r = [{ trigger: { type: 'ON_CLICK' }, actions: [{ type: 'NODE', destinationId: dest.id, navigation: 'NAVIGATE', transition: { type: 'DISSOLVE', duration: 0.2, easing: { type: 'EASE_OUT' } }, preserveScrollPosition: false }] }];
  if (typeof node.setReactionsAsync === 'function') await node.setReactionsAsync(r); else node.reactions = r;
}

/** Tap states: each becomes a frame, and the buttons link between them like in the browser. */
async function buildStates(base, baseTaps, states) {
  const byTap = new Map(), frames = [];
  for (const st of states) {
    animated = [];
    const [f, taps] = await placeFrame(st.tree);
    byTap.set(st.tap, f); frames.push([f, taps, st.tap, st.back || []]);
  }
  try {
    for (const [node, t] of baseTaps) if (byTap.has(t)) await setTap(node, byTap.get(t));
    for (const [, taps, own, back] of frames) for (const [node, t] of taps) {
      if (t === own || back.includes(t)) await setTap(node, base); // tapping again, or Close, goes back
      else if (byTap.has(t)) await setTap(node, byTap.get(t));
    }
    const start = figma.currentPage.flowStartingPoints || [];
    if (!start.some((s) => s.nodeId === base.id)) figma.currentPage.flowStartingPoints = start.concat([{ nodeId: base.id, name: base.name }]);
  } catch (e) { problems.add('Some tap links could not be added'); console.log(e); }
  return frames.length;
}

async function build(d) {
  let node;
  if (d.type === 'text') node = await buildText(d);
  else if (d.type === 'svg') node = buildSvg(d);
  else if (d.type === 'image') {
    node = figma.createRectangle();
    node.resize(size(d.w), size(d.h));
    applyVisuals(node, d);
  } else node = await buildFrame(d);
  if (d.name) node.name = d.name;
  if (d.tap !== undefined && tapNodes) tapNodes.push([node, d.tap]);
  if (d.opacity !== undefined) node.opacity = d.opacity;
  if (d.motion) {
    animated.push([node, d]);
    if (d.motion.bg || d.motion.fg) colorAnimated.add(node.id);
  }
  return node;
}

function buildSvg(d) {
  let node;
  try { node = figma.createNodeFromSvg(d.svg); } catch (e) {
    problems.add('One or more icons could not be read by Figma');
    node = figma.createFrame();
    node.fills = [];
  }
  if (Math.abs(node.width - d.w) > 0.5 || Math.abs(node.height - d.h) > 0.5) node.resize(size(d.w), size(d.h));
  return node;
}

async function buildFrame(d) {
  const f = figma.createFrame();
  const L = d.layout;
  if (L) {
    f.layoutMode = L.dir === 'H' ? 'HORIZONTAL' : 'VERTICAL';
    f.primaryAxisSizingMode = 'FIXED';
    f.counterAxisSizingMode = 'FIXED';
    f.paddingTop = L.pad.t; f.paddingRight = L.pad.r; f.paddingBottom = L.pad.b; f.paddingLeft = L.pad.l;
    f.itemSpacing = L.gap;
    f.primaryAxisAlignItems = L.primary;
    f.counterAxisAlignItems = L.counter;
    if (L.wrap) { f.layoutWrap = 'WRAP'; f.counterAxisSpacing = L.crossGap; }
  }
  f.resize(size(d.w), size(d.h));
  applyVisuals(f, d);
  // Figma only draws shadow spread on frames that clip their content.
  const spread = (d.effects || []).some((e) => e.spread);
  const inside = d.children.every((c) => c.x >= -1 && c.y >= -1 && c.x + c.w <= d.w + 1 && c.y + c.h <= d.h + 1);
  f.clipsContent = !!d.clip || (spread && inside);

  for (const c of d.children) {
    const node = await build(c);
    f.appendChild(node);
    if (c.mask) attempt('A fade could not be applied', () => { node.isMask = true; });
    if (L && c.absolute) node.layoutPositioning = 'ABSOLUTE';
    if (!L || c.absolute) {
      position(node, c);
      if (c.constraints && 'constraints' in node) node.constraints = c.constraints;
    } else if (c.rotation) node.rotation = -c.rotation;
    applySizing(node, c, !!L && !c.absolute);
  }
  return f;
}

/** Place a layer by its top-left corner, allowing for rotation about its centre. */
function position(node, c) {
  if (!c.rotation) { node.x = c.x; node.y = c.y; return; }
  const a = c.rotation * Math.PI / 180, cos = Math.cos(a), sin = Math.sin(a), hw = c.w / 2, hh = c.h / 2;
  node.rotation = -c.rotation;
  node.x = c.x + hw - (hw * cos - hh * sin);
  node.y = c.y + hh - (hw * sin + hh * cos);
}

/** Fixed / Hug / Fill. Runs after the layer is inside its parent. */
function applySizing(node, d, inFlow) {
  const auto = d.type === 'frame' && d.layout;
  for (const axis of ['H', 'V']) {
    const want = axis === 'H' ? d.sizeH : d.sizeV;
    const prop = axis === 'H' ? 'layoutSizingHorizontal' : 'layoutSizingVertical';
    if (want === 'FILL' && inFlow) attempt('Some layers could not be set to fill', () => { node[prop] = 'FILL'; });
    else if (want === 'HUG' && auto) attempt('Some layers could not be set to hug', () => { node[prop] = 'HUG'; });
  }
  // Text that fills its column still grows downwards.
  if (d.type === 'text' && inFlow && d.sizeH === 'FILL') node.textAutoResize = 'HEIGHT';
  // ...but, like the browser, not narrower than its longest word.
  if (d.type === 'text' && inFlow && d.sizeH === 'FILL' && d.minW > 0) attempt('Some text could not be given a minimum width', () => { node.minWidth = d.minW; });
}

async function buildText(d) {
  const t = figma.createText();
  const fonts = [];
  for (const s of d.segs) fonts.push(await resolveFont(s.style));
  t.fontName = fonts[0];
  t.characters = d.chars;
  d.segs.forEach((s, i) => {
    const a = s.start, b = s.end, st = s.style;
    if (b <= a) return;
    t.setRangeFontName(a, b, fonts[i]);
    t.setRangeFontSize(a, b, Math.max(1, st.size));
    t.setRangeFills(a, b, toPaints(st.fills));
    if (st.spacing) t.setRangeLetterSpacing(a, b, { unit: 'PIXELS', value: st.spacing });
    if (st.textCase !== 'ORIGINAL') t.setRangeTextCase(a, b, st.textCase);
    if (st.deco) t.setRangeTextDecoration(a, b, st.deco);
  });
  t.lineHeight = d.lineHeight ? { unit: 'PIXELS', value: d.lineHeight } : { unit: 'AUTO' };
  t.textAlignHorizontal = d.align;
  if (d.sizeH === 'HUG') t.textAutoResize = 'WIDTH_AND_HEIGHT';
  else { t.resize(size(d.w), size(d.h)); t.textAutoResize = 'HEIGHT'; }
  if (d.truncate) { t.textTruncation = 'ENDING'; t.maxLines = d.truncate; }
  return t;
}

// ---------- animation ----------

const MOTION_FIELDS = { x: 'TRANSLATION_X', y: 'TRANSLATION_Y', r: 'ROTATION', s: 'SCALE_XY', o: 'OPACITY', w: 'WIDTH', h: 'HEIGHT' };

/**
 * Write keyframes to Figma Motion (beta). Translation, rotation and scale are
 * relative to the resting layer; the rest are absolute. In Figma a keyframe's
 * easing describes the way INTO it, and rotation runs opposite to CSS.
 */
function applyMotion(timeline) {
  let done = 0;
  if (!animated.length) return 0;
  if (typeof animated[0][0].applyManualKeyframeTrack !== 'function') {
    problems.add('Animations were skipped because this version of Figma does not support Motion. Update Figma and try again');
    return 0;
  }
  for (const [node, d] of animated) {
    let ok = false;
    for (const key of Object.keys(d.motion)) {
      /** @type {any} */
      let field = { type: 'PROPERTY', name: MOTION_FIELDS[key] };
      if (key === 'bg' || key === 'fg') {
        if ((key === 'fg') !== (node.type === 'TEXT')) continue;
        const fills = node.fills;
        if (!Array.isArray(fills) || !fills.length || fills[0].type !== 'SOLID') continue;
        field = { type: 'INDEXED_ITEM', collection: 'fills', index: 0 };
      }
      const keyframes = d.motion[key].map((k) => {
        const value = key === 's' ? { type: 'VECTOR', value: k.v }
          : key === 'bg' || key === 'fg' ? { type: 'COLOR', value: k.v }
          : { type: 'FLOAT', value: key === 'r' ? -k.v : k.v };
        const easing = k.e === 'hold' ? { type: 'HOLD' } : k.e ? { type: 'CUSTOM_CUBIC_BEZIER', easingFunctionCubicBezier: { x1: k.e[0], y1: k.e[1], x2: k.e[2], y2: k.e[3] } } : { type: 'LINEAR' };
        return { timelinePosition: k.t, value: value, easing: easing };
      });
      attempt('Some animations could not be applied', () => { node.applyManualKeyframeTrack(field, { keyframes: keyframes }); ok = true; });
    }
    if (ok) done++;
  }
  if (done && timeline) {
    attempt('The animation length could not be set', () => {
      const line = animated[0][0].timelines[0];
      if (line) animated[0][0].setTimelineDuration(line.id, Math.max(0.1, timeline.duration));
    });
  }
  return done;
}

// ---------- styles ----------

const STYLE_FOLDER = 'From HTML/';
const hexOf = (c) => '#' + [c.r, c.g, c.b].map((v) => ('0' + Math.round(v * 255).toString(16)).slice(-2)).join('');

/** A plain name such as "Blue 600" for a colour the design didn't name. */
function describeColor(c) {
  const max = Math.max(c.r, c.g, c.b), min = Math.min(c.r, c.g, c.b), d = max - min, light = (max + min) / 2;
  if (light > 0.995) return 'White';
  if (light < 0.005) return 'Black';
  const shade = Math.min(950, Math.max(50, Math.round((1 - light) * 20) * 50));
  if (d < 0.06) return 'Grey ' + shade;
  let h = max === c.r ? ((c.g - c.b) / d) % 6 : max === c.g ? (c.b - c.r) / d + 2 : (c.r - c.g) / d + 4;
  h = (h * 60 + 360) % 360;
  /** @type {[number, string][]} */
  const hues = [[15, 'Red'], [42, 'Orange'], [66, 'Yellow'], [165, 'Green'], [195, 'Teal'], [255, 'Blue'], [290, 'Purple'], [345, 'Pink'], [361, 'Red']];
  for (const pair of hues) if (h < pair[0]) return pair[1] + ' ' + shade;
  return 'Colour ' + shade;
}

/**
 * Turn repeated colours and text settings into shared styles. A matching style
 * already in the file is reused, so converting again doesn't create doubles.
 */
async function makeStyles(roots) {
  const colors = new Map(), texts = new Map();
  const plain = (paints) => Array.isArray(paints) && paints.length === 1 && paints[0].type === 'SOLID' && paints[0].visible !== false && (paints[0].opacity === undefined || paints[0].opacity > 0.999) ? hexOf(paints[0].color) : null;
  const note = (map, key, sample, use) => { if (!map.has(key)) map.set(key, { sample: sample, uses: [] }); map.get(key).uses.push(use); };

  const visit = (n) => {
    const still = !colorAnimated.has(n.id);
    if (n.type === 'TEXT') {
      const parts = n.getStyledTextSegments(['fills', 'fontName', 'fontSize', 'lineHeight', 'letterSpacing', 'textCase', 'textDecoration']);
      for (const p of parts) {
        const whole = parts.length === 1, hex = plain(p.fills);
        if (hex && still) note(colors, hex, p.fills[0].color, (id) => whole ? n.setFillStyleIdAsync(id) : n.setRangeFillStyleIdAsync(p.start, p.end, id));
        if (p.textDecoration !== 'NONE') continue; // a style would remove the underline
        const key = JSON.stringify([p.fontName.family, p.fontName.style, p.fontSize, p.lineHeight, p.letterSpacing, p.textCase]);
        note(texts, key, p, (id) => whole ? n.setTextStyleIdAsync(id) : n.setRangeTextStyleIdAsync(p.start, p.end, id));
      }
      return;
    }
    if (still && 'fills' in n && plain(n.fills)) note(colors, plain(n.fills), n.fills[0].color, (id) => n.setFillStyleIdAsync(id));
    if ('strokes' in n && plain(n.strokes)) note(colors, plain(n.strokes), n.strokes[0].color, (id) => n.setStrokeStyleIdAsync(id));
    if ('children' in n) n.children.forEach(visit);
  };
  roots.forEach(visit);

  const made = { colors: 0, texts: 0 };
  const unique = (name, taken, detail) => { let out = taken.has(name) ? name + ' ' + detail : name, i = 2; while (taken.has(out)) out = name + ' ' + detail + ' ' + i++; taken.add(out); return out; };
  const use = async (entry, style) => { for (const u of entry.uses) { try { await u(style.id); } catch (e) { problems.add('Some layers could not be linked to a style'); console.log(e); } } };

  const paintStyles = await figma.getLocalPaintStylesAsync();
  const taken = new Set(paintStyles.map((s) => s.name)), byHex = new Map();
  for (const s of paintStyles) { const h = plain(s.paints); if (h && !byHex.has(h)) byHex.set(h, s); }
  for (const pair of colors) {
    const hex = pair[0], entry = pair[1];
    let style = byHex.get(hex);
    if (!style) {
      if (entry.uses.length < (colorNames[hex] ? 1 : 2)) continue; // a one-off colour doesn't need a style
      style = figma.createPaintStyle();
      style.name = unique(STYLE_FOLDER + (colorNames[hex] || describeColor(entry.sample)).replace(/\//g, ' '), taken, hex);
      style.paints = [{ type: 'SOLID', color: { r: entry.sample.r, g: entry.sample.g, b: entry.sample.b } }];
      made.colors++;
    }
    await use(entry, style);
  }

  const round = (v) => Math.round(v * 100) / 100;
  const sig = (s) => JSON.stringify([s.fontName.family, s.fontName.style, round(s.fontSize), s.lineHeight.unit, round(s.lineHeight.value || 0), s.letterSpacing.unit, round(s.letterSpacing.value), s.textCase]);
  const textStyles = await figma.getLocalTextStylesAsync(), bySig = new Map(), takenText = new Set(textStyles.map((s) => s.name));
  for (const s of textStyles) if (!bySig.has(sig(s))) bySig.set(sig(s), s);
  for (const entry of texts.values()) {
    const p = entry.sample;
    let style = bySig.get(sig(p));
    if (!style) {
      if (entry.uses.length < 2) continue;
      style = figma.createTextStyle();
      style.name = unique(STYLE_FOLDER + p.fontName.family + ' ' + round(p.fontSize) + ' ' + p.fontName.style + (p.textCase === 'UPPER' ? ' Caps' : ''), takenText, p.lineHeight.unit === 'PIXELS' ? 'line ' + round(p.lineHeight.value) : 'auto line');
      style.fontName = p.fontName; style.fontSize = p.fontSize; style.lineHeight = p.lineHeight;
      style.letterSpacing = p.letterSpacing; style.textCase = p.textCase;
      bySig.set(sig(p), style);
      made.texts++;
    }
    await use(entry, style);
  }
  return made;
}

// ---------- messages from the plugin window ----------

const count = (n) => 1 + ('children' in n ? n.children.reduce((s, c) => s + count(c), 0) : 0);

figma.ui.onmessage = async (msg) => {
  if (msg.type === 'start') {
    substituted = new Set(); problems = new Set(); batch = []; cursor = null;
    linked = new Map(); colorNames = {}; colorAnimated = new Set();
    return;
  }
  if (msg.type === 'plan') { figma.ui.postMessage(await planState()); return; }
  if (msg.type === 'pro') { pro = !!msg.on; if (msg.cache) await figma.clientStorage.setAsync('proCache', msg.cache); return; }
  if (msg.type === 'license') {
    // The window checks the signature first; this only stores what passed.
    if (msg.license) await figma.clientStorage.setAsync('license', msg.license); else await figma.clientStorage.deleteAsync('license');
    pro = !!msg.license;
    figma.ui.postMessage(await planState());
    return;
  }
  if (msg.type === 'open') { if (/^https:\/\//.test(msg.url)) figma.openExternal(msg.url); return; }
  if (msg.type === 'build') {
    if (!(await allowed())) { figma.ui.postMessage({ type: 'failed', limit: true, message: 'Free limit reached: ' + PLAN.freePerMonth + ' designs this month' }); return; }
    try {
      animated = [];
      Object.assign(colorNames, msg.tree.colorNames || {});
      await loadLinked(msg.tree);
      const [root, taps] = await placeFrame(msg.tree);
      const moving = applyMotion(msg.tree.timeline);
      const states = msg.tree.states && msg.tree.states.length ? await buildStates(root, taps, msg.tree.states) : 0;
      await used();
      figma.ui.postMessage({ type: 'built', layers: count(root), animated: moving, states: states });
    } catch (e) {
      figma.ui.postMessage({ type: 'failed', message: String((e && e.message) || e) });
    }
    return;
  }
  if (msg.type === 'finish') {
    let made = { colors: 0, texts: 0 };
    if (batch.length) {
      if (msg.styles) {
        try { made = await makeStyles(batch); } catch (e) { problems.add('Styles could not be created'); console.log(e); }
      }
      figma.currentPage.selection = batch;
      figma.viewport.scrollAndZoomIntoView(batch);
    }
    figma.ui.postMessage({ type: 'report', made: made, fonts: Array.from(substituted), problems: Array.from(problems) });
    figma.ui.postMessage(await planState());
  }
};
