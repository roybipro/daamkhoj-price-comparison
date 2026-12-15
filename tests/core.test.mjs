/* Regression tests for the scoring, search and rendering rules. They run against the built
   modules in dist/, the same code the browser loads: `npm test` builds first. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { get } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildCatalog, byBestValue } from '../dist/js/core/catalog.js';
import { createSearch } from '../dist/js/core/search.js';
import { scoreTrust, UNDER_MARKET_RULE } from '../dist/js/core/trust.js';
import { STORES } from '../dist/js/data/stores.js';
import { TRUST_WEIGHTS } from '../dist/js/data/meta.js';
import { offerRow } from '../dist/js/ui/fragments.js';
import { brandCounts, brandOf } from '../dist/js/core/brand.js';
import { browseView } from '../dist/js/ui/browse.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = buildCatalog();
const live = catalog.offers.filter(offer => !offer.suppressed);
const search = createSearch(catalog);

const publishedBand = score => (score >= 82 ? 'Trusted' : score >= 68 ? 'Good' : score >= 50 ? 'Caution' : 'Risky');

test('the tier label always matches the band published for the displayed score', () => {
  for (const offer of live) assert.equal(offer.trust.tier.label, publishedBand(offer.trust.score), offer.id);
});

test('the 12-week series ends on the all-in price the market line is measured in', () => {
  for (const offer of live) assert.equal(offer.history.at(-1), offer.landed, offer.id);
});

test('listing ids do not depend on row order and are unique', () => {
  const ids = catalog.offers.map(offer => offer.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const offer of catalog.offers) assert.equal(offer.id, `${offer.productId}--${offer.storeId}`);
});

test('the sample data demonstrates the under-market warning', () => {
  const flagged = live.filter(offer => offer.savedVsMarket > UNDER_MARKET_RULE);
  assert.ok(flagged.length > 0);
  for (const offer of flagged) assert.ok(offer.trust.flags.some(flag => flag.includes('under the market')), offer.id);
});

test('best value never ranks a Caution listing above a Good one', () => {
  for (const [productId, offers] of catalog.byProduct) {
    const ranked = offers.filter(offer => !offer.suppressed).sort(byBestValue);
    const top = Math.max(...ranked.map(offer => offer.trust.score));
    if (top >= 68) assert.ok(ranked[0].trust.score >= 68, productId);
  }
});

test('a seller cannot raise its authenticity score through its own name', () => {
  const daraz = STORES.find(store => store.id === 'daraz');
  const score = seller => scoreTrust(daraz, { price: 100, seller, eta: 3, ship: 0, sellerRating: 4, sellerReviews: 500 }, 100, TRUST_WEIGHTS)
    .signals.authenticity.v;
  assert.equal(score('Official Authorized Partner Store'), score('Rahim Traders'));
});

test('search tolerates typos and searches specs without inventing matches', () => {
  const hits = query => search.products(query).map(hit => hit.product.id);
  assert.deepEqual(hits('iphnoe'), ['iphone-15']);
  assert.deepEqual(hits('ifone'), ['iphone-15']);
  assert.ok(hits('laptop 16gb').includes('ideapad-slim-3'));
  for (const unknown of ['nokia', 'asus', 'iphone 16', 'xyzzy']) assert.deepEqual(hits(unknown), [], unknown);
});

test('a closed shop cannot be shortlisted or linked to', () => {
  const closed = catalog.offers.find(offer => offer.suppressed);
  const html = offerRow(closed, { weights: TRUST_WEIGHTS });
  assert.ok(!html.includes('data-act="compare"'));
  assert.ok(!html.includes(closed.store.url + '"'));
  assert.ok(!html.includes('<a '));
});

test('nothing shipped calls the median an average or implies live prices', async () => {
  const files = [path.join(root, 'dist/index.html')];
  for (const dir of ['core', 'ui', 'data']) {
    for (const name of await readdir(path.join(root, 'dist/js', dir))) files.push(path.join(root, 'dist/js', dir, name));
  }
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    for (const banned of ['market average', 'Market average', 'over average', "Today's best deals", 'right now', 'Trade licence']) {
      assert.ok(!text.includes(banned), `${path.basename(file)} still says "${banned}"`);
    }
  }
});

test('a malformed URL gets a 400 and leaves the dev server running', async () => {
  const port = 5198;
  const server = spawn(process.execPath, ['tools/serve.mjs'], { cwd: root, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise(resolve => server.stdout.once('data', resolve));
    const status = url => new Promise((resolve, reject) => {
      get(`http://127.0.0.1:${port}${url}`, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.equal(await status('/%E0'), 400);
    assert.equal(await status('/'), 200);
  } finally {
    server.kill();
  }
});

test('"Visit shop" never lands on a web search, a dead site or a search for a made-up brand', () => {
  for (const offer of catalog.offers) {
    const { link, store } = offer;
    if (store.closed || store.siteDown) {
      assert.equal(link, null, `${offer.id} links to a shop that cannot be reached`);
      continue;
    }
    assert.ok(link, offer.id);
    const url = new URL(link.url);
    assert.ok(!/(^|\.)google\./.test(url.hostname), `${offer.id} sends the shopper to a web search`);
    assert.ok(url.hostname.endsWith(store.url.replace(/^www\./, '')), `${offer.id} leaves the shop's own site`);
  }
  const rice = catalog.offers.find(offer => offer.store.id === 'chaldal' && /miniket/i.test(offer.product.name));
  assert.equal(rice.link.searches, true);
  assert.equal(rice.link.url, 'https://chaldal.com/search/Miniket%20Rice%205kg');
  /* A shop whose site later disappears is marked siteDown; it must show a note, not a link. */
  const open = catalog.offers.find(offer => !offer.suppressed);
  const gone = { ...open, link: null, store: { ...open.store, siteDown: '2026-11-23' } };
  const html = offerRow(gone, { weights: TRUST_WEIGHTS });
  assert.ok(!html.includes('<a '), 'a shop whose site does not exist still gets a link');
  assert.ok(html.includes('Shop website not reachable'));
});

