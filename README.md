# Shelf Truth

A Telegraph Provider for **`LIVE_SHELF_PRICE_GENERAL`**, **`SKU_IN_STOCK_GENERAL`** and **`RETURN_POLICY_VERIFY_GENERAL`** that
reads the store's own data: product data with the **exact variant** resolved before it answers, and the store's own
published return policy, quoted sentence by sentence.

Built because the existing answers were wrong in the way that hurts a purchase agent most: for the 8GB Raspberry Pi 5
(GBP 168.00, variant URL given) a routed Provider answered GBP 43.20, the price of the 1GB variant
([telegraphprotocol/bounties#239](https://github.com/telegraphprotocol/bounties/issues/239)). Shelf Truth answers GBP 168.00 for that
request, and for "Raspberry Pi 5" with no size it refuses and lists the five variants instead of picking one.

## What it reads

1. **Shopify stores** (a large share of small and mid-size online shops): `/products/<handle>.js` gives every variant with its
   price, availability and SKU; `/cart.js` gives the store currency. Names are matched against the store's catalogue
   (`/products.json`, cached for 6 hours) and SKUs are looked up exactly.
2. **WooCommerce stores**: the public Store API (`/wp-json/wc/store/v1/products`, no key) gives price, currency, stock and SKU.
   Woo shops often list each size as its own product (`Raspberry Pi 5 8GB RAM`, `… 16GB RAM`), so a request without a
   size is refused with the matching products listed, the same rule as for Shopify variants.
3. **Any product page with schema.org `Product` offers** (JSON-LD): price, currency, availability, SKU.

Rules that decide an answer:

| Request | Answer |
|---|---|
| URL with `?variant=<id>` | that variant |
| exact SKU (e.g. `SC1432`) | the variant with that SKU |
| name with a spec (`Raspberry Pi 5 8GB`, `8 GB`, `500 ml`) | the variant carrying that spec; every other word of the name must be in the product title |
| name, variants differ only in options such as colour or headers | the default variant, confidence 0.6, the alternatives named in `reason` |
| name, variants differ in a spec the request does not give | **HTTP 422**, no price, the variant list in the body |
| name with a size (`Men's Wool Runners in size 12`, `size: M`) | the variant with that size option; the store's own name and plurals are ignored when matching |
| model sold as one product per colour (Allbirds, many apparel shops), no colour given | size checked in every colourway: in stock if any colourway has it (listed in `colourways`), price only if all colourways charge the same, confidence 0.75 |
| a store name without a domain (`Tesco`) | HTTP 422: give the domain or a product URL (a few big names such as `Target`, `Best Buy`, `Apple`, `Nike` are mapped to their domains) |
| a store that times out or refuses automated reads | HTTP 422 within seconds, saying so; the host is not retried for 10 minutes (2 minutes after a 429) |

A refusal is HTTP 422 so the caller is not charged for an empty answer and the network can fall back to another Provider.

## Return policy (`RETURN_POLICY_VERIFY_GENERAL`)

"Delivered 40 days ago and opened: can I still return it, and what does it cost?" The answer comes from the merchant's
published policy (Shopify serves it as JSON at `/policies/refund-policy.json`; other stores are tried at the usual
returns pages, the return/refund links on the store's home page, and the known policy pages of a few big retailers:
Target, Nike, Apple, Adafruit, Best Buy, Walmart, IKEA), never from a general idea of what shops usually allow.
Pages that ship the policy as escaped HTML inside a script (Nike) are read too.

```
POST /v1/return-policy {"retailer": "allbirds.com"}
POST /v1/return-policy {"retailer": "allbirds.com", "question": "delivered 40 days ago, opened, changed my mind"}
```

Through Telegraph the Intent takes only `retailer` and the answer is `retailer`, `return_window_days`, `conditions`,
`verified`, `sources`: `conditions` starts with summary lines (`Return window: 15 calendar days from delivery`,
`Return shipping paid by: customer`, `Restocking fee: none stated in the policy`) followed by the quoted policy sentences.
Called directly with a `question`, it also answers `returnable` for that order.

It finds the return window and what it counts from (delivery or purchase), a separate window for faulty items, working
days vs calendar days, unused/unopened conditions, restocking and flat return fees, who pays return postage, and
"no returns except damaged" rules. Each answer lists the policy sentences it rests on (`evidence`), with `policy_url`
and the policy's `policy_updated_at`.

`returnable` is `null`, not a guess, when the question does not say how long ago the order arrived, when the policy
states no window, or when a working-day window ends within a few days of the date given (weekends decide it).

Checked live on 27 Nov 2026 with "delivered 20 days ago, unopened, changed my mind":

| Store | Answer | Rests on |
|---|---|---|
| allbirds.com | returnable **false** at 40 days (15-day window from delivery), customer pays return shipping | "…within 15 days from the date your order was delivered." |
| brooklinen.com | **true**, 345 days left, **USD 9.95 return fee** deducted, Final Sale excluded | "…within 365 days of purchase." / "All returns are subject to a $9.95 return fee…" |
| colourpop.com | **false**: no returns except items damaged in shipping | "…we are unable to offer any returns or exchanges for any other reasons." |
| thepihut.com | **false**: change-of-mind notice is 7 working days from receipt (faulty items: 28 days) | "…within 7 working days of receipt." |
| shop.pimoroni.com | **true**, 10 days left (30 days from receipt, resalable condition) | "…received your order within the last 30 days…" |

Added on 28 Nov 2026 after reading which asks other apps on the network actually sent (Target, Nike, Apple, Adafruit,
Ruggable were 422 before):

| Store | Answer | Rests on |
|---|---|---|
| target.com | 90 days; shorter windows listed for electronics (30) and Apple/Beats (14); restocking up to USD 35 on phones only | Target's returns help page |
| nike.com | 60 days from delivery; at 70 days **false** | "You can return or exchange within 60 days of an online order delivery…" |
| apple.com | 14 days from receipt (US) | "…within 14 days of the date you receive the product from Apple." |
| adafruit.com | 30 days from receipt, unopened only; opened **false** | "We can only accept returns of unopened kits and products, within 30 days of receipt…" |
| ruggable.com | 60 days from delivery (purchases 2 Nov to 25 Dec 2026) | "…can be returned within 60 days of delivery for a refund." |

"We do not accept returns from AdaBox subscriptions" is an exclusion for some items, not a no-returns store, and
"a restocking charge of up to $35 for phones" is reported as a fee on some items only.

Offline tests run on these real policies (`test/fixtures/`).

## API

```
POST /v1/shelf-price   {"product": "<URL | name with variant | SKU>", "store": "thepihut.com"}
POST /v1/stock         {"sku": "<SKU | URL | name with variant>", "retailer": "thepihut.com"}
POST /v1/return-policy {"retailer": "allbirds.com", "question": "<optional: delivered N days ago / on YYYY-MM-DD, opened or unused, faulty or change of mind>"}
GET  /health
```

Example (live data, 26 Nov 2026):

```json
POST /v1/shelf-price {"product":"Raspberry Pi 5 8GB","store":"thepihut.com"}
{"price":168,"currency":"GBP","product":"Raspberry Pi 5 (8GB)","store":"thepihut.com","date":"2026-11-26",
 "sku":"SC1432","variant_id":"42531604955331","in_stock":true,"confidence":0.8,
 "reason":"Read from the store's own product data (shopify product json); variant \"8GB\" matches the request.",
 "source_url":"https://thepihut.com/products/raspberry-pi-5?variant=42531604955331"}
```

Every answer carries `source_url`, so anyone can check it against the store.

## Checked by hand (26 Nov 2026)

| Request | Shelf Truth | Store |
|---|---|---|
| thepihut.com, Pi 5 8GB variant URL | GBP 168.00, in stock | GBP 168.00 |
| thepihut.com, "Raspberry Pi 5 8GB" | GBP 168.00 (SC1432) | GBP 168.00 |
| thepihut.com, "Raspberry Pi 5" | 422: 5 variants (1GB … 16GB) | from GBP 43.20 |
| thepihut.com, SKU SC1432 | in stock, GBP 168.00 | in stock |
| thepihut.com, "Raspberry Pi 5 1GB" | out of stock, GBP 43.20 | sold out |
| shop.pimoroni.com, "Raspberry Pi 5 4GB" | GBP 88.00, out of stock | GBP 88.00 |
| thepihut.com, "Raspberry Pi Pico 2" | GBP 4.80 (Without Headers, confidence 0.6) | GBP 4.80 / 6.00 with headers |
| adafruit.com product 5543 (JSON-LD) | USD 19.95, in stock | USD 19.95 |
| melopero.com (WooCommerce, 27 Nov), "Raspberry Pi 5 8GB" | EUR 196.42, in stock (RP5-8GB) | EUR 196,42 |
| melopero.com, "Raspberry Pi 5" | 422: the sizes listed | — |
| "Milk 1L" at "Tesco" | 422: no domain | — |

Before this, a name-only match picked "NVMe Base for Raspberry Pi 5" for "Raspberry Pi 5 4GB" and "Breadboard Kit for Raspberry Pi Pico"
for "Raspberry Pi Pico 2"; both are now refused by the rules above and covered by tests.

## Paid asks through Telegraph (27 Nov 2026)

Real paid requests routed by the Telegraph engine to this Provider (miner id `7310457`, $0.01 each):

| UTC | Intent | Input | Answer | signal_hash |
|---|---|---|---|---|
| 11:01:41 | LIVE_SHELF_PRICE_GENERAL | thepihut.com, Pi 5 8GB variant URL | GBP 168.00 | `0x2597c448…6b84c3` |
| 11:01:48 | SKU_IN_STOCK_GENERAL | thepihut.com, SKU SC1432 | in stock | `0x7f6ad107…2af676` |
| 11:02 | LIVE_SHELF_PRICE_GENERAL | thepihut.com, "Raspberry Pi 5" (no size) | refused, 422: 5 variants listed | — (no answer, no signal) |
| 11:06:58 | LIVE_SHELF_PRICE_GENERAL | melopero.com (WooCommerce), "Raspberry Pi 5 8GB" | EUR 196.42 | `0xea12aa9d…e446ff` |

Store pages at the time: GBP 168.00 (The Pi Hut), EUR 196,42 (Melopero).

## Run it

```bash
node server.mjs            # 127.0.0.1:8790, no dependencies, Node 20+
npm test                   # offline tests of variant resolution
```

`shelf-truth.yaml` is the Telegraph miner YAML (served through an HTTPS tunnel to this process).

## Limits

- Big retailers that block automated reads or render prices only in JavaScript are not covered; it answers 422 rather than guess.
- Quantity is always null: stores do not publish it.
- Prices are the store's list price for the variant, without basket discounts, shipping or tax changes at checkout.

MIT licensed.
