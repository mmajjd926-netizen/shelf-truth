// Offline tests of variant resolution (no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import { pickVariant, tokens } from '../server.mjs';

const pi5 = { title: 'Raspberry Pi 5', variants: [
  { id: 55037260890497, title: '1GB', price: 4320, available: false, sku: 'SC2162' },
  { id: 43878483198147, title: '2GB', price: 7440, available: true, sku: 'SC1642' },
  { id: 42531604922563, title: '4GB', price: 10560, available: true, sku: 'SC1431' },
  { id: 42531604955331, title: '8GB', price: 16800, available: true, sku: 'SC1432' },
  { id: 53972414431617, title: '16GB', price: 36960, available: true, sku: 'SC1113' } ] };
const pico2 = { title: 'Raspberry Pi Pico 2', variants: [
  { id: 1, title: 'Without Headers', price: 480, available: true, sku: 'SC1631' },
  { id: 2, title: 'With Headers', price: 600, available: true, sku: 'SC1632' } ] };

test('variant id in the URL wins', () => assert.equal(pickVariant(pi5, { variantId: '42531604955331', text: '' }).variant.title, '8GB'));
test('exact SKU', () => assert.equal(pickVariant(pi5, { sku: 'sc2162', text: '' }).variant.title, '1GB'));
test('spec in the name picks the variant', () => assert.equal(pickVariant(pi5, { text: 'Raspberry Pi 5 8GB' }).variant.title, '8GB'));
test('"8 GB" with a space is the same spec', () => assert.equal(pickVariant(pi5, { text: 'Raspberry Pi 5 (8 GB)' }).variant.title, '8GB'));
test('16GB is not confused with 1GB or 8GB', () => assert.equal(pickVariant(pi5, { text: 'Pi 5 16GB' }).variant.title, '16GB'));
test('no spec and memory variants: refuse instead of guessing', () => {
  const r = pickVariant(pi5, { text: 'Raspberry Pi 5' });
  assert.equal(r.variant, null); assert.match(r.why, /5 variants/);
});
test('non-spec options: default variant, flagged weak', () => {
  const r = pickVariant(pico2, { text: 'Raspberry Pi Pico 2' });
  assert.equal(r.variant.title, 'Without Headers'); assert.equal(r.weak, true);
});
test('single variant must still match the asked spec', () => {
  const one = { title: 'NVMe Base for Raspberry Pi 5', variants: [{ id: 9, title: 'Default Title', price: 1008, available: true }] };
  assert.equal(pickVariant(one, { text: 'Raspberry Pi 5 4GB' }).variant, null);
});
test('tokens normalise units', () => assert.deepEqual(tokens('Milk 1 L, 500 ml'), ['milk', '1l', '500ml']));
