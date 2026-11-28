// RETURN_POLICY_VERIFY_GENERAL: "can this order still be returned under this merchant's policy, and at what cost?"
//
// The answer is read from the merchant's own published refund policy (Shopify serves it as JSON at
// /policies/refund-policy.json; other stores are tried at the usual return-policy pages). Every fact in the answer
// is backed by a quoted sentence of that policy. When the policy or the question leaves the outcome open
// (no window stated, days since delivery not given), returnable is null and the reason says what is missing.

const WORDNUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fourteen: 14,
  fifteen: 15, twenty: 20, thirty: 30, forty: 40, 'forty-five': 45, sixty: 60, ninety: 90, hundred: 100 };
const NUM = '(\\d{1,3}|' + Object.keys(WORDNUM).sort((a, b) => b.length - a.length).join('|') + ')';
const num = s => /^\d+$/.test(s) ? Number(s) : WORDNUM[String(s).toLowerCase()] ?? null;

export function policyText(html) {
  return String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|h\d|tr|br)\s*>|<br\s*\/?>/gi, '. ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&rsquo;|&lsquo;/g, "'").replace(/&[a-z]+;/g, ' ')
    .replace(/\s+/g, ' ').replace(/(\.\s*){2,}/g, '. ').trim();
}

export function sentences(text) {
  return text.split(/(?<=[.!?])\s+(?=[A-Z0-9“"(])/).map(s => s.trim()).filter(s => s.length > 3);
}

const RETURNISH = /\b(return|refund|exchange|send (it|them|items?) back|cancel)/i;
const FAULTY = /\b(faulty|defect|damaged|broken|incorrect|wrong item|not as described|warranty)/i;
const NONRECEIPT = /\b(non[- ]receipt|not (yet )?received (your|the|any) (items?|order|parcel)|have not received|lost in transit)/i;
const REPORT = /\b(inform|notify|tell|contact|report|let us know)\b/i;
const PROCESSING = /\b(process(ed|ing)?|issued?|credited|appear|bank|card statement|business days? (for|to) (the|your) refund)\b/i;

// Every "N days" in a sentence about returning goods, with what the clock starts from.
export function windows(sents) {
  const out = [];
  const re = new RegExp(`\\b${NUM}(?:[\\s-]+|\\s*\\()?(\\d{1,3}\\)\\s*)?(calendar |working |business )?(day|week|month)s?\\b`, 'gi');
  for (const s of sents) {
    if (NONRECEIPT.test(s)) continue;
    if (!RETURNISH.test(s) && !(FAULTY.test(s) && REPORT.test(s))) continue;
    for (const m of s.matchAll(re)) {
      let n = num(m[1]); if (n == null) continue;
      const unit = m[4].toLowerCase(), kind = (m[3] || '').trim().toLowerCase();
      let days = unit === 'week' ? n * 7 : unit === 'month' ? n * 30 : n;
      const working = kind === 'working' || kind === 'business';
      const after = s.slice(m.index, m.index + 140).toLowerCase();
      // "refunds are processed within 5 business days" is not a return window.
      if (PROCESSING.test(s) && !/\b(within|have|up to)\b[^.]{0,40}\b(to|of)\s+(return|send|receiv|deliver)/i.test(s) && !/return (window|period|policy)/i.test(s)) continue;
      const before = s.slice(Math.max(0, m.index - 80), m.index).toLowerCase();
      const basisOf = t => /deliver|receipt|receiv|arriv/.test(t) ? 'delivery' : /purchase|order date|date of (your )?order|ordered|dispatch|shipped/.test(t) ? 'purchase' : null;
      const basis = basisOf(after) || basisOf(before);
      out.push({ days, working, calendar_days: working ? Math.ceil(n * 7 / 5) : days, basis, faulty: FAULTY.test(s), sentence: s });
    }
    const m2 = s.match(new RegExp(`\\b${NUM}[- ]day (?:return|money[- ]back|refund|exchange)`, 'i'));
    if (m2 && !out.some(w => w.sentence === s)) {
      const n = num(m2[1]); if (n) out.push({ days: n, working: false, calendar_days: n, basis: null, faulty: FAULTY.test(s), sentence: s });
    }
  }
  return out;
}

export function facts(text) {
  const sents = sentences(text);
  const w = windows(sents);
  const pick = re => sents.filter(s => re.test(s));
  const conditions = pick(/\b(unused|unworn|unwashed|unopened|sealed|as new|resal(e|a)ble|original (packaging|condition|box|tags?)|tags? attached|not (been )?(used|worn|opened))\b/i);
  const exclusions = pick(/\b(final sale|non[- ]returnable|cannot be (returned|refunded)|can ?not be (returned|refunded)|not eligible for (a )?(return|refund)|excluded from (returns|refunds))\b/i);
  const noReturns = pick(/\b(unable to (offer|accept) (any )?returns|(we )?(do not|don'?t|cannot|can ?not) (accept|offer) (any )?returns|no returns( or exchanges)?( are)? (accepted|allowed|offered)|all (sales|purchases) (are )?final)\b/i)
    // "We do not accept returns for items listed as Final Sale" excludes some items, it is not a no-returns policy.
    // "We do not accept returns from AdaBox subscriptions" / "on phones" is about some items only.
    .filter(s => !/\breturns? (from|on|of|for) (?!(any|all|our) (items?|products?|purchases?|orders?)\b)(?!items?\b|products?\b|orders?\b|purchases?\b)[a-z]/i.test(s))
    .filter(s => !/\b(listed|marked|labell?ed|designated|identified)\b|\b(for|on) (any )?(items?|products?|orders?) (that|which|listed|marked|purchased|bought|on sale|in)\b|\bsale (items?|section)\b|\bclearance\b|\bpersonali[sz]ed\b|\bgift cards?\b/i.test(s));
  let return_fee = null;
  for (const s of pick(/\breturn (shipping |processing |label )?fee\b|deducted from (your|the) refund/i)) {
    const a = s.match(/([$£€])\s?(\d+(?:\.\d{2})?)/); if (a && !/restocking/i.test(s)) { return_fee = { amount: Number(a[2]), currency: { $: 'USD', '£': 'GBP', '€': 'EUR' }[a[1]], sentence: s }; break; }
  }
  const feeS = pick(/restocking/i);
  let restocking_fee = null;
  for (const s of feeS) {
    // "A restocking charge of up to $35 for phones may apply" covers some items, not the whole store.
    const some = /\b(may apply|up to)\b|\b(for|on) (certain|some|select|specific|opened)\b|\bfor [a-z]+s\b(?! (that|which))/i.test(s) && !/\b(all|every|any) (items?|products?|returns?|orders?)\b/i.test(s);
    if (some && !/\bno restocking/i.test(s)) {
      const p = s.match(/(\d{1,2}(?:\.\d+)?)\s?%/), a = s.match(/([$£€])\s?(\d+(?:\.\d{2})?)/);
      if (p || a) { restocking_fee = { ...(p ? { percent: Number(p[1]) } : { amount: Number(a[2]), currency: { $: 'USD', '£': 'GBP', '€': 'EUR' }[a[1]] }), some_items: true, sentence: s }; break; }
    }
    if (/\bno restocking|without (a |any )?restocking|restocking fees? (do not|don't|will not|won't) apply/i.test(s)) { restocking_fee = { percent: 0, sentence: s }; break; }
    const p = s.match(/(\d{1,2}(?:\.\d+)?)\s?%/); if (p) { restocking_fee = { percent: Number(p[1]), sentence: s }; break; }
    const a = s.match(/([$£€])\s?(\d+(?:\.\d{2})?)/); if (a) { restocking_fee = { amount: Number(a[2]), currency: { $: 'USD', '£': 'GBP', '€': 'EUR' }[a[1]], sentence: s }; break; }
  }
  const custShip = pick(/(at (your|the customer'?s?|buyer'?s?) own (expense|cost)|(customer|buyer|you)s?( is| are| will be)? responsible for (the )?(cost of )?(the )?return (shipping|postage|label|delivery|costs?)|return (shipping|postage)( costs?| charges?| fees?)? (is|are|will be) (not refunded|non[- ]refundable|deducted|the (customer|buyer)'?s responsibility|your responsibility|paid by (you|the customer))|cost of returning|return label fee|deduct(ed)? from (your|the) refund)/i);
  const freeShip = pick(/\b(free returns?|returns? (are|is) free|free (of charge )?return (shipping|label)|prepaid return label|we('ll| will) (pay|cover) (for )?(the )?return (shipping|postage))\b/i);
  return { sentences: sents.length, windows: w, conditions, exclusions, no_returns: noReturns, return_fee, restocking_fee, return_shipping: { customer_pays: custShip, free: freeShip } };
}

// What the customer told us: days since delivery (or since shipping), opened or not, faulty or change of mind.
export function readQuestion(q, now = new Date()) {
  const s = String(q || '').toLowerCase();
  let days = null, since = null;
  const m = s.match(new RegExp(`\\b${NUM}\\s*(day|week|month)s?\\s+ago`)) || s.match(new RegExp(`\\b(?:for|after|it'?s been|been)\\s+${NUM}\\s*(day|week|month)s?`));
  if (m) { const n = num(m[1]); if (n != null) days = m[2] === 'week' ? n * 7 : m[2] === 'month' ? n * 30 : n; }
  const d = s.match(/\b(20\d\d-\d\d-\d\d)\b/);
  if (days == null && d) { const t = Date.parse(d[1] + 'T00:00:00Z'); if (isFinite(t)) days = Math.floor((now - t) / 86400e3); }
  if (days != null) {
    const around = s.slice(Math.max(0, (m?.index ?? s.indexOf(d?.[1])) - 60), (m?.index ?? s.indexOf(d?.[1])) + 60);
    since = /deliver|arriv|receiv|got it/.test(around) ? 'delivery' : /ship|dispatch/.test(around) ? 'shipping' : /order|bought|purchas/.test(around) ? 'purchase' : 'delivery';
  }
  const faulty = /\b(faulty|defective|broken|damaged|doesn'?t work|does not work|not working|dead on arrival|wrong item|stopped working)\b/.test(s);
  const opened = /\b(unopened|sealed|never opened|not opened|unused|unworn|tags (still )?on)\b/.test(s) ? false
    : /\b(opened|used|worn|washed|unsealed|installed|tried (it )?on)\b/.test(s) ? true : null;
  return { days, since, faulty, opened };
}

// Decide. Returns the verdict and the sentences it rests on.
export function decide(f, q) {
  const rel = f.windows.filter(w => q.faulty ? w.faulty : !w.faulty);
  const pool = rel.length ? rel : (q.faulty ? f.windows : []);
  // Prefer windows counted from delivery, then the longest stated window for this kind of return.
  const win = pool.slice().sort((a, b) => (b.basis === 'delivery') - (a.basis === 'delivery') || b.calendar_days - a.calendar_days)[0] || null;
  const needsUnused = f.conditions.some(s => /\b(unused|unworn|unwashed|unopened|sealed|as new|not (been )?(used|worn|opened)|resal(e|a)ble)\b/i.test(s));
  const evidence = new Set();
  const out = { returnable: null, return_window_days: win?.days ?? null, window_unit: win ? (win.working ? 'working days' : 'calendar days') : null, window_counts_from: win?.basis ?? null,
    days_remaining: null, restocking_fee: f.restocking_fee ? (f.restocking_fee.some_items ? 'up to ' : '') + (f.restocking_fee.percent != null ? `${f.restocking_fee.percent}%` : `${f.restocking_fee.amount} ${f.restocking_fee.currency}`) + (f.restocking_fee.some_items ? ' on some items only (see evidence)' : '') : null,
    return_shipping_paid_by: f.return_shipping.customer_pays.length && !f.return_shipping.free.length ? 'customer' : f.return_shipping.free.length && !f.return_shipping.customer_pays.length ? 'merchant' : f.return_shipping.free.length ? 'depends (see evidence)' : null };
  if (q.faulty) {
    const fs = [...f.return_shipping.customer_pays, ...f.return_shipping.free].filter(x => FAULTY.test(x));
    out.return_shipping_paid_by = fs.length ? (f.return_shipping.free.some(x => fs.includes(x)) ? 'merchant' : 'customer') : null;
  }
  const why = [];
  if (win) evidence.add(win.sentence);
  if (f.restocking_fee) evidence.add(f.restocking_fee.sentence);
  for (const s of [...f.return_shipping.customer_pays, ...f.return_shipping.free].slice(0, 2)) evidence.add(s);
  if (f.return_fee) { out.return_fee = `${f.return_fee.amount} ${f.return_fee.currency}`; evidence.add(f.return_fee.sentence); }
  if (!q.faulty && f.no_returns.length) {
    out.returnable = false; evidence.add(f.no_returns[0]);
    why.push('the merchant does not accept returns except for damaged or faulty items');
  } else if (!win) why.push(q.faulty ? 'the policy states no time limit for faulty items' : 'the policy states no return window');
  else if (q.days == null) why.push(`the question does not say how long ago the order was delivered (window: ${win.days} ${out.window_unit}${win.basis ? ` from ${win.basis}` : ''})`);
  else {
    const limit = win.calendar_days;
    out.days_remaining = limit - q.days;
    if (q.days > limit) {
      if (q.since === 'shipping' && win.basis === 'delivery' && q.days - limit <= 7) why.push(`${q.days} days since shipping; delivery came later, so it may still fall inside the ${win.days}-day window`);
      else { out.returnable = false; why.push(`${q.days} days is past the ${win.days} ${out.window_unit} window${win.basis ? ` counted from ${win.basis}` : ''}`); }
    } else if (win.working && out.days_remaining <= 3) {
      why.push(`${q.days} calendar days is right at the edge of ${win.days} working days; it depends on weekends and holidays in between`);
    } else if (!q.faulty && q.opened === true && needsUnused) {
      out.returnable = false; why.push('inside the window, but the policy requires the item unused/unopened and it was opened');
      for (const s of f.conditions.slice(0, 2)) evidence.add(s);
    } else if (!q.faulty && q.opened == null && needsUnused) {
      out.returnable = true; why.push(`inside the ${win.days}-day window (${out.days_remaining} days left), provided the item is unused as the policy requires`);
      for (const s of f.conditions.slice(0, 1)) evidence.add(s);
    } else { out.returnable = true; why.push(`inside the ${win.days}-day window (${out.days_remaining} days left)`); }
  }
  if (f.exclusions.length) { evidence.add(f.exclusions[0]); why.push('some items are excluded (see evidence)'); }
  if (!f.restocking_fee) why.push(f.return_fee ? `no restocking fee, but a ${out.return_fee} return fee is deducted from the refund` : 'the policy does not mention a restocking fee');
  if (win?.working && q.days != null) why.push(`working days converted to about ${win.calendar_days} calendar days`);
  out.reason = why.join('; ') + '.';
  out.evidence = [...evidence].slice(0, 5);
  out.conditions = f.conditions.slice(0, 3);
  out.confidence = out.returnable == null ? 0.3 : f.no_returns.length && !q.faulty ? 0.8 : win?.basis && q.since !== 'shipping' ? 0.8 : 0.7;
  return out;
}

const PATHS = ['/policies/refund-policy', '/pages/returns', '/pages/return-policy', '/pages/returns-policy', '/returns', '/return-policy', '/refund-policy', '/returns-policy'];
// Large retailers whose policy page is not at a usual path and not linked from the home page.
// These are only where to read: the answer is still read live from the page every time.
export const KNOWN = {
  'target.com': ['https://www.target.com/help/articles/returns-exchanges/returns'],
  'nike.com': ['https://www.nike.com/help/a/returns-policy'],
  'apple.com': ['https://www.apple.com/legal/sales-support/sales-policies/retail_us.html'],
  'adafruit.com': ['https://www.adafruit.com/shipping'],
  'bestbuy.com': ['https://www.bestbuy.com/site/help-topics/return-exchange-policy/pcmcat260800050014.c'],
  'walmart.com': ['https://www.walmart.com/help/article/walmart-standard-return-policy/adc0dfb692954e67a4de206fb8d9e03a'],
  'ikea.com': ['https://www.ikea.com/us/en/customer-service/returns-claims/return-policy/'],
};
const bare = host => host.replace(/^www\./, '');

// Pages rendered from JSON (Nike, Chubbies) carry the policy as escaped HTML inside a script.
export function unescapeJsonHtml(html) {
  return String(html || '').replace(/\\u003c/gi, '<').replace(/\\u003e/gi, '>').replace(/\\u0026/gi, '&').replace(/\\u2019/gi, "'")
    .replace(/\\n/g, ' ').replace(/\\"/g, '"');
}

const hasWindow = text => /\breturn/i.test(text) && /\b\d{1,3}\s*(calendar |working |business )?days?\b/i.test(text);
export function pageText(html) {
  const main = (html.match(/<main[\s\S]*?<\/main>/i) || html.match(/<article[\s\S]*?<\/article>/i) || [null])[0];
  if (main) { const t = policyText(main); if (hasWindow(t)) return t; }
  const t = policyText(html);
  if (hasWindow(t)) return t;
  // Keep the policy HTML that sits as escaped strings inside scripts, drop the rest of the JSON.
  const inner = [...String(html).matchAll(/"(?:body|value|html|content)"\s*:\s*"((?:[^"\\]|\\.)*\\u003cp(?:[^"\\]|\\.)*)"/gi)].map(m => unescapeJsonHtml(m[1]));
  const u = policyText([...new Set(inner)].join(' '));
  return hasWindow(u) ? u : null;
}

// Links on the home page that say return/refund, on the store's own site.
export function policyLinks(html, origin) {
  const host = bare(new URL(origin).host), out = [];
  for (const m of String(html || '').matchAll(/href="([^"#]+)"/gi)) {
    if (!/return|refund/i.test(m[1])) continue;
    let u; try { u = new URL(m[1].replace(/&amp;/g, '&'), origin); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || !(bare(u.host) === host || bare(u.host).endsWith('.' + host))) continue;
    if (/\/(account|login|orders?|cart|checkout)\b/i.test(u.pathname) && !/help|policy|polic/i.test(u.pathname)) continue;
    if (!out.includes(u.href)) out.push(u.href);
  }
  return out.slice(0, 4);
}

export async function fetchPolicy(origin, get) {
  try {
    const j = await get(`${origin}/policies/refund-policy.json`, { json: true });
    if (j?.policy?.body) return { text: policyText(j.policy.body), url: `${origin}/policies/refund-policy`, updated_at: j.policy.updated_at || null, method: 'shopify refund policy' };
  } catch { /* not Shopify */ }
  const host = bare(new URL(origin).host);
  const tried = new Set();
  const tryUrl = async (url, method) => {
    if (tried.has(url)) return null; tried.add(url);
    let html; try { html = await get(url); } catch { return null; }
    const text = pageText(html);
    return text ? { text, url, updated_at: null, method } : null;
  };
  for (const u of KNOWN[host] || []) { const r = await tryUrl(u, 'store return-policy page'); if (r) return r; }
  for (const p of PATHS) { const r = await tryUrl(origin + p, 'store return-policy page'); if (r) return r; }
  let home = null; try { home = await get(origin + '/'); } catch { /* unreachable */ }
  for (const u of policyLinks(home, origin)) { const r = await tryUrl(u, 'return-policy page linked from the store home page'); if (r) return r; }
  return null;
}

export async function returnPolicy(body, { get, storeOrigin, hostBlocked }) {
  const store = String(body.store ?? body.merchant ?? body.retailer ?? '').trim();
  const question = String(body.question ?? body.order ?? body.context ?? body.query ?? '').trim();
  const origin = storeOrigin(store, isUrlLike(question) ? question : null);
  const observed_at = new Date().toISOString();
  const base = { store: store || null, question: question || null, observed_at };
  if (!origin) return [422, { ...base, retailer: store || null, verified: false, sources: [], returnable: null, confidence: 0, error: `cannot locate the merchant "${store}": give its domain (e.g. allbirds.com)`, reason: `cannot locate the merchant "${store}": give its domain (e.g. allbirds.com)` }];
  const pol = await fetchPolicy(origin, get);
  if (!pol) {
    const why = hostBlocked?.(origin) ? `return policy not read: ${hostBlocked(origin)}` : `no published return policy found at ${new URL(origin).host}`;
    return [422, { ...base, retailer: new URL(origin).host, verified: false, sources: [], returnable: null, confidence: 0, error: why, reason: why }];
  }
  const q = readQuestion(question);
  const f = facts(pol.text);
  const d = decide(f, q);
  const host = new URL(origin).host;
  // Telegraph's canonical answer for this Intent is { retailer, return_window_days, conditions, verified, sources }:
  // conditions carries the summary lines first, then the policy sentences they come from.
  const fw = f.windows.filter(w => w.faulty).sort((a, b) => b.calendar_days - a.calendar_days)[0];
  const summary = [
    f.no_returns.length ? 'No change-of-mind returns: only damaged or faulty items' : null,
    d.return_window_days != null ? `${f.no_returns.length && !q.faulty ? 'Window for damaged or faulty items only' : 'Return window'}: ${d.return_window_days} ${d.window_unit}${d.window_counts_from ? ` from ${d.window_counts_from}` : ''}` : null,
    ...f.windows.filter(w => !w.faulty && d.return_window_days != null && w.days < d.return_window_days && /\b(items?|products?|phones?|electronics|purchases?|sold by)\b/i.test(w.sentence) && !PROC_ONLY.test(w.sentence) && !/\b(extra|additional|more|longer|up to \d+ days if)\b/i.test(w.sentence))
      .filter((w, i, a) => a.findIndex(x => x.days === w.days) === i).slice(0, 2)
      .map(w => `Shorter window for some items: ${w.days} ${w.working ? 'working' : 'calendar'} days ("${w.sentence.slice(0, 160)}")`),
    fw && !q.faulty && fw.days !== d.return_window_days ? `Faulty or damaged items: ${fw.days} ${fw.working ? 'working' : 'calendar'} days` : null,
    d.return_fee ? `Return fee: ${d.return_fee}, deducted from the refund` : null,
    `Restocking fee: ${d.restocking_fee || 'none stated in the policy'}`,
    d.return_shipping_paid_by ? `Return shipping paid by: ${d.return_shipping_paid_by}` : null,
    d.returnable != null && question ? `For this order: ${d.returnable ? 'returnable' : 'not returnable'} (${d.reason.split(';')[0]})` : null,
  ].filter(Boolean);
  const verified = d.return_window_days != null || f.no_returns.length > 0;
  return [200, { ...base, retailer: host, store: host, ...d,
    conditions: [...summary, ...[...d.evidence, ...(fw ? [fw.sentence] : []), ...d.conditions].filter((x, i, a) => a.indexOf(x) === i).map(x => `Policy: "${x}"`)].slice(0, 12),
    verified, sources: [pol.url], item: { days_since: q.days, counted_from: q.since, opened: q.opened, faulty: q.faulty },
    policy_url: pol.url, policy_updated_at: pol.updated_at, method: pol.method }];
}
const PROC_ONLY = /\b(refunds? (to|usually|typically)|take up to|show on)\b/i;
const isUrlLike = s => /^https?:\/\//i.test(String(s || '').trim());