test('a saved product is priced the way its result card is', async () => {
  const { priceIn } = await import('../dist/js/core/saved.js');
  const groups = [
    { offers: [
      { product: 'mac mini m4', title: 'Mac Mini M4', price: 95000, inStock: true },
      { product: 'mac mini m4', title: 'Mac Mini M4', price: 90000, inStock: false },
      { product: 'mac mini m4 pro', title: 'Mac Mini M4 Pro', price: 150000, inStock: true }
    ] },
    { offers: [{ title: 'Mac Mini M4', price: 99000, inStock: null }] }
  ];
  assert.equal(priceIn(groups, 'mac mini m4'), 95000);
  assert.equal(priceIn([{ offers: [{ product: 'x', title: 'X', price: 5, inStock: false }] }], 'x'), null);
  assert.equal(priceIn(groups, 'gone'), undefined);
  /* An offer with no product key is keyed by its lower-cased title. */
  assert.equal(priceIn(groups, 'mac mini m4'.toLowerCase()), 95000);
});

test('a build is priced as the cheapest mix and as one shop', async () => {
  const { planBasket } = await import('../dist/js/core/basket.js');
  const offer = (shop, price, inStock = true) => ({ shop, url: `https://${shop}/p`, title: 'x', price, inStock });
  const offers = new Map([
    ['cpu', [offer('a.bd', 20000), offer('b.bd', 21000), offer('c.bd', 15000, false)]],
    ['gpu', [offer('a.bd', 45000), offer('b.bd', 42000)]],
    ['ram', [offer('b.bd', 6000), offer('b.bd', 5500), offer('c.bd', 5000)]]
  ]);
  const plan = planBasket(['cpu', 'gpu', 'ram'], offers);
  /* Out of stock never counts: the cpu's ৳15,000 at c.bd is left out. */
  assert.equal(plan.mix.total, 20000 + 42000 + 5000);
  assert.equal(plan.mix.shops, 3);
  assert.equal(plan.oneShop?.shop, 'b.bd');
  /* A shop's cheaper second listing of the same product is the one it is priced at. */
  assert.equal(plan.oneShop?.total, 21000 + 42000 + 5500);
  assert.deepEqual(plan.missing, []);

  const partial = planBasket(['cpu', 'gpu', 'ssd'], offers);
  assert.equal(partial.oneShop, null);
  assert.deepEqual(partial.missing, ['ssd']);
  assert.equal(partial.mix.total, 20000 + 42000);
  assert.equal(partial.shops[0].picks.size, 2);
});

