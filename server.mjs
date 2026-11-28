#!/usr/bin/env node
// Shelf Truth: a Telegraph Provider for LIVE_SHELF_PRICE_GENERAL and SKU_IN_STOCK_GENERAL that reads the
// store's own product data and resolves the exact variant (size, memory, colour) instead of guessing.
//
// Sources, in order: Shopify product JSON (/products/<handle>.js, every variant with price and availability),
// Shopify search (/search/suggest.json) for names and SKUs, then schema.org JSON-LD offers on the product page.
// When the variant cannot be resolved it answers null with a reason. A wrong price is worse than no price.
//
//   PORT=8790 node server.mjs
import http from 'node:http';
import { returnPolicy } from './returns.mjs';

const PORT = Number(process.env.PORT || 8790);
const UA = 'Mozilla/5.0 (compatible; ShelfTruth/1.0; +https://github.com/mmajjd926-netizen/shelf-truth)';
const TIMEOUT = 12000;
const cache = new Map(); // url -> { t, v }
const TTL = 10 * 60e3;

// ---------- fetching ----------
// A host that timed out, refused us or rate-limited us is not asked again for 10 minutes, so one request
// does not wait through four 12-second timeouts (Telegraph askers give up after about a minute).
const blocked = new Map(); // host -> { until, why }
const BLOCK_MS = 10 * 60e3;
export function hostBlocked(url) { const b = blocked.get(new URL(url).host); return b && Date.now() < b.until ? b.why : null; }
async function get(url, { json = false } = {}) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < TTL) return hit.v;
  const host = new URL(url).host;
  const why = hostBlocked(url);
  if (why) throw Object.assign(new Error(why), { blocked: true });
  let r;
  try { r = await fetch(url, { headers: { 'user-agent': UA, accept: json ? 'application/json' : 'text/html,application/json' }, redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT) }); }
  catch (e) { const w = `${host} did not answer (${e.name === 'TimeoutError' ? 'timeout' : 'connection failed'}); it may block automated readers`; blocked.set(host, { until: Date.now() + BLOCK_MS, why: w }); throw new Error(w); }
  if (r.status === 429 || r.status === 403 || r.status === 435) blocked.set(host, { until: Date.now() + (r.status === 429 ? 2 * 60e3 : BLOCK_MS), why: `${host} refused automated reads (HTTP ${r.status})` });
  if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status} from ${new URL(url).host}`), { http: r.status });
  const text = await r.text();
  const v = json ? JSON.parse(text) : text;
  cache.set(url, { t: Date.now(), v, finalUrl: r.url });
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return v;
}

// ---------- parsing the request ----------
const isUrl = s => /^https?:\/\//i.test(String(s || '').trim());
// A few store names that askers send without a domain.
const STORE_NAMES = { target: 'www.target.com', 'best buy': 'www.bestbuy.com', bestbuy: 'www.bestbuy.com', amazon: 'www.amazon.com', walmart: 'www.walmart.com',
  apple: 'www.apple.com', 'apple store': 'www.apple.com', nike: 'www.nike.com', ikea: 'www.ikea.com', allbirds: 'www.allbirds.com', 'the pi hut': 'thepihut.com', pimoroni: 'shop.pimoroni.com' };
function storeOrigin(store, product) {
  if (isUrl(product)) return new URL(product.trim()).origin;
  const s = String(store || '').trim();
  if (isUrl(s)) return new URL(s).origin;
  const m = s.toLowerCase().match(/([a-z0-9-]+(\.[a-z0-9-]+)+)/); // "thepihut.com", "shop.pimoroni.com"
  if (m) return 'https://' + m[1].replace(/^www\./, 'www.');
  const named = STORE_NAMES[s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()];
  return named ? 'https://' + named : null;
}
const ENT = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
const decode = s => String(s || '').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&([a-z]+);/g, (m, n) => ENT[n] ?? m);
const norm = s => decode(s).toLowerCase().replace(/['\u2019]/g, '').replace(/(\d)[\s-]+(gb|tb|mb|ml|l|kg|g|mm|cm|m|in|inch|w|v|mah)\b/g, '$1$2').replace(/[^a-z0-9.]+/g, ' ').trim();
// "Runners" and "Runner", "Men's" and "Mens" are the same word for matching.
const stem = t => t.length > 3 && /[a-z]s$/.test(t) && !/(ss|us|is)$/.test(t) && !/^\d/.test(t) ? t.slice(0, -1) : t;
const tokens = s => norm(s).split(' ').filter(t => t && !STOP.has(t)).map(stem);
const STOP = new Set(['the', 'a', 'an', 'and', 'with', 'for', 'of', 'in', 'on', 'by', 'to', 'buy', 'price', 'new']);
// Words that describe a spec ("2GB RAM", "8GB memory") but rarely appear in product titles.
const FILLER = new Set(['ram', 'memory', 'storage', 'version', 'edition', 'colour', 'color']);
const SPEC = /^\d+(\.\d+)?(gb|tb|mb|ml|l|kg|g|mm|cm|m|in|inch|w|v|mah|pack|pcs|x)$/; // tokens that pick a variant

function score(queryToks, text) {
  const t = new Set(tokens(text));
  let s = 0;
  for (const q of queryToks) if (t.has(q)) s += SPEC.test(q) ? 3 : 1;
  return s;
}

// ---------- Shopify ----------
async function shopifyProduct(origin, handle) {
  try { return await get(`${origin}/products/${encodeURIComponent(handle)}.js`, { json: true }); } catch { return null; }
}
async function shopifyCurrency(origin) {
  try { const c = await get(`${origin}/cart.js`, { json: true }); return c?.currency || null; } catch { return null; }
}
async function shopifySearch(origin, q) {
  try {
    const j = await get(`${origin}/search/suggest.json?q=${encodeURIComponent(q)}&resources[type]=product&resources[limit]=8&resources[options][fields]=title,variants.sku,variants.title,product_type,tag`, { json: true });
    return j?.resources?.results?.products || [];
  } catch { return []; }
}

// Pick the variant the request means. Returns { variant, how } or { variant: null, why }.
const optionValues = v => [v.option1, v.option2, v.option3, ...String(v.title || '').split(/\s*\/\s*/)].filter(Boolean).map(x => String(x).trim().toLowerCase());
const SIZE_WORDS = { small: 's', medium: 'm', large: 'l', 'extra large': 'xl', 'x-large': 'xl' };
// "Wool Runners in size 12", "size: M", "US size 10.5" -> { size: '12', rest: 'Wool Runners' }
function splitSize(text) {
  const m = String(text || '').match(/\b(?:in\s+)?(?:an?\s+)?(?:(?:us|uk|eu)\s+)?(?:men'?s\s+|women'?s\s+)?size\s*:?\s*(\d{1,2}(?:\.5)?|xxs|xs|s|m|l|xl|xxl|xxxl|2xl|3xl|small|medium|large|extra large|x-large)\b(?:\s*(?:us|uk|eu)\b)?/i);
  if (!m) return { size: null, rest: text };
  const raw = m[1].toLowerCase();
  return { size: SIZE_WORDS[raw] || raw, rest: (text.slice(0, m.index) + ' ' + text.slice(m.index + m[0].length)).replace(/\s+/g, ' ').trim() };
}
const sizeEq = (a, b) => a === b || SIZE_WORDS[a] === b || a === SIZE_WORDS[b];

function pickVariant(p, { variantId, sku, text, size }) {
  let vs = p.variants || [];
  if (size && !variantId) {
    const hit = vs.filter(v => optionValues(v).some(o => sizeEq(o, size)));
    if (!hit.length) return { variant: null, why: `no size ${size} variant (sizes: ${[...new Set(vs.map(v => v.option1 || v.title))].slice(0, 12).join(', ')})`, noSize: true };
    if (hit.length === 1) return { variant: hit[0], how: `size ${size}` };
    vs = hit; p = { ...p, variants: hit };
  }
  if (variantId) { const v = vs.find(v => String(v.id) === String(variantId)); if (v) return { variant: v, how: 'variant id in the URL' }; }
  if (sku) { const v = vs.find(v => v.sku && v.sku.toLowerCase() === String(sku).toLowerCase()); if (v) return { variant: v, how: 'exact SKU' }; }
  const specs = tokens(text).filter(t => SPEC.test(t));
  const fits = v => specs.every(t => tokens(`${p.title} ${v.title} ${v.sku || ''}`).includes(t));
  if (vs.length === 1) return fits(vs[0]) ? { variant: vs[0], how: 'the product has a single variant' } : { variant: null, why: `the only variant (${vs[0].title}) does not match ${specs.join(', ')}` };
  const q = tokens(text).filter(t => !tokens(p.title).includes(t) || SPEC.test(t));
  const ranked = vs.map(v => ({ v, s: score(q, `${v.title} ${v.sku || ''}`) })).sort((a, b) => b.s - a.s);
  if (ranked[0]?.s > 0 && ranked[0].s > (ranked[1]?.s ?? 0)) return { variant: ranked[0].v, how: `variant "${ranked[0].v.title}" matches the request` };
  if (!specs.length && !vs.some(v => tokens(v.title).some(t => SPEC.test(t)))) {
    const d = vs.find(v => v.available) || vs[0];
    return { variant: d, how: `default variant "${d.title}" (other variants differ only in ${vs.filter(v => v !== d).map(v => v.title).slice(0, 4).join(', ')})`, weak: true };
  }
  return { variant: null, why: `${vs.length} variants (${vs.slice(0, 6).map(v => v.title).join(', ')}${vs.length > 6 ? ', …' : ''}) and the request does not say which` };
}


// A search hit counts only if every word of the request that is not a variant spec (8GB, 500ml) is in its title.
// Among those, the title with the fewest extra words wins ("Raspberry Pi Pico 2" beats "Breadboard Kit for Raspberry Pi Pico").
function bestProduct(results, query) {
  const q = tokens(query); const need = q.filter(t => !SPEC.test(t) && !FILLER.has(t));
  const ok = results.map(r => {
    const tt = new Set(tokens(`${r.title} ${r.handle?.replace(/-/g, ' ')}`));
    if (!need.every(t => tt.has(t))) return null;
    const vt = new Set(tokens(`${r.title} ${r.variants || ''}`));
    if (r.variants != null && !q.filter(t => SPEC.test(t)).every(t => vt.has(t))) return null;
    return { r, extra: [...new Set(tokens(r.title))].filter(t => !q.includes(t)).length };
  }).filter(Boolean).sort((a, b) => a.extra - b.extra);
  // Ambiguous: several products fit equally well, or the best one is mostly words the request did not use.
  if (!ok.length || ok[0].extra > 3 || (ok[1] && ok[1].extra === ok[0].extra)) return null;
  return ok[0].r;
}

// SKU lookup: the store's product catalogue (/products.json), cached for 6 h.
const catalogues = new Map();
async function shopifyBySku(origin, sku) {
  const key = String(sku).toLowerCase();
  const cat = await catalogue(origin);
  const handle = cat.bySku.get(key);
  return handle ? shopifyProduct(origin, handle) : null;
}
async function catalogue(origin) {
  let cat = catalogues.get(origin);
  if (cat && Date.now() - cat.t < 6 * 3600e3) return cat;
  // A store that rate-limits us (HTTP 429) part-way keeps what we already read, but only for 10 minutes,
  // so the catalogue is completed on a later request instead of staying short for 6 hours.
  const bySku = new Map(), items = [];
  let complete = true;
  for (let page = 1; page <= 40; page++) {
    let j; try { j = await get(`${origin}/products.json?limit=250&page=${page}`, { json: true }); } catch { complete = false; break; }
    const ps = j?.products || []; if (!ps.length) break;
    for (const p of ps) {
      items.push({ handle: p.handle, title: p.title, variants: (p.variants || []).map(v => `${v.title} ${v.sku || ''}`).join(' ') });
      for (const v of p.variants || []) if (v.sku) bySku.set(String(v.sku).toLowerCase(), p.handle);
    }
    if (ps.length < 250) break;
    await new Promise(r => setTimeout(r, 400));   // be gentle with the store
  }
  cat = { t: complete ? Date.now() : Date.now() - 6 * 3600e3 + 10 * 60e3, bySku, items, complete };
  if (items.length || complete) catalogues.set(origin, cat);
  return cat;
}

async function viaShopify(origin, { url, text, sku, size }) {
  let handle = null, variantId = null;
  if (url) {
    const u = new URL(url);
    const m = u.pathname.match(/\/products\/([^/?#]+)/);
    if (m) handle = decodeURIComponent(m[1]);
    variantId = u.searchParams.get('variant');
  }
  let p = handle ? await shopifyProduct(origin, handle) : null;
  if (!p && !url) {
    if (sku) p = await shopifyBySku(origin, sku);
    if (!p) {
      let best = bestProduct(await shopifySearch(origin, sku || text), sku || text);
      // Store search often finds nothing for "Raspberry Pi 4 Model B (2GB RAM)": retry with the model words only.
      const core = !sku && tokens(text).filter(t => !SPEC.test(t) && !FILLER.has(t)).join(' ');
      if (!best && core && core !== tokens(text).join(' ')) best = bestProduct(await shopifySearch(origin, core), text);
      if (!best) best = bestProduct((await catalogue(origin)).items, sku || text);
      if (best) { handle = best.handle; p = await shopifyProduct(origin, handle); }
    }
  }
  if (!p || !Array.isArray(p.variants)) return null;
  const pick = pickVariant(p, { variantId, sku, text, size });
  const currency = await shopifyCurrency(origin);
  const base = { source_url: `${origin}/products/${p.handle}${pick.variant ? `?variant=${pick.variant.id}` : ''}`, method: 'shopify product json', product_title: p.title };
  if (!pick.variant) return { ...base, unresolved: pick.why, variants: p.variants.map(v => ({ title: v.title, sku: v.sku, price: v.price / 100, available: v.available })) };
  const v = pick.variant;
  return { ...base, how: pick.how, weak: !!pick.weak, title: v.title && v.title !== 'Default Title' ? `${p.title} (${v.title})` : p.title, price: v.price / 100, currency, sku: v.sku || null, variant_id: String(v.id), available: !!v.available };
}


// ---------- one model sold as several colourway products ----------
// Allbirds, Gymshark and many apparel stores list each colour as its own product ("Men's Wool Runner - Natural Grey").
// When the request names the model but not the colour, read every colourway and answer for the asked size:
// in stock if at least one colourway has it, the price only if every colourway charges the same.
async function viaColourways(origin, { text, size }) {
  const need = [...new Set(tokens(text).filter(t => !SPEC.test(t)))];
  if (need.length < 2) return null;
  const cat = await catalogue(origin);
  const base = t => String(t).split(/\s+[-–—|]\s+/)[0];
  const group = cat.items.filter(it => { const b = new Set(tokens(base(it.title))); return b.size === need.length && need.every(t => b.has(t)); });
  if (!group.length) return null;
  const model = base(group[0].title);
  const rows = [];
  for (const it of group.slice(0, 16)) {
    const p = await shopifyProduct(origin, it.handle); if (!p?.variants) continue;
    const pick = size ? pickVariant(p, { text: '', size }) : null;
    const v = pick?.variant || null;
    rows.push({ title: p.title, url: `${origin}/products/${p.handle}${v ? `?variant=${v.id}` : ''}`, available: v ? !!v.available : null, price: v ? v.price / 100 : null, sku: v?.sku || null, noSize: !!pick?.noSize });
  }
  if (!rows.length) return null;
  const currency = await shopifyCurrency(origin);
  const colourways = rows.map(r => ({ title: r.title, available: r.available, price: r.price, sku: r.sku, url: r.url }));
  const src = { method: 'shopify product json (all colourways)', product_title: model, colourways };
  if (!size) return { ...src, source_url: origin, unresolved: `"${model}" comes in ${rows.length} colourways and several sizes; give the size (and colour) to check` };
  const withSize = rows.filter(r => !r.noSize);
  if (!withSize.length) return { ...src, source_url: origin, unresolved: `no colourway of "${model}" has a size ${size}` };
  const inStock = withSize.filter(r => r.available);
  const prices = [...new Set(withSize.map(r => r.price))];
  const first = inStock[0] || withSize[0];
  return { ...src, source_url: first.url, title: `${model} (size ${size}, any colour)`, available: inStock.length > 0, price: prices.length === 1 ? prices[0] : null,
    price_range: prices.length > 1 ? [Math.min(...prices), Math.max(...prices)] : null, currency, sku: null, colourway_level: true,
    how: `size ${size} checked in ${withSize.length === 1 ? 'the only listed colourway' : `all ${withSize.length} colourways`} of "${model}": in stock in ${inStock.length}${inStock.length ? ` (${inStock.slice(0, 4).map(r => base(r.title) === r.title ? r.title : r.title.slice(base(r.title).length).replace(/^\s*[-–—|]\s*/, '')).join('; ')}${inStock.length > 4 ? '; …' : ''})` : ''}` };
}

// ---------- WooCommerce Store API (public, no key) ----------
async function viaWoo(origin, { text, sku }) {
  let items;
  try { items = await get(`${origin}/wp-json/wc/store/v1/products?search=${encodeURIComponent(sku || text)}&per_page=20`, { json: true }); } catch { return null; }
  if (!Array.isArray(items) || !items.length) return null;
  let item = null;
  if (sku) item = items.find(i => i.sku && i.sku.toLowerCase() === String(sku).toLowerCase());
  if (!item) {
    const q = sku || text;
    const qSpec = tokens(q).some(t => SPEC.test(t));
    // In WooCommerce each size is often its own product ("Raspberry Pi 5 8GB RAM", "… 16GB RAM").
    // A request without a size must not silently get whichever size the search returned.
    const cands = items.filter(i => qSpec || !tokens(i.name).some(t => SPEC.test(t)));
    const best = bestProduct(cands.map(i => ({ title: i.name, handle: i.slug, _i: i })), q);
    item = best?._i || null;
    if (!item && !sku && !qSpec) {
      const need = tokens(q);
      const alts = items.filter(i => need.length && need.every(t => tokens(`${i.name} ${(i.slug || '').replace(/-/g, ' ')}`).includes(t)) && tokens(i.name).some(t => SPEC.test(t)))
        .sort((a, b) => tokens(a.name).filter(t => !need.includes(t)).length - tokens(b.name).filter(t => !need.includes(t)).length);
      if (alts.length) return { source_url: origin, method: 'woocommerce store api', product_title: q,
        unresolved: `${alts.length} products match (${alts.slice(0, 6).map(i => decode(i.name)).join(', ')}${alts.length > 6 ? ', …' : ''}) and the request does not say which size`,
        variants: alts.slice(0, 12).map(i => ({ title: decode(i.name), sku: i.sku || null, price: Number(i.prices?.price) / 10 ** (i.prices?.currency_minor_unit ?? 2), available: !!i.is_in_stock })) };
    }
  }
  if (!item) return null;
  const money = pr => pr ? Number(pr.price) / 10 ** (pr.currency_minor_unit ?? 2) : null;
  item.name = decode(item.name);
  let variants = [{ id: item.id, title: 'Default Title', price: Math.round(money(item.prices) * 100), available: !!item.is_in_stock, sku: item.sku || null }];
  if (item.type === 'variable' && Array.isArray(item.variations) && item.variations.length) {
    variants = [];
    for (const v of item.variations.slice(0, 12)) {
      try {
        const d = await get(`${origin}/wp-json/wc/store/v1/products/${v.id}`, { json: true });
        variants.push({ id: v.id, title: (v.attributes || []).map(a => a.value).join(' / ') || d.name, price: Math.round(money(d.prices) * 100), available: !!d.is_in_stock, sku: d.sku || null });
      } catch { /* skip */ }
    }
    if (!variants.length) return null;
  }
  const p = { title: item.name, handle: item.slug, variants };
  const pick = pickVariant(p, { sku, text });
  const base = { source_url: item.permalink, method: 'woocommerce store api', product_title: item.name };
  if (!pick.variant) return { ...base, unresolved: pick.why, variants: variants.map(v => ({ title: v.title, sku: v.sku, price: v.price / 100, available: v.available })) };
  const v = pick.variant;
  return { ...base, how: pick.how, weak: !!pick.weak, title: v.title && v.title !== 'Default Title' ? `${item.name} (${v.title})` : item.name,
    price: v.price / 100, currency: item.prices?.currency_code || null, sku: v.sku, variant_id: String(v.id), available: v.available };
}

// ---------- schema.org JSON-LD ----------
function jsonLdProducts(html) {
  const out = [];
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let j; try { j = JSON.parse(m[1].trim()); } catch { continue; }
    const walk = n => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) return n.forEach(walk);
      const t = [].concat(n['@type'] || []);
      if (t.includes('Product') || t.includes('ProductGroup')) out.push(n);
      if (n['@graph']) walk(n['@graph']);
      if (n.hasVariant) walk(n.hasVariant);
    };
    walk(j);
  }
  return out;
}
const AVAIL = a => a == null ? null : /InStock|LimitedAvailability|OnlineOnly|PreSale/i.test(String(a)) ? true : /OutOfStock|SoldOut|Discontinued/i.test(String(a)) ? false : null;

async function viaJsonLd(url, { text, sku }) {
  let html; try { html = await get(url); } catch (e) { return { error: e.message }; }
  const prods = jsonLdProducts(html);
  const offers = [];
  for (const p of prods) for (const o of [].concat(p.offers || [])) {
    for (const oo of [].concat(o.offers || o)) {
      const price = Number(oo.price ?? oo.lowPrice ?? oo.priceSpecification?.price);
      if (!isFinite(price) || price <= 0) continue;
      offers.push({ name: p.name, sku: oo.sku || p.sku || null, price, currency: oo.priceCurrency || oo.priceSpecification?.priceCurrency || null, available: AVAIL(oo.availability), low: oo['@type'] === 'AggregateOffer' });
    }
  }
  if (!offers.length) return { error: 'no schema.org Product offer with a price on the page' };
  let pick = null, how = '';
  if (sku) { pick = offers.find(o => o.sku && o.sku.toLowerCase() === String(sku).toLowerCase()); how = 'exact SKU'; }
  if (!pick && offers.length === 1 && !offers[0].low) { pick = offers[0]; how = 'the page has a single offer'; }
  if (!pick) {
    const q = tokens(text);
    const r = offers.map(o => ({ o, s: score(q, `${o.name} ${o.sku || ''}`) })).sort((a, b) => b.s - a.s);
    if (r[0]?.s > 0 && r[0].s > (r[1]?.s ?? 0) && !r[0].o.low) { pick = r[0].o; how = 'offer name matches the request'; }
  }
  if (!pick) return { unresolved: `${offers.length} offers on the page and the request does not say which`, method: 'schema.org JSON-LD', source_url: url };
  return { method: 'schema.org JSON-LD', source_url: url, how, title: pick.name, price: pick.price, currency: pick.currency, sku: pick.sku, available: pick.available };
}

// ---------- the two intents ----------
async function resolve({ text, store, sku }) {
  const url = isUrl(text) ? text.trim() : null;
  const origin = storeOrigin(store, url);
  if (!origin) return { error: `cannot locate the store "${store}": give its domain (e.g. thepihut.com) or a product URL` };
  let size = null;
  if (!url) {
    // The store's own name is not part of the product title ("Allbirds Men's Wool Runners" at allbirds.com).
    const brand = new URL(origin).host.replace(/^(www|shop|store)\./, '').split('.')[0];
    if (brand.length >= 4) { const t = text.replace(new RegExp(`\\b${brand}\\b`, 'ig'), ' ').replace(/\s+/g, ' ').trim(); if (t) text = t; }
    ({ size, rest: text } = splitSize(text));
  }
  const shop = await viaShopify(origin, { url, text: url ? '' : text, sku, size });
  if (shop && !shop.unresolved) return shop;
  if (!url && !shop) { const g = await viaColourways(origin, { text, size }); if (g) return g; }
  if (shop && !shop.unresolved) return shop;
  if (url) { const ld = await viaJsonLd(url, { text: '', sku }); if (!ld.error) return ld; if (shop) return shop; return ld; }
  if (shop) return shop;
  const woo = await viaWoo(origin, { text, sku });
  if (woo) return woo;
  const bw = hostBlocked(origin);
  return { error: bw ? `not answered: ${bw}` : `no product matching "${sku || text}" found at ${new URL(origin).host}` };
}

const today = () => new Date().toISOString().slice(0, 10);

async function shelfPrice(body) {
  const product = String(body.product ?? body.query ?? '').trim();
  const store = String(body.store ?? body.retailer ?? '').trim();
  if (!product) return [400, { error: 'product is required' }];
  const r = await resolve({ text: product, store });
  const observed = new Date().toISOString();
  if (r.error || r.unresolved || r.price == null) {
    return [422, { error: r.error || `Not answered: ${r.unresolved}`, price: null, currency: null, product: r.title || r.product_title || product, store: store || null, date: today(), observed_at: observed,
      confidence: 0, reason: r.error || `Not answered: ${r.unresolved}`, method: r.method || null, source_url: r.source_url || null, variants: r.variants }];
  }
  return [200, { price: r.price, currency: r.currency, product: r.title, store: new URL(r.source_url).host, date: today(), observed_at: observed,
    sku: r.sku, variant_id: r.variant_id || null, in_stock: r.available,
    confidence: r.how === 'variant id in the URL' || r.how === 'exact SKU' ? 0.97 : r.colourway_level ? 0.75 : r.weak ? 0.6 : r.how?.startsWith('the ') ? 0.9 : 0.8,
    reason: `Read from the store's own product data (${r.method}); ${r.how}.`, method: r.method, source_url: r.source_url,
    ...(r.colourways ? { colourways: r.colourways } : {}) }];
}

