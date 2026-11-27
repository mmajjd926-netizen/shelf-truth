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
async function get(url, { json = false } = {}) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < TTL) return hit.v;
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: json ? 'application/json' : 'text/html,application/json' }, redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT) });
  if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status} from ${new URL(url).host}`), { http: r.status });
  const text = await r.text();
  const v = json ? JSON.parse(text) : text;
  cache.set(url, { t: Date.now(), v, finalUrl: r.url });
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return v;
}

// ---------- parsing the request ----------
const isUrl = s => /^https?:\/\//i.test(String(s || '').trim());
function storeOrigin(store, product) {
  if (isUrl(product)) return new URL(product.trim()).origin;
  const s = String(store || '').trim();
  if (isUrl(s)) return new URL(s).origin;
  const m = s.toLowerCase().match(/([a-z0-9-]+(\.[a-z0-9-]+)+)/); // "thepihut.com", "shop.pimoroni.com"
  if (m) return 'https://' + m[1].replace(/^www\./, 'www.');
  return null;
}
const ENT = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
const decode = s => String(s || '').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&([a-z]+);/g, (m, n) => ENT[n] ?? m);
const norm = s => decode(s).toLowerCase().replace(/['\u2019]/g, '').replace(/(\d)[\s-]+(gb|tb|mb|ml|l|kg|g|mm|cm|m|in|inch|w|v|mah)\b/g, '$1$2').replace(/[^a-z0-9.]+/g, ' ').trim();
const tokens = s => norm(s).split(' ').filter(t => t && !STOP.has(t));
const STOP = new Set(['the', 'a', 'an', 'and', 'with', 'for', 'of', 'in', 'on', 'by', 'to', 'buy', 'price', 'new']);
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
function pickVariant(p, { variantId, sku, text }) {
  const vs = p.variants || [];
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
  const q = tokens(query); const need = q.filter(t => !SPEC.test(t));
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

async function viaShopify(origin, { url, text, sku }) {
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
      if (!best) best = bestProduct((await catalogue(origin)).items, sku || text);
      if (best) { handle = best.handle; p = await shopifyProduct(origin, handle); }
    }
  }
  if (!p || !Array.isArray(p.variants)) return null;
  const pick = pickVariant(p, { variantId, sku, text });
  const currency = await shopifyCurrency(origin);
  const base = { source_url: `${origin}/products/${p.handle}${pick.variant ? `?variant=${pick.variant.id}` : ''}`, method: 'shopify product json', product_title: p.title };
  if (!pick.variant) return { ...base, unresolved: pick.why, variants: p.variants.map(v => ({ title: v.title, sku: v.sku, price: v.price / 100, available: v.available })) };
  const v = pick.variant;
  return { ...base, how: pick.how, weak: !!pick.weak, title: v.title && v.title !== 'Default Title' ? `${p.title} (${v.title})` : p.title, price: v.price / 100, currency, sku: v.sku || null, variant_id: String(v.id), available: !!v.available };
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
  const shop = await viaShopify(origin, { url, text: url ? '' : text, sku });
  if (shop && !shop.unresolved) return shop;
  if (url) { const ld = await viaJsonLd(url, { text: '', sku }); if (!ld.error) return ld; if (shop) return shop; return ld; }
  if (shop) return shop;
  const woo = await viaWoo(origin, { text, sku });
  if (woo) return woo;
  return { error: `no product matching "${sku || text}" found at ${new URL(origin).host}` };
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
    confidence: r.how === 'variant id in the URL' || r.how === 'exact SKU' ? 0.97 : r.weak ? 0.6 : r.how?.startsWith('the ') ? 0.9 : 0.8,
    reason: `Read from the store's own product data (${r.method}); ${r.how}.`, method: r.method, source_url: r.source_url }];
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
    confidence: r.how === 'variant id in the URL' || r.how === 'exact SKU' ? 0.97 : 0.85,
    reason: `${r.available ? 'In stock' : 'Out of stock'} according to the store's own product data (${r.method}); ${r.how}. Quantity is not published.`, method: r.method, source_url: r.source_url }];
}

// ---------- HTTP ----------
const routes = { '/v1/shelf-price': shelfPrice, '/v1/stock': stock, '/v1/return-policy': body => returnPolicy(body, { get, storeOrigin }) };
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
export { shelfPrice, stock, pickVariant, tokens, viaWoo };
