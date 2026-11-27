// Offline tests of RETURN_POLICY_VERIFY on real published refund policies (fixtures saved 2026-11-27).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { facts, readQuestion, decide, policyText, returnPolicy } from '../returns.mjs';

const pol = s => facts(policyText(JSON.parse(fs.readFileSync(new URL(`./fixtures/refund-${s}.json`, import.meta.url))).policy.body));
const ask = (s, q) => decide(pol(s), readQuestion(q));

test('past the window: not returnable, window and basis from the policy', () => {
  const d = ask('www.allbirds.com', 'This item was delivered 40 days ago and was opened: still returnable? Any restocking fee?');
  assert.equal(d.returnable, false); assert.equal(d.return_window_days, 15); assert.equal(d.window_counts_from, 'delivery');
  assert.equal(d.return_shipping_paid_by, 'customer'); assert.equal(d.restocking_fee, null);
  assert.ok(d.evidence.some(e => /15 days/.test(e)));
});
test('inside the window', () => {
  const d = ask('shop.pimoroni.com', 'Delivered 10 days ago, unopened, I changed my mind');
  assert.equal(d.returnable, true); assert.equal(d.return_window_days, 30); assert.equal(d.days_remaining, 20);
});
test('faulty items use the faulty window, change of mind uses its own', () => {
  assert.equal(ask('thepihut.com', 'Arrived 20 days ago and it is faulty').return_window_days, 28);
  assert.equal(ask('thepihut.com', 'Arrived 20 days ago and it is faulty').returnable, true);
  assert.equal(ask('thepihut.com', 'Arrived 20 days ago, unused, changed my mind').returnable, false);
});
test('working-day window at the edge is not guessed', () => {
  assert.equal(ask('thepihut.com', 'Delivered 10 days ago, unopened, changed my mind').returnable, null);
});
test('no delivery age in the question: null with the window stated', () => {
  const d = ask('shop.pimoroni.com', 'Can I return my order?');
  assert.equal(d.returnable, null); assert.match(d.reason, /does not say how long ago/);
});
test('opened item where the policy requires unused', () => {
  assert.equal(ask('thepihut.com', 'Delivered 3 days ago, I opened and used it, changed my mind').returnable, false);
});
test('question parsing', () => {
  assert.deepEqual(readQuestion('shipped 2 weeks ago, opened'), { days: 14, since: 'shipping', faulty: false, opened: true });
  assert.equal(readQuestion('delivered on 2026-11-01', new Date('2026-11-27T12:00:00Z')).days, 26);
  assert.equal(readQuestion('it stopped working, got it five days ago').faulty, true);
});
test('restocking fee percent and processing-time sentences', () => {
  const f = facts('Returns are accepted within 30 days of delivery. A 15% restocking fee applies to opened items. Refunds are processed within 5 business days.');
  assert.equal(f.restocking_fee.percent, 15);
  assert.deepEqual(f.windows.map(w => w.days), [30]);
});
test('unknown merchant: 422 with a reason', async () => {
  const [code, out] = await returnPolicy({ store: 'my favourite shop', question: 'delivered 3 days ago' }, { get: async () => { throw new Error('x'); }, storeOrigin: () => null });
  assert.equal(code, 422); assert.equal(out.returnable, null);
});
test('no-returns policy and flat return fee', () => {
  const f = facts('Unfortunately, due to the low cost nature of our products, we are unable to offer any returns or exchanges for any other reasons. Damaged items may be exchanged within 14 days of delivery.');
  assert.equal(decide(f, readQuestion('delivered 3 days ago, changed my mind')).returnable, false);
  const h = facts('We accept returns within 30 days of delivery. We do not accept returns for items listed as “Final Sale”, including our Last Call section.');
  assert.equal(decide(h, readQuestion('delivered 3 days ago')).returnable, true);
  const g = facts('We accept returns within 365 days of purchase. All returns are subject to a $9.95 return fee which will be deducted from your refund amount.');
  const d = decide(g, readQuestion('delivered 20 days ago'));
  assert.equal(d.returnable, true); assert.equal(d.return_fee, '9.95 USD'); assert.match(d.reason, /9.95 USD return fee/);
});
test('canonical answer fields for a retailer-only request', async () => {
  const body = fs.readFileSync(new URL('./fixtures/refund-thepihut.com.json', import.meta.url), 'utf8');
  const [code, out] = await returnPolicy({ retailer: 'thepihut.com' }, { get: async () => JSON.parse(body), storeOrigin: s => 'https://' + s });
  assert.equal(code, 200); assert.equal(out.retailer, 'thepihut.com'); assert.equal(out.verified, true);
  assert.deepEqual(out.sources, ['https://thepihut.com/policies/refund-policy']);
  assert.equal(out.return_window_days, 7);
  assert.match(out.conditions[0], /7 working days from delivery/);
  assert.ok(out.conditions.some(c => /Faulty or damaged items: 28/.test(c)));
  assert.ok(out.conditions.some(c => /^Policy: "/.test(c)));
});
test('no-returns store: windows are labelled as damaged-items windows, never as a return window', async () => {
  const pol = { policy: { body: '<p>We will gladly replace any item damaged during shipping. Damaged items may only be exchanged within 14 days of delivery.</p><p>Unfortunately we are unable to offer any returns or exchanges for any other reasons.</p>' } };
  const [, out] = await returnPolicy({ retailer: 'shop.example' }, { get: async () => pol, storeOrigin: s => 'https://' + s });
  assert.equal(out.conditions[0], 'No change-of-mind returns: only damaged or faulty items');
  assert.equal(out.conditions[1], 'Faulty or damaged items: 14 calendar days');
  assert.ok(!out.conditions.some(c => /^Return window/.test(c)));
  assert.ok(out.conditions.some(c => /exchanged within 14 days/.test(c)));
});