test('only PC parts and what goes with them can be added to a build', async () => {
  const { isBuildPart } = await import('../dist/js/core/buildpart.js');
  for (const name of ['AMD Ryzen 5 7600 AM5 Gaming Processor', 'MSI PRO B650M-A WIFI DDR5 Motherboard', 'Corsair RM750e 750W 80 Plus Gold',
    'Samsung 990 Pro 1TB NVMe SSD', 'Transcend 32GB DDR5 5600MHz Desktop RAM', 'Sapphire Pulse RX 9070 16GB', 'Western Digital Red Plus 8TB NAS HDD',
    'Value-Top Mid Tower Gaming Casing with 7 ARGB Fan', 'Xiaomi Redmi A27U 27 inch 4K Monitor', 'Logitech G102 Gaming Mouse']) {
    assert.equal(isBuildPart([name]), true, name);
  }
  for (const name of ['iPhone 17 Lavender / 256GB', 'Samsung Galaxy S25 Ultra 12GB RAM 256GB Snapdragon Processor', 'Redmi Note 14 8/128GB',
    'Apple Watch Series 11', 'MacBook Pro 14 M5 10-Core CPU 16GB RAM 1TB SSD', 'HP 15 | 15.6" FHD | Ryzen 5 7520U | 8GB DDR4 | 512GB SSD',
    'Lenovo Pad 12 with Keyboard', 'AirPods Pro 3', 'ORICO M.2 NVMe SSD Enclosure', 'Adjustable Dual Monitor Arm', 'Novation Launchkey 37 Keyboard Controller']) {
    assert.equal(isBuildPart([name]), false, name);
  }
  /* Most shops' names decide, so one odd listing changes nothing. */
  assert.equal(isBuildPart(['iPhone 17 256GB', 'iPhone 17', 'Motherboard for iPhone 17']), false);
  assert.equal(isBuildPart([]), false);
});

test('a build survives a shared link, and a damaged link is ignored', async () => {
  const { decodeBuild, encodeBuild } = await import('../dist/js/core/basket.js');
  const items = [
    { key: 'amd ryzen 5 7600', product: 'amd ryzen 5 7600', q: 'AMD Ryzen 5 7600 Processor', title: 'AMD Ryzen 5 7600 Processor', image: 'https://a.bd/x.jpg' },
    { key: 'kingston fury beast ddr5 ram · 16GB DDR5', product: 'kingston fury beast ddr5 ram', version: '16GB DDR5',
      q: 'kingston fury beast ddr5', title: 'Kingston Fury Beast 16GB DDR5 — বাংলা' }
  ];
  const back = decodeBuild(encodeBuild(items));
  /* Photos aren't in the link: the shops' pages give them again. */
  assert.deepEqual(back, items.map(item => ({ ...item, image: null })));
  for (const damaged of [null, '', '%%%', 'W10', Buffer.from('[["x","y","",""]]').toString('base64url'), Buffer.from('{"a":1}').toString('base64url')]) {
    assert.equal(decodeBuild(damaged), null, String(damaged));
  }
  /* A hand-made link with more than a build holds is cut to fifteen. */
  const many = Array.from({ length: 40 }, (_, i) => [`p${i}`, `q${i}`, '']);
  assert.equal(decodeBuild(Buffer.from(JSON.stringify(many)).toString('base64url')).length, 15);
});

