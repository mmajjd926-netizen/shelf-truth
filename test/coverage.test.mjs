// Offline tests for the 28.11 coverage work: sizes, plurals, store names, policy discovery.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pickVariant, tokens, splitSize, storeOrigin } from '../server.mjs';
import { policyLinks, unescapeJsonHtml, pageText, facts } from '../returns.mjs';

test('size is split off the request', () => {
  assert.deepEqual(splitSize("Men's Wool Runners in size 12"), { size: '12', rest: "Men's Wool Runners" });
  assert.equal(splitSize('Vital Leggings size: Medium').size, 'm');
  assert.equal(splitSize('Raspberry Pi 5 8GB').size, null);
});
test('plural and possessive match the singular title', () => assert.deepEqual(tokens("Men's Wool Runners"), tokens("Mens Wool Runner")));
test('size picks the variant', () => {
  const p = { title: "Men's Wool Runner", variants: [8, 9, 12].map((n, i) => ({ id: i, title: String(n), option1: String(n), price: 7700, available: n === 12 })) };
  assert.equal(pickVariant(p, { text: '', size: '12' }).variant.id, 2);
  assert.equal(pickVariant(p, { text: '', size: '14' }).variant, null);
});
test('store names without a domain', () => {
  assert.equal(storeOrigin('Target'), 'https://www.target.com');
  assert.equal(storeOrigin('Best Buy'), 'https://www.bestbuy.com');
  assert.equal(storeOrigin('nowhere shop'), null);
});
test('return links on the home page, own site only', () => {
  const html = '<a href="/help/faqs/return-policy">Returns</a><a href="https://other.com/returns">x</a><a href="/us/shop/goto/help/sales_refunds">Refunds</a>';
  assert.deepEqual(policyLinks(html, 'https://ruggable.com'), ['https://ruggable.com/help/faqs/return-policy', 'https://ruggable.com/us/shop/goto/help/sales_refunds']);
});
test('policy inside escaped JSON (Nike-style page)', () => {
  const html = '<html><script>{"body":"\\u003cp\\u003eWe give you 60 days to try out your purchase. You can return or exchange within 60 days of an online order delivery.\\u003c/p\\u003e"}</script></html>';
  const t = pageText(html); assert.ok(t); assert.equal(facts(t).windows[0].days, 60);
});
test('item-specific "do not accept returns" is not a no-returns store', () => {
  const f = facts('We can only accept returns of unopened kits and products, within 30 days of receipt. We do not accept returns from AdaBox subscriptions.');
  assert.equal(f.no_returns.length, 0); assert.equal(f.windows[0].days, 30);
});
test('restocking fee for some items is labelled as such', () => {
  const f = facts('Most items can be returned within 90 days of delivery. A restocking charge of up to $35 for phones may apply except where prohibited.');
  assert.equal(f.restocking_fee.some_items, true);
});