async function stock(body) {
  const sku = String(body.sku ?? body.product ?? '').trim();
  const retailer = String(body.retailer ?? body.store ?? '').trim();
  if (!sku) return [400, { error: 'sku is required' }];
  const looksSku = !isUrl(sku) && !/\s/.test(sku) && /\d/.test(sku) && sku.length <= 40;
  const r = await resolve({ text: sku, store: retailer, sku: looksSku ? sku : undefined });
  const observed = new Date().toISOString();
  if (r.error || r.unresolved || r.available == null) {
    const why = r.error || (r.unresolved ? `Not answered: ${r.unresolved}` : 'the store does not publish availability for this item');
    return [422, { error: why, sku, retailer: retailer || null, in_stock: null, quantity: null, product: r.title || r.product_title || null, observed_at: observed,
      confidence: 0, reason: r.error || (r.unresolved ? `Not answered: ${r.unresolved}` : 'the store does not publish availability for this item'), method: r.method || null, source_url: r.source_url || null, variants: r.variants }];
  }
  return [200, { sku: r.sku || sku, retailer: new URL(r.source_url).host, in_stock: r.available, quantity: null, product: r.title,
    price: r.price ?? null, currency: r.currency ?? null, observed_at: observed,
    confidence: r.how === 'variant id in the URL' || r.how === 'exact SKU' ? 0.97 : r.colourway_level ? 0.75 : 0.85,
    reason: `${r.available ? 'In stock' : 'Out of stock'} according to the store's own product data (${r.method}); ${r.how}. Quantity is not published.`, method: r.method, source_url: r.source_url,
    ...(r.colourways ? { colourways: r.colourways } : {}) }];
}

