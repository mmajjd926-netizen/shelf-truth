import test from 'node:test';
import assert from 'node:assert/strict';
import { viaWoo } from '../server.mjs';

// WooCommerce Store API, offline: each RAM size is its own product, as in real Woo shops.
const P = (id, name, sku, cents, stock = true) => ({ id, name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), sku, type: 'simple',
  permalink: `https://shop.example/p/${id}/`, is_in_stock: stock, prices: { price: String(cents), currency_code: 'EUR', currency_minor_unit: 2 } });
const items = [P(1, 'Raspberry Pi 5 16GB RAM', 'RP5-16GB', 43240), P(2, 'Raspberry Pi 5 8GB RAM', 'RP5-8GB', 19642), P(3, 'Raspberry Pi 5 4GB RAM', 'RP5-4GB', 9900, false),
  P(4, 'Raspberry Pi Touch Display 2 (5-inch)', 'RPI-DIS-2-SMALL', 4490)];
globalThis.fetch = async () => new Response(JSON.stringify(items), { status: 200 });
const o = 'https://shop.example';

test('woo: size in the request picks that product', async () => {
  const r = await viaWoo(o, { text: 'Raspberry Pi 5 8GB' });
  assert.equal(r.price, 196.42); assert.equal(r.currency, 'EUR'); assert.equal(r.sku, 'RP5-8GB');
});
test('woo: no size in the request -> refuse and list the sizes, never pick one', async () => {
  const r = await viaWoo(o, { text: 'Raspberry Pi 5' });
  assert.equal(r.price, undefined); assert.match(r.unresolved, /3 products match/); assert.equal(r.variants.length, 3);
});
test('woo: exact SKU', async () => {
  const r = await viaWoo(o, { sku: 'rp5-4gb' });
  assert.equal(r.available, false); assert.equal(r.price, 99);
});
test('woo: inch sizes count as a spec', async () => {
  const r = await viaWoo(o, { text: 'Raspberry Pi Touch Display 2 5 inch' });
  assert.equal(r.sku, 'RPI-DIS-2-SMALL');
});