test('a card\'s brand is read from its name, product lines included, and the home page filters by it', () => {
  for (const [name, brand] of [
    ['iPhone 17 Pro Max', 'Apple'], ['MacBook Air M4', 'Apple'], ['Galaxy S24 Ultra', 'Samsung'],
    ['Samsung Galaxy A16', 'Samsung'], ['Redmi Note 14', 'Xiaomi'], ['Xiaomi Redmi Note 14 Pro', 'Xiaomi'],
    ['Xiaomi Poco X7', 'Xiaomi'], ['Xiaomi Mi Band 9', 'Xiaomi'], ['Honor X9c', 'Honor'], ['ASUS ROG Strix G16', 'ASUS'],
    ['Asus Vivobook 15', 'ASUS'], ['Lenovo LOQ 15IRX10', 'Lenovo'], ['f&d W8 Portable Bluetooth Speaker', 'F&D'],
    ['T-Wolf X8 Wireless Gaming Mouse', 'T-Wolf'], ['New Original JBL Flip 7', 'JBL'], ['Pixel 9a', 'Google'], ['16GB RAM', '']
  ]) assert.equal(brandOf(name), brand, name);
  assert.deepEqual(brandCounts(['iPhone 16', 'iPhone 17', 'Galaxy A16', 'Galaxy S24', 'Galaxy S25', 'Honor X9c']),
    [{ brand: 'Samsung', count: 3 }, { brand: 'Apple', count: 2 }]);

  const card = name => ({ name, from: 1000, shop: 'a.bd', shops: 2, versions: 1, checkedAt: '2026-12-12T00:00:00Z' });
  const data = {
    shelves: [
      { id: 'phones', label: 'Phones', cards: ['iPhone 16', 'iPhone 17', 'Galaxy A16', 'Galaxy S24', 'Redmi Note 14', 'Redmi 15'].map(card) },
      { id: 'laptops', label: 'Laptops', cards: ['MacBook Air M4', 'MacBook Pro M5', 'Lenovo LOQ 15', 'Lenovo IdeaPad 3'].map(card) },
      { id: 'audio', label: 'Earbuds & speakers', cards: ['JBL Flip 7', 'JBL Go 4', 'JBL Charge 6'].map(card) }
    ],
    shops: [{ shop: 'a.bd', prices: 10 }], prices: 10
  };
  const view = state => browseView({ state: { shelf: '', brand: '', shelfLimit: 40, ...state } }, data);
  const names = html => [...html.matchAll(/class="pc-name">([^<]+)</g)].map(found => found[1]);

  /* Brands are picked inside a category, not on the home page. */
  assert.doesNotMatch(view({}), /Shop by brand|brand-chip/, 'the home page has no brand list');
  assert.deepEqual(names(view({ shelf: 'phones', brand: 'Xiaomi' })), ['Redmi Note 14', 'Redmi 15']);
  assert.match(view({ shelf: 'phones' }), /data-act="brand" data-id="Xiaomi" aria-pressed="false"/);
  /* A brand in a category narrows its cards; with no category, it shows every one of that brand's products. */
  assert.deepEqual(names(view({ shelf: 'phones', brand: 'Apple' })), ['iPhone 16', 'iPhone 17']);
  const apple = view({ brand: 'Apple' });
  assert.match(apple, /All Apple products/);
  assert.deepEqual(names(apple).sort(), ['MacBook Air M4', 'MacBook Pro M5', 'iPhone 16', 'iPhone 17']);
  /* Categories without the brand drop out of the tabs. */
  assert.doesNotMatch(apple, /data-act="shelf" data-id="audio"/);
  assert.match(apple, /data-act="shelf" data-id="laptops"/);
});