// ---------- HTTP ----------
const routes = { '/v1/shelf-price': shelfPrice, '/v1/stock': stock, '/v1/return-policy': body => returnPolicy(body, { get, storeOrigin, hostBlocked }) };
const server = http.createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  try {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/health') return send(200, { ok: true, service: 'shelf-truth', intents: ['LIVE_SHELF_PRICE_GENERAL', 'SKU_IN_STOCK_GENERAL', 'RETURN_POLICY_VERIFY_GENERAL'] });
    const fn = routes[u.pathname];
    if (!fn) return send(404, { error: 'not found' });
    let body = Object.fromEntries(u.searchParams);
    if (req.method === 'POST') {
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 20000) return send(413, { error: 'body too large' }); }
      if (raw.trim()) { try { body = { ...body, ...JSON.parse(raw) }; } catch { return send(400, { error: 'body must be JSON' }); } }
    }
    const t0 = Date.now();
    const [code, out] = await fn(body);
    console.log(JSON.stringify({ at: new Date().toISOString(), path: u.pathname, body, code, ms: Date.now() - t0, price: out.price, in_stock: out.in_stock, returnable: out.returnable, reason: String(out.reason || out.error || '').slice(0, 120) }));
    send(code, out);
  } catch (e) {
    send(500, { error: String(e.message || e) });
  }
});
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) server.listen(PORT, '127.0.0.1', () => console.log(`shelf-truth on 127.0.0.1:${PORT}`));
export { shelfPrice, stock, pickVariant, tokens, viaWoo, catalogue, splitSize, storeOrigin };
