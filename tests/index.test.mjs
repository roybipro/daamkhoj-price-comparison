/* The price list: building it from sitemaps, and searching it. No network calls. */

import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createApi } from '../server/api.mjs';
import { crawlShop, readShopifyProduct } from '../server/crawler.mjs';
import { mergeGroups } from '../server/live-search.mjs';
import { matchesQuery } from '../server/matching.mjs';
import { countsLine, pageMeta, robotsTxt, sitemapXml, withCounts, withMeta } from '../server/seo.mjs';
import { createFreshener, freshenOrder } from '../server/freshen.mjs';
import { createPriceIndex, loadIndexFile, loadPriceIndexFromFile, openPreparedIndex, prepareIndex, preparedFileFor, pullIndexFile, saveIndexFile, watchIndexFile } from '../server/price-index.mjs';
import { parseSitemap, productPages } from '../server/sitemap.mjs';

const urlset = urls => `<?xml version="1.0"?><urlset>${urls.map(url => `<url><loc>${url}</loc><lastmod>2026-11-20</lastmod></url>`).join('')}</urlset>`;
const indexOf = maps => `<?xml version="1.0"?><sitemapindex>${maps.map(url => `<sitemap><loc>${url}</loc></sitemap>`).join('')}</sitemapindex>`;
const product = (name, price) => `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name, offers: { price, priceCurrency: 'BDT', availability: 'https://schema.org/InStock' } })}</script>`;
const site = pages => async url => (url in pages ? { ok: true, status: 200, url, text: pages[url] } : { ok: false, status: 404, url, text: '' });
const allowAll = { allows: async () => true };
const noWait = async () => {};

test('a sitemap gives its pages, decoded, and the sitemaps it points to', () => {
  const pages = parseSitemap(urlset(['https://a.bd/product/x?a=1&amp;b=2', 'not-a-url']));
  assert.deepEqual(pages.pages, [{ url: 'https://a.bd/product/x?a=1&b=2', lastmod: '2026-11-20' }]);
  assert.deepEqual(parseSitemap(indexOf(['https://a.bd/p.xml'])).maps, ['https://a.bd/p.xml']);
  assert.deepEqual(parseSitemap('<html>not xml</html>'), { maps: [], pages: [] });
  assert.deepEqual(parseSitemap(indexOf(['<![CDATA[https://a.bd/sitemap-product.xml]]>'])).maps, ['https://a.bd/sitemap-product.xml']);
  assert.deepEqual(parseSitemap('<urlset><url><loc>\n  <![CDATA[ https://a.bd/drone.html ]]>\n</loc></url></urlset>').pages.map(page => page.url), ['https://a.bd/drone.html']);
});

test('only product sitemaps are followed, and only the shop\'s own product pages kept', async () => {
  const fetched = [];
  const pages = {
    'https://www.a.bd/sitemap.xml': indexOf(['https://www.a.bd/blog-sitemap.xml', 'https://www.a.bd/products-1.xml', 'https://www.a.bd/products-2.xml']),
    'https://www.a.bd/products-1.xml': urlset(['https://www.a.bd/product/one', 'https://other.bd/product/spam', 'https://www.a.bd/about']),
    'https://www.a.bd/products-2.xml': urlset(['https://a.bd/product/two', 'https://www.a.bd/product/one'])
  };
  const found = await productPages('https://www.a.bd/sitemap.xml', {
    fetchPage: async url => { fetched.push(url); return site(pages)(url); },
    isProduct: url => /\/product\//.test(url)
  });
  assert.deepEqual(found.map(page => page.url), ['https://www.a.bd/product/one', 'https://a.bd/product/two']);
  assert.ok(!fetched.includes('https://www.a.bd/blog-sitemap.xml'));
});

test('a sitemap that points back at itself is read once', async () => {
  let reads = 0;
  const loop = indexOf(['https://a.bd/product-sitemap.xml']);
  await productPages('https://a.bd/product-sitemap.xml', { fetchPage: async () => { reads++; return { ok: true, text: loop }; }, isProduct: () => true });
  assert.equal(reads, 1);
});

test('Shopify versions are priced one by one, and a zero price is no price', () => {
  const json = {
    title: 'iPhone 15',
    variants: [
      { id: 1, title: 'Blue / 128GB', price: 8199000, available: true },
      { id: 2, title: 'Blue / 512GB', price: 0, available: false },
      { id: 3, title: 'Pink / 256GB', price: 9999900, available: false }
    ]
  };
  assert.deepEqual(readShopifyProduct(json, 'https://s.bd/products/iphone-15'), [
    { url: 'https://s.bd/products/iphone-15?variant=1', name: 'iPhone 15 Blue / 128GB', price: 81990, inStock: true },
    { url: 'https://s.bd/products/iphone-15?variant=3', name: 'iPhone 15 Pink / 256GB', price: 99999, inStock: false }
  ]);
  const single = readShopifyProduct({ title: 'Cable', variants: [{ id: 9, title: 'Default Title', price: 50000 }] }, 'https://s.bd/products/cable');
  assert.deepEqual(single, [{ url: 'https://s.bd/products/cable', name: 'Cable', price: 500, inStock: null }]);
  assert.deepEqual(readShopifyProduct('{broken', 'https://s.bd/x'), []);
});

const shop = { shop: 'a.bd', sitemap: 'https://a.bd/sitemap.xml', product: /\/product\//, kind: 'page' };

test('the crawler reads each listed page, slowly, and only where robots.txt allows', async () => {
  const pages = {
    'https://a.bd/sitemap.xml': urlset(['https://a.bd/product/ok', 'https://a.bd/product/private', 'https://a.bd/product/plain']),
    'https://a.bd/product/ok': product('Galaxy A55 5G 8/256GB', 45000),
    'https://a.bd/product/private': product('Secret', 1),
    'https://a.bd/product/plain': '<html><title>No price here</title></html>'
  };
  const opened = [];
  const pauses = [];
  const { entries, stats } = await crawlShop(shop, {
    fetchPage: async url => { opened.push(url); return site(pages)(url); },
    robots: { allows: async url => !url.includes('private') },
    sleep: async ms => { pauses.push(ms); },
    delayMs: 700,
    now: () => Date.parse('2026-11-21T10:00:00Z')
  });
  assert.ok(!opened.includes('https://a.bd/product/private'));
  assert.deepEqual(pauses, [700, 700]);
  assert.deepEqual(entries, [{ shop: 'a.bd', url: 'https://a.bd/product/ok', name: 'Galaxy A55 5G 8/256GB', price: 45000, inStock: true, checkedAt: '2026-11-21T10:00:00.000Z' }]);
  assert.deepEqual(stats, { listed: 3, read: 3, priced: 1, noPrice: 1, blocked: 1, failed: 0 });
});

test('a page that fails keeps its last price; one gone from the sitemap or now unpriced loses it', async () => {
  const old = (url, price) => ({ shop: 'a.bd', url, name: 'Old', price, inStock: true, checkedAt: '2026-11-01T00:00:00.000Z' });
  const previous = [old('https://a.bd/product/down', 100), old('https://a.bd/product/gone', 200), old('https://a.bd/product/unpriced', 300)];
  const pages = {
    'https://a.bd/sitemap.xml': urlset(['https://a.bd/product/down', 'https://a.bd/product/unpriced']),
    'https://a.bd/product/unpriced': '<html></html>'
  };
  const { entries } = await crawlShop(shop, { fetchPage: site(pages), robots: allowAll, previous, sleep: noWait });
  assert.deepEqual(entries.map(entry => entry.url), ['https://a.bd/product/down']);
});

test('a run cut short reads new pages first, then the longest unread', async () => {
  const at = (url, checkedAt) => ({ shop: 'a.bd', url, name: 'X', price: 1, inStock: null, checkedAt });
  const previous = [at('https://a.bd/product/fresh', '2026-11-20T00:00:00Z'), at('https://a.bd/product/stale', '2026-11-01T00:00:00Z')];
  const opened = [];
  const pages = { 'https://a.bd/sitemap.xml': urlset(['https://a.bd/product/fresh', 'https://a.bd/product/stale', 'https://a.bd/product/new']) };
  await crawlShop(shop, {
    fetchPage: async url => { opened.push(url); return site(pages)(url); },
    robots: allowAll, previous, limit: 2, sleep: noWait
  });
  assert.deepEqual(opened.slice(1), ['https://a.bd/product/new', 'https://a.bd/product/stale']);
});

test('a run with a deadline starts no page after it, and keeps the prices it had not re-read', async () => {
  const urls = ['one', 'two', 'three', 'four', 'old'].map(name => `https://a.bd/product/${name}`);
  const pages = { 'https://a.bd/sitemap.xml': urlset(urls) };
  for (const url of urls) pages[url] = product('Phone', 1000);
  const previous = [{ shop: 'a.bd', url: urls[4], name: 'Old phone', price: 900, inStock: true, checkedAt: '2026-11-01T00:00:00.000Z' }];
  let time = Date.parse('2026-11-21T10:00:00Z');
  const opened = [];
  const { entries, stats, stoppedEarly } = await crawlShop(shop, {
    fetchPage: async url => { opened.push(url); return site(pages)(url); },
    robots: allowAll, previous, delayMs: 1000,
    sleep: async ms => { time += ms; },
    now: () => time,
    stopAt: time + 2500
  });
  assert.equal(stoppedEarly, true);
  assert.equal(stats.read, 3);
  assert.deepEqual(opened.slice(1), urls.slice(0, 3));
  assert.deepEqual(entries.map(entry => [entry.url, entry.price]).sort(), [[urls[4], 900], [urls[2], 1000], [urls[0], 1000], [urls[1], 1000]].sort());
});

test('Shopify shops are read through the product JSON, asking robots.txt about that address', async () => {
  const asked = [];
  const pages = {
    'https://s.bd/sitemap.xml': urlset(['https://s.bd/products/phone']),
    'https://s.bd/products/phone.js': JSON.stringify({ title: 'Phone', variants: [{ id: 5, title: '128GB', price: 1000000, available: true }] })
  };
  const { entries } = await crawlShop({ shop: 's.bd', sitemap: 'https://s.bd/sitemap.xml', product: /\/products\//, kind: 'shopify' }, {
    fetchPage: site(pages), robots: { allows: async url => { asked.push(url); return true; } }, sleep: noWait
  });
  assert.deepEqual(asked, ['https://s.bd/products/phone.js']);
  assert.equal(entries[0].price, 10000);
  assert.equal(entries[0].name, 'Phone 128GB');
});

test('a Shopify page listed with a trailing slash is still read through its JSON', async () => {
  const pages = {
    'https://s.bd/sitemap.xml': urlset(['https://s.bd/products/phone/']),
    'https://s.bd/products/phone.js': JSON.stringify({ title: 'Phone', variants: [{ id: 5, title: 'Default Title', price: 500000, available: true }] })
  };
  const { entries } = await crawlShop({ shop: 's.bd', sitemap: 'https://s.bd/sitemap.xml', product: /\/products\//, kind: 'shopify' }, {
    fetchPage: site(pages), robots: { allows: async () => true }, sleep: noWait
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].price, 5000);
});

test('an empty sitemap is an error, so a broken shop never wipes its saved prices', async () => {
  await assert.rejects(crawlShop(shop, { fetchPage: async () => ({ ok: false }), robots: allowAll, sleep: noWait }), /no product pages/);
});

const NOW = Date.parse('2026-11-21T12:00:00Z');
const entry = (shop, name, price, extra = {}) => ({ shop, url: `https://${shop}/product/${name.toLowerCase().replace(/\W+/g, '-')}`, name, price, inStock: true, checkedAt: '2026-11-21T03:00:00.000Z', ...extra });
const listOf = (...entries) => {
  const shops = {};
  for (const item of entries) (shops[item.shop] ??= { crawledAt: item.checkedAt, entries: [] }).entries.push(item);
  return { version: 1, shops };
};

test('the price list answers with the same versions compared, and each price\'s own read time', () => {
  const index = createPriceIndex(listOf(
    entry('a.bd', 'Samsung Galaxy A55 5G 8/256GB', 45000),
    entry('b.bd', 'Galaxy A55 5G (8GB/256GB)', 44000, { checkedAt: '2026-11-21T05:00:00.000Z' }),
    entry('c.bd', 'Galaxy A55 5G 8/128GB', 39000),
    entry('c.bd', 'Galaxy A55 Silicone Case', 900),
    entry('d.bd', 'Galaxy A35 5G 8/256GB', 33000)
  ), { now: () => NOW });
  const result = index.search('galaxy a55');
  assert.equal(result.source, 'index');
  assert.equal(result.priced, 3);
  assert.deepEqual(result.groups.map(group => group.label), ['8GB RAM · 128GB · 5G', '8GB RAM · 256GB · 5G']);
  const first = result.groups[1];
  assert.deepEqual(first.offers.map(offer => offer.price), [44000, 45000]);
  assert.equal(first.lowest, first.offers[0].url);
  assert.equal(first.offers[0].checkedAt, '2026-11-21T05:00:00.000Z');
  assert.equal(result.checkedAt, '2026-11-21T05:00:00.000Z');
  assert.ok(!JSON.stringify(result).includes('Case'));
});

test('old prices and suspiciously low ones are left out of the price list\'s answers', () => {
  const index = createPriceIndex(listOf(
    entry('a.bd', 'iPhone 15 128GB', 82000),
    entry('b.bd', 'iPhone 15 128GB', 83000),
    entry('c.bd', 'iPhone 15 128GB', 84000),
    entry('d.bd', 'iPhone 15 128GB', 30000),
    entry('e.bd', 'iPhone 15 128GB', 60000, { checkedAt: '2026-11-01T00:00:00.000Z' })
  ), { now: () => NOW });
  const result = index.search('iphone 15');
  assert.deepEqual(result.groups.flatMap(group => group.offers.map(offer => offer.shop)), ['a.bd', 'b.bd', 'c.bd']);
  assert.equal(result.skipped.noPrice, 1);
});

test('the price list refuses meaningless searches like the web search does', () => {
  assert.throws(() => createPriceIndex(listOf()).search(' '), error => error.code === 'query');
});

test('a search typed in Bangla finds the English listings and says what it was read as', async () => {
  const { fromBangla, skeleton } = await import('../server/bangla.mjs');
  assert.equal(fromBangla('আইফোন ১৫ প্রো ম্যাক্স এর দাম কত'), 'iphone 15 pro max');
  /* One name, several spellings; model codes and sizes in Bangla letters and digits. */
  assert.equal(fromBangla('স্যামসাং গ্যালাক্সি এ১৬'), 'samsung galaxy a16');
  assert.equal(fromBangla('সামসাং গেলাক্সি এ ১৬'), 'samsung galaxy a16');
  assert.equal(skeleton('শাওমী'), skeleton('শাওমি'));
  assert.equal(skeleton('অ্যাপল'), skeleton('এপল'));
  assert.equal(fromBangla('আইফোন ১৫ ১২৮ জিবি কালো'), 'iphone 15 128gb black');
  /* 5G phones, 4K screens and grocery packs, glued to the number or apart. */
  assert.equal(fromBangla('স্যামসাং ৫জি'), 'samsung 5g');
  assert.equal(fromBangla('৪কে টিভি'), '4k tv');
  assert.equal(fromBangla('২ কেজি'), '2kg');
  assert.equal(fromBangla('২৫০ মিলি'), '250ml');
  assert.equal(fromBangla('অ্যাংকার পাওয়ার ব্যাংক'), 'anker power bank');
  /* A half-typed name completes, but never into a colour; English is left alone. */
  assert.equal(fromBangla('স্যাম', { partial: true }), 'samsung');
  assert.equal(fromBangla('সা', { partial: true }), 'সা');
  assert.equal(fromBangla('iPhone 15'), 'iPhone 15');
  assert.equal(fromBangla('আইফোন iPhone'), 'iphone iPhone');

  const index = createPriceIndex(listOf(
    entry('a.bd', 'iPhone 15 128GB', 82000),
    entry('b.bd', 'Apple iPhone 15 128GB', 83000)
  ), { now: () => NOW });
  for (const options of [{}, { closest: true }, { partial: true, closest: true }]) {
    const answer = index.search('আইফোন ১৫ এর দাম', options);
    assert.equal(answer.query, 'iphone 15');
    assert.equal(answer.correctedFrom, 'আইফোন ১৫ এর দাম');
    assert.equal(answer.priced, 2);
  }
  assert.equal(index.search('iphone 15').correctedFrom, undefined);
  assert.throws(() => index.search('দাম কত'), error => error.code === 'query');
});

test('merged results count a page once and keep the first copy', () => {
  const group = (label, offers) => ({ label, comparable: true, lowest: null, offers });
  const offer = (url, price, checkedAt) => ({ shop: new URL(url).hostname, url, title: 'T', price, inStock: true, ...(checkedAt && { checkedAt }) });
  const merged = mergeGroups(
    [group('128GB', [offer('https://a.bd/1', 900)])],
    [group('128gb', [offer('https://a.bd/1', 950, 'old'), offer('https://b.bd/2', 800, 'old')]), group('256GB', [offer('https://c.bd/3', 1200, 'old')])]
  );
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0].offers.map(item => [item.url, item.price]), [['https://b.bd/2', 800], ['https://a.bd/1', 900]]);
  assert.equal(merged[0].lowest, 'https://b.bd/2');
});

test('a saved list survives a round trip, a missing one is empty, a damaged one is an error', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'daamkhoj-'));
  const file = path.join(dir, 'list.json');
  assert.deepEqual(await loadIndexFile(file), { version: 1, shops: {} });
  const data = listOf(entry('a.bd', 'Phone', 1));
  await saveIndexFile(file, data);
  assert.deepEqual(await loadIndexFile(file), data);
  await writeFile(file, '{"oops"');
  await assert.rejects(loadIndexFile(file));
});

test('the server picks up a new crawl without restarting, and keeps the last good list', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'daamkhoj-'));
  const file = path.join(dir, 'list.json');
  let time = NOW;
  let damagedRead;
  const damagedWasRead = new Promise(resolve => { damagedRead = resolve; });
  const search = watchIndexFile(file, {
    now: () => time, checkEveryMs: 1000, log: line => { if (line.startsWith('price list not reloaded')) damagedRead(); }
  });
  assert.equal((await search('iphone 15')).priced, 0);

  await saveIndexFile(file, listOf(entry('a.bd', 'iPhone 15 128GB', 82000)));
  assert.equal((await search('iphone 15')).priced, 0, 'checks the file at most once a second');
  time += 1001;
  assert.equal((await search('iphone 15')).priced, 1);

  await writeFile(file, 'damaged');
  time += 5000;
  assert.equal((await search('iphone 15')).priced, 1);
  /* It is read in the background: written over too soon, that read would find the next list instead. */
  await damagedWasRead;
  assert.equal((await search('iphone 15')).priced, 1, 'a damaged list never replaces the last good one');

  /* A newer list is built in the background: the last one answers until it takes over. */
  await saveIndexFile(file, listOf(entry('a.bd', 'iPhone 15 128GB', 82000), entry('b.bd', 'iPhone 15 128GB', 81000)));
  time += 1001;
  assert.equal((await search('iphone 15')).priced, 1, 'the last list answers while the new one is built');
  let priced = 1;
  for (let tries = 0; priced === 1 && tries < 200; tries++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    priced = (await search('iphone 15')).priced;
  }
  assert.equal(priced, 2);
});

test('a list that changes again while it is built ends on the newest, even if an older build finishes last', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'daamkhoj-'));
  const file = path.join(dir, 'list.json');
  let time = NOW;
  const search = watchIndexFile(file, { now: () => time, checkEveryMs: 1000 });
  await saveIndexFile(file, listOf(entry('a.bd', 'iPhone 15 128GB', 82000)));
  assert.equal((await search('iphone 15')).found, 1);

  /* A big list takes many slices to build; the small newer one finishes first. */
  const big = Array.from({ length: 4000 }, (_, i) => entry(`s${i % 40}.bd`, `Phone Model ${i} 8/128GB`, 10000 + i));
  await saveIndexFile(file, listOf(entry('a.bd', 'iPhone 15 128GB', 82000), entry('b.bd', 'iPhone 15 128GB', 81000), ...big));
  time += 1001;
  await search('iphone 15');
  await saveIndexFile(file, listOf(...['a', 'b', 'c'].map(shop => entry(`${shop}.bd`, 'iPhone 15 128GB', 80000))));
  time += 1001;
  await search('iphone 15');

  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal((await search('iphone 15')).found, 3, 'the newest list is served');
});

test('the list is searched from disk: updates, completions and suggestions read the same database', () => {
  const index = createPriceIndex(listOf(
    entry('a.bd', 'Samsung Galaxy A16 4/128GB', 19000),
    entry('b.bd', 'Samsung Galaxy A16 4/128GB', 19500),
    entry('a.bd', 'Samsung Galaxy A55 8/256GB', 45000)
  ), { now: () => NOW });
  const typed = index.search('galaxy a1', { partial: true });
  assert.equal(typed.completedFrom, 'galaxy a1');
  assert.equal(typed.query, 'galaxy a16');
  assert.ok(typed.suggestions.some(item => /a16/i.test(item.name)));

  const [offer] = typed.groups[0].offers;
  const changed = index.update([{ url: offer.url, price: 18000, inStock: false, checkedAt: new Date(NOW).toISOString(), image: 'https://a.bd/a16.jpg' }]);
  assert.equal(changed, 1);
  const after = index.search('galaxy a16').groups[0].offers.find(item => item.url === offer.url);
  assert.deepEqual([after.price, after.inStock, after.image], [18000, false, 'https://a.bd/a16.jpg']);
  index.close();
});

test('repeat searches are answered from recent answers until a price they show is read again', () => {
  let time = NOW;
  const index = createPriceIndex(listOf(
    entry('a.bd', 'Samsung Galaxy A16 4/128GB', 19000),
    entry('b.bd', 'Samsung Galaxy A16 4/128GB', 19500),
    entry('a.bd', 'Xiaomi Redmi Note 13 8/256GB', 25000)
  ), { now: () => time });
  const first = index.search('galaxy a16');
  assert.equal(index.search('galaxy a16'), first, 'the same answer, not worked out again');
  const other = index.search('redmi note 13');

  /* A re-read price drops only the answers that show that page. */
  const [cheapest] = first.groups[0].offers;
  index.update([{ url: cheapest.url, price: 18000, inStock: true, checkedAt: new Date(NOW).toISOString() }]);
  const fresh = index.search('galaxy a16');
  assert.notEqual(fresh, first);
  assert.equal(fresh.groups[0].offers[0].price, 18000);
  assert.equal(index.search('redmi note 13'), other);

  time += 5 * 60 * 1000;
  assert.notEqual(index.search('redmi note 13'), other, 'kept five minutes at most');
  index.close();
});

function call(api, pathname, query = 'iphone 15') {
  return new Promise(resolve => {
    const res = { writeHead(status) { this.status = status; }, end(body) { resolve({ status: this.status, body: JSON.parse(body) }); } };
    api({ method: 'GET', socket: { remoteAddress: '1.1.1.1' } }, res, new URL(`http://x${pathname}?q=${encodeURIComponent(query)}`));
  });
}

test('the quick search needs no paid key, and the full search adds the price list to its own', async () => {
  const listed = { query: 'iphone 15', source: 'index', priced: 1, groups: [{ label: '128GB', comparable: true, lowest: null, offers: [{ shop: 'a.bd', url: 'https://a.bd/1', title: 'iPhone 15 128GB', price: 82000, inStock: true, checkedAt: 'x' }] }] };
  const web = { query: 'iphone 15', priced: 1, groups: [{ label: '128GB', comparable: true, lowest: null, offers: [{ shop: 'b.bd', url: 'https://b.bd/2', title: 'iPhone 15 128GB', price: 81000, inStock: true }] }] };

  const quickOnly = createApi({ liveSearch: null, searchIndex: async () => listed });
  assert.deepEqual((await call(quickOnly, '/api/search/quick')).body, listed);
  assert.equal((await call(quickOnly, '/api/search')).status, 503);
  assert.equal((await call(createApi({ liveSearch: null }), '/api/search/quick')).status, 503);
  assert.equal((await call(quickOnly, '/api/search/quick', ' ')).status, 200, 'the index decides what is meaningless');

  const both = await call(createApi({ liveSearch: { run: async () => web }, searchIndex: async () => listed }), '/api/search');
  assert.equal(both.status, 200);
  assert.deepEqual(both.body.groups[0].offers.map(offer => offer.shop), ['b.bd', 'a.bd']);
  assert.equal(both.body.priced, 2);

  const broken = await call(createApi({ liveSearch: { run: async () => web }, searchIndex: async () => { throw new Error('disk'); }, log: () => {} }), '/api/search');
  assert.equal(broken.body.priced, 1, 'a broken price list never sinks the web search');
});

test('a shop counts once per version: its cheapest price in stock, or its cheapest if none are', () => {
  const index = createPriceIndex(listOf(
    entry('s.bd', 'iPhone 14 Blue 128GB USA', 65000, { inStock: false, url: 'https://s.bd/p?variant=1' }),
    entry('s.bd', 'iPhone 14 Red 128GB Global', 68000, { url: 'https://s.bd/p?variant=2' }),
    entry('s.bd', 'iPhone 14 Black 128GB Global', 69000, { url: 'https://s.bd/p?variant=3' }),
    entry('t.bd', 'iPhone 14 128GB', 70000),
    entry('s.bd', 'iPhone 14 Blue 512GB USA', 110000, { inStock: false, url: 'https://s.bd/p?variant=4' }),
    entry('s.bd', 'iPhone 14 Red 512GB USA', 111000, { inStock: false, url: 'https://s.bd/p?variant=5' })
  ), { now: () => NOW });
  const [small, large] = index.search('iphone 14').groups;
  assert.deepEqual(small.offers.map(offer => [offer.shop, offer.price]), [['s.bd', 68000], ['t.bd', 70000]]);
  assert.deepEqual(large.offers.map(offer => offer.price), [110000]);
});

test('a product page\'s photo is read from its structured data, its sharing image, or Shopify\'s JSON', async () => {
  const { readImage, absoluteImage, readPage } = await import('../server/page-price.mjs');
  const ld = image => `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name: 'Phone', image, offers: { price: 100, priceCurrency: 'BDT' } })}</script>`;
  assert.equal(readImage(ld('https://a.bd/p.jpg')), 'https://a.bd/p.jpg');
  assert.equal(readImage(ld(['/one.jpg', '/two.jpg'])), '/one.jpg');
  assert.equal(readImage(ld({ '@type': 'ImageObject', url: '/obj.png' })), '/obj.png');
  assert.equal(readImage('<meta property="og:image" content="https://a.bd/og.jpg?a=1&amp;b=2">'), 'https://a.bd/og.jpg?a=1&b=2');
  assert.equal(readPage(ld('/p.jpg')).image, '/p.jpg');
  assert.equal(absoluteImage('/p.jpg', 'https://a.bd/product/x'), 'https://a.bd/p.jpg');
  assert.equal(absoluteImage('//cdn.shopify.com/x.png', 'https://s.bd/products/x'), 'https://cdn.shopify.com/x.png');
  assert.equal(absoluteImage('javascript:alert(1)', 'https://a.bd/'), '');

  const [variant] = readShopifyProduct({ title: 'Phone', featured_image: '//cdn.shopify.com/p.png', variants: [{ id: 1, title: 'Default Title', price: 100000, available: true }] }, 'https://s.bd/products/phone');
  assert.equal(variant.image, 'https://cdn.shopify.com/p.png');
});

test('shelves show products at least two shops sell, priced from their cheapest version', async () => {
  const { buildBrowse } = await import('../server/browse.mjs');
  const index = createPriceIndex({ version: 1, shops: {
    'a.bd': { entries: [entry('a.bd', 'Galaxy A16 5G 8/256GB Official', 30000, { image: 'https://a.bd/a16.jpg' }), entry('a.bd', 'Pixel 10 128GB', 80000)] },
    'b.bd': { entries: [entry('b.bd', 'Galaxy A16 4G 6/128GB Official', 21000)] }
  } }, { now: () => NOW });
  const shelves = buildBrowse(query => index.search(query), { 'a.bd': 2, 'b.bd': 1 }, [
    { id: 'phones', label: 'Phones', products: ['Galaxy A16', 'Pixel 10'] },
    { id: 'empty', label: 'Nothing', products: ['Pixel 10'] }
  ]);
  assert.deepEqual(shelves.shelves.map(shelf => shelf.id), ['phones'], 'a shelf with no comparison is left out');
  const [card] = shelves.shelves[0].cards;
  assert.equal(shelves.shelves[0].cards.length, 1, 'one shop is not a comparison');
  assert.equal(card.name, 'Galaxy A16');
  assert.equal(card.from, 21000);
  assert.equal(card.shop, 'b.bd');
  assert.equal(card.shops, 2);
  assert.equal(card.versions, 2);
  assert.equal(card.image, 'https://a.bd/a16.jpg', 'a photo from any shop stands in when the cheapest has none');
  assert.deepEqual(shelves.shops, [{ shop: 'a.bd', prices: 2 }, { shop: 'b.bd', prices: 1 }]);
  assert.equal(shelves.prices, 3);
});

test('the browse endpoint serves the shelves, and says so when there is no price list', async () => {
  const shelves = { shelves: [], shops: [], prices: 0 };
  const search = async () => ({});
  search.browse = async () => shelves;
  assert.deepEqual((await call(createApi({ liveSearch: null, searchIndex: search }), '/api/browse')).body, shelves);
  assert.equal((await call(createApi({ liveSearch: null }), '/api/browse')).status, 503);
});

test('names are shown decoded: from a Shopify product, and from a list crawled before', () => {
  const [item] = readShopifyProduct({ title: 'Targus Multi Adapter &amp; Card Reader', variants: [{ id: 1, title: 'Default Title', price: '150000', available: true }] }, 'https://s.bd/p');
  assert.equal(item.name, 'Targus Multi Adapter & Card Reader');
  const index = createPriceIndex({ version: 1, shops: { 'a.bd': { entries: [entry('a.bd', 'Dahua E800 128GB 2.5&quot; SATA SSD', 2500)] } } }, { now: () => NOW });
  const [offer] = index.search('dahua e800').groups.flatMap(group => group.offers);
  assert.equal(offer.title, 'Dahua E800 128GB 2.5" SATA SSD');
});

test('a published list is pulled over the local one, and a bad download never replaces it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pull-'));
  const file = path.join(dir, 'price-index.json');
  const good = JSON.stringify({ version: 1, shops: { 'a.bd': { crawledAt: '2026-11-21T00:00:00.000Z', entries: [entry('a.bd', 'Galaxy A16', 20000)] } } });
  const serve = (body, status = 200) => async () => new Response(body, { status });

  assert.equal(await pullIndexFile('https://x/list.json', file, { fetchImpl: serve(good) }), true);
  assert.equal((await loadIndexFile(file)).shops['a.bd'].entries.length, 1);
  assert.equal(await pullIndexFile('https://x/list.json', file, { fetchImpl: serve(good) }), false, 'the same list is not rewritten');

  await assert.rejects(pullIndexFile('https://x/list.json', file, { fetchImpl: serve('<html>rate limited</html>') }));
  assert.deepEqual(await readdir(dir), ['price-index.json'], 'a bad download leaves nothing behind');
  await assert.rejects(pullIndexFile('https://x/list.json', file, { fetchImpl: serve(JSON.stringify({ version: 2 })) }), /not a price list/);
  await assert.rejects(pullIndexFile('https://x/list.json', file, { fetchImpl: serve('', 404) }), /404/);
  assert.equal((await loadIndexFile(file)).shops['a.bd'].entries.length, 1, 'the last good list stays');

  /* A cached copy from before the local list was updated is older, so it is ignored. */
  const newer = { version: 1, updatedAt: '2026-11-23T16:00:00.000Z', shops: { 'a.bd': { crawledAt: '2026-11-21T00:00:00.000Z', entries: [entry('a.bd', 'Galaxy A16', 20000, { image: 'https://a.bd/p.jpg' })] } } };
  await writeFile(file, JSON.stringify(newer));
  assert.equal(await pullIndexFile('https://x/list.json', file, { fetchImpl: serve(good) }), false, 'an older copy never replaces a newer list');
  assert.equal((await loadIndexFile(file)).shops['a.bd'].entries[0].image, 'https://a.bd/p.jpg');

  const crawled = JSON.stringify({ version: 1, shops: { 'a.bd': { crawledAt: '2026-11-24T00:00:00.000Z', entries: [entry('a.bd', 'Galaxy A16', 19000)] } } });
  assert.equal(await pullIndexFile('https://x/list.json', file, { fetchImpl: serve(crawled) }), true, 'a newer crawl is taken');
  assert.equal((await loadIndexFile(file)).shops['a.bd'].entries[0].price, 19000);

  /* The list is never parsed while it downloads: its version is read from the bytes as they
     pass, so a key cut between two pieces must still be read whole. */
  const later = JSON.stringify({ version: 1, shops: { 'a.bd': { crawledAt: '2026-11-25T00:00:00.000Z', entries: [entry('a.bd', 'Galaxy A16', 18000)] } } });
  const inPieces = text => async () => new Response(new ReadableStream({
    start(controller) {
      const bytes = new TextEncoder().encode(text);
      for (let at = 0; at < bytes.length; at += 7) controller.enqueue(bytes.slice(at, at + 7));
      controller.close();
    }
  }));
  assert.equal(await pullIndexFile('https://x/list.json', file, { fetchImpl: inPieces(crawled) }), false, 'the same crawl, sent in pieces, is not newer');
  assert.equal(await pullIndexFile('https://x/list.json', file, { fetchImpl: inPieces(later) }), true);
  assert.equal((await loadIndexFile(file)).shops['a.bd'].entries[0].price, 18000);
  await assert.rejects(pullIndexFile('https://x/list.json', file, { fetchImpl: inPieces(later.slice(0, -40)) }), /not a price list/, 'a cut-off download is refused');
});

test('an unchanged published list is not downloaded again: its ETag is asked about instead', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pull-'));
  const file = path.join(dir, 'price-index.json');
  const body = JSON.stringify({ version: 1, shops: { 'a.bd': { crawledAt: '2026-11-21T00:00:00.000Z', entries: [entry('a.bd', 'Galaxy A16', 20000)] } } });
  const asked = [];
  const github = async (_url, { headers }) => {
    asked.push(headers['if-none-match'] ?? null);
    return headers['if-none-match'] === '"v1"' ? new Response(null, { status: 304 }) : new Response(body, { headers: { etag: '"v1"' } });
  };
  const cache = {};
  assert.equal(await pullIndexFile('https://x/list.json', file, { fetchImpl: github, cache }), true);
  assert.equal(await pullIndexFile('https://x/list.json', file, { fetchImpl: github, cache }), false);
  assert.deepEqual(asked, [null, '"v1"'], 'the second check only asks whether it changed');
});

test('shelves are rebuilt as prices age, so a card never offers a price its search leaves out', () => {
  let time = NOW;
  const index = createPriceIndex({ version: 1, shops: {
    'a.bd': { entries: [entry('a.bd', 'Galaxy A16 5G 8/256GB', 30000)] },
    'b.bd': { entries: [entry('b.bd', 'Galaxy A16 5G 8/256GB', 29000)] }
  } }, { now: () => time });
  const cards = () => index.browse().shelves.flatMap(shelf => shelf.cards).filter(card => /galaxy a16/i.test(card.name));
  assert.equal(cards().length, 1);
  time += 8 * 24 * 60 * 60 * 1000;
  assert.equal(cards().length, 0);
});

test('a server never waits on a shelf rebuild: old shelves are served while new ones build in slices', async () => {
  const { runInSlices } = await import('../server/browse.mjs');
  /* A sliced job lets other work run before it ends. */
  let other = false;
  setImmediate(() => { other = true; });
  const finished = await runInSlices((function* () {
    const until = performance.now() + 40;
    while (performance.now() < until) yield;
    return other;
  })(), 5);
  assert.equal(finished, true, 'other work ran while the job was still going');

  let time = NOW;
  const index = createPriceIndex(listOf(
    entry('a.bd', 'Galaxy A16 5G 8/256GB', 30000),
    entry('b.bd', 'Galaxy A16 5G 8/256GB', 29000)
  ), { now: () => time });
  /* No shelves yet: the first ask waits for them. */
  const first = await index.browseSoon();
  assert.equal(first.shelves.length, 1);
  /* An hour later a rebuild is due: the ask is answered from the old shelves at once. */
  time += 61 * 60 * 1000;
  assert.equal(await index.browseSoon(), first);
  const rebuilt = await index.rebuildShelves();
  assert.notEqual(rebuilt, first);
  assert.equal(await index.browseSoon(), rebuilt);

  /* A new list shows the last one's shelves until its own are built. */
  const next = createPriceIndex(listOf(entry('a.bd', 'iPhone 15 128GB', 82000)), { now: () => time });
  next.adoptShelves(index);
  assert.equal(await next.browseSoon(), rebuilt);
});

test('prices too old to show are not kept in memory', () => {
  const index = createPriceIndex(listOf(
    entry('a.bd', 'iPhone 15 128GB', 82000),
    entry('b.bd', 'iPhone 15 128GB', 83000, { checkedAt: '2026-11-01T00:00:00.000Z' })
  ), { now: () => NOW });
  assert.equal(index.size, 1);
});

test('two copies of the list merge shop by shop, the later crawl of each shop winning whole', async () => {
  const { mergeLists } = await import('../server/merge-lists.mjs');
  const shop = (crawledAt, ...names) => ({ crawledAt, entries: names.map(name => entry('x.bd', name, 1000)) });
  /* main: a local crawl refreshed sumash and added a new shop while the nightly crawl ran. */
  const main = { version: 1, shops: {
    'sumash.bd': shop('2026-11-23T23:00:00Z', 'Fresh A', 'Fresh B'),
    'new.bd': shop('2026-11-23T23:10:00Z', 'Only on main'),
    'big.bd': shop('2026-11-22T01:00:00Z', 'Old big', 'Gone from big')
  } };
  /* the nightly crawl: re-read big (and dropped a page), failed on sumash (kept its old record). */
  const crawl = { version: 1, shops: {
    'sumash.bd': shop('2026-11-21T17:00:00Z', 'Stale A'),
    'big.bd': shop('2026-11-24T01:00:00Z', 'New big')
  } };
  const { list, taken } = mergeLists(main, crawl);
  assert.deepEqual(taken, ['big.bd']);
  assert.deepEqual(list.shops['big.bd'].entries.map(e => e.name), ['New big'], 'a page the newer crawl dropped stays dropped');
  assert.deepEqual(list.shops['sumash.bd'].entries.map(e => e.name), ['Fresh A', 'Fresh B'], 'an older crawl never overwrites a newer one');
  assert.deepEqual(list.shops['new.bd'].entries.map(e => e.name), ['Only on main']);
});

test('a misspelt search is corrected from the list\'s own words, and says so; a good one never is', () => {
  const index = createPriceIndex({ version: 1, shops: {
    'a.bd': { entries: [entry('a.bd', 'OnePlus Buds 3 TWS Earbuds', 6500), entry('a.bd', 'Samsung Galaxy A16 5G 8/256GB', 30000)] },
    'b.bd': { entries: [entry('b.bd', 'OnePlus Buds 3 Earbuds', 6300), entry('b.bd', 'Galaxy Buds 3 Pro', 18000)] }
  } }, { now: () => NOW });

  const fixed = index.search('onplus buds');
  assert.equal(fixed.query, 'oneplus buds');
  assert.equal(fixed.correctedFrom, 'onplus buds');
  assert.equal(fixed.priced, 2);

  assert.equal(index.search('samsng galaxy a16').query, 'samsung galaxy a16', 'a model number stays as typed');
  assert.equal(index.search('galaxy buds').correctedFrom, undefined, 'a search that finds something is left alone');
  const nothing = index.search('zzzzqq phone');
  assert.equal(nothing.correctedFrom, undefined);
  assert.equal(nothing.priced, 0);
});

test('shelves are found from the listings themselves, one product per name, in the right category', async () => {
  const { discoverCategories, productKey } = await import('../server/browse.mjs');
  assert.equal(productKey('Apple iPhone 16 Pro Max 256GB Desert Titanium'), 'iphone 16 pro max');
  assert.equal(productKey('iPhone 17 Mist Blue / 256GB'), 'iphone 17');
  assert.equal(productKey('MacBook Air M4 13.6-inch 16GB 256GB'), 'macbook air m4');
  assert.equal(productKey('JBL Tune 110 In-Ear Headphones'), 'jbl tune 110 ear headphones');
  assert.equal(productKey('Samsung 55 inch Crystal UHD TV'), 'samsung crystal uhd tv');
  assert.equal(productKey('Samsung Galaxy A16 5G (8/256GB) - Official'), 'galaxy a16');
  assert.equal(productKey('Apple Watch Series 10 GPS 42mm'), 'apple watch series 10');
  assert.equal(productKey('Anker 511 Charger Nano Pro, 20W'), 'anker 511 charger nano pro');

  const listings = [
    entry('a.bd', 'Apple iPhone 16 Pro Max 256GB Desert Titanium', 150000), entry('b.bd', 'Apple iPhone 16 Pro Max 512GB Black Titanium', 170000),
    entry('a.bd', 'Apple Watch Series 10 GPS 42mm', 45000), entry('b.bd', 'Apple Watch Series 10 46mm Jet Black', 47000),
    entry('a.bd', 'iPhone 16 Pro Max Silicone Case with MagSafe', 6000),
    entry('a.bd', 'Only One Shop Gadget X1', 1000)
  ];
  const categories = discoverCategories(listings);
  assert.deepEqual(categories.map(category => [category.id, category.products]), [
    ['watches', ['Apple Watch Series 10']],
    ['phones', ['iPhone 16 Pro Max']]
  ]);
});

test('while typing, a half-typed word is completed from the list and real products are suggested', () => {
  const index = createPriceIndex({ version: 1, shops: {
    'a.bd': { entries: [entry('a.bd', 'iPhone 17 128GB', 110000), entry('a.bd', 'iPhone 17 Pro Max 256GB', 160000), entry('a.bd', 'Galaxy A16 5G', 21000), entry('a.bd', 'IP68 Waterproof Case', 500)] },
    'b.bd': { entries: [entry('b.bd', 'iPhone 17 256GB', 125000), entry('b.bd', 'Galaxy A16 5G 8/256GB', 22000), entry('b.bd', 'Galaxy A17 5G', 26000)] }
  } }, { now: () => NOW });

  const iph = index.search('iph', { partial: true });
  assert.equal(iph.query, 'iphone');
  assert.equal(iph.completedFrom, 'iph');
  assert.ok(iph.priced >= 2);
  assert.ok(iph.suggestions.some(item => item.name === 'iPhone 17' && item.shops === 2), JSON.stringify(iph.suggestions));

  assert.equal(index.search('ip', { partial: true }).query, 'iphone', 'the commonest word wins over a rare one typed in full');
  assert.equal(index.search('galaxy a1', { partial: true }).query, 'galaxy a16', 'completed among Galaxy listings, as the top suggestion');
  const whole = index.search('iphone 17', { partial: true });
  assert.equal(whole.completedFrom, undefined, 'a whole word stays as typed');
  assert.deepEqual(index.search('zzzz', { partial: true }).suggestions, []);
});

test('a whole model number typed last is searched as typed, not stretched into a longer one', () => {
  const index = createPriceIndex(listOf(
    entry('a.bd', 'AMD Ryzen 5 5600 Processor', 12000),
    entry('b.bd', 'AMD Ryzen 5 5600 Desktop Processor', 12500),
    entry('a.bd', 'AMD Ryzen 5 5600GT Processor', 18500),
    entry('b.bd', 'AMD Ryzen 5 5600GT AM4 Processor', 19000),
    entry('c.bd', 'AMD Ryzen 5 5600GT Processor with Radeon Graphics', 18900)
  ), { now: () => NOW });
  /* The 5600GT is sold by more shops, so it leads the suggestions; the 5600 is still what was asked. */
  const answer = index.search('ryzen 5 5600', { partial: true, closest: true });
  assert.equal(answer.query, 'ryzen 5 5600');
  assert.equal(answer.completedFrom, undefined);
  const names = answer.groups.flatMap(group => group.offers.map(offer => offer.title ?? offer.name));
  assert.ok(names.length >= 2 && names.every(name => !/5600GT/i.test(name)), JSON.stringify(names));
  /* A half-typed number is still finished. */
  assert.match(index.search('ryzen 5 560', { partial: true, closest: true }).query, /ryzen 5 5600/);
});

test('re-checked prices replace the listed ones in memory, and the answer says when they were read', () => {
  const index = createPriceIndex({ version: 1, shops: {
    'a.bd': { entries: [entry('a.bd', 'Galaxy A16 5G', 21000)] },
    'b.bd': { entries: [entry('b.bd', 'Galaxy A16 5G', 22000)] }
  } }, { now: () => NOW });
  const url = index.search('galaxy a16').groups.flatMap(group => group.offers).find(offer => offer.shop === 'a.bd').url;
  assert.equal(index.update([{ url, price: 19500, inStock: false, checkedAt: '2026-11-21T11:59:00.000Z' }]), 1);
  const offer = index.search('galaxy a16').groups.flatMap(group => group.offers).find(item => item.url === url);
  assert.equal(offer.price, 19500);
  assert.equal(offer.inStock, false);
  assert.equal(offer.checkedAt, '2026-11-21T11:59:00.000Z');
  assert.equal(index.update([{ url: 'https://nowhere/x', price: 1, checkedAt: 'x' }, { url, price: 0, checkedAt: 'x' }]), 0, 'unknown pages and non-prices are ignored');
});

test('a live re-check reads only stale pages behind the first results, politely, and answers again', async () => {
  const { createRechecker } = await import('../server/recheck.mjs');
  const stale = '2026-11-20T00:00:00.000Z';
  const index = createPriceIndex({ version: 1, shops: {
    'a.bd': { entries: [entry('a.bd', 'Galaxy A16 5G', 21000, { checkedAt: stale })] },
    'd.bd': { entries: [entry('d.bd', 'Galaxy A16 5G', 20000, { checkedAt: stale })] },
    's.bd': { entries: [
      { shop: 's.bd', url: 'https://s.bd/products/a16?variant=1', name: 'Galaxy A16 5G 128GB', price: 22000, inStock: true, checkedAt: stale },
      { shop: 's.bd', url: 'https://s.bd/products/a16?variant=2', name: 'Galaxy A16 5G 256GB', price: 25000, inStock: true, checkedAt: stale }
    ] },
    'c.bd': { entries: [entry('c.bd', 'Galaxy A16 5G', 23000, { checkedAt: '2026-11-21T11:50:00.000Z' })] }
  } }, { now: () => NOW });

  const fetched = [];
  const pages = {
    'https://a.bd/product/galaxy-a16-5g': `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name: 'Galaxy A16 5G', offers: { price: 20500, priceCurrency: 'BDT', availability: 'InStock' } })}</script>`,
    'https://s.bd/products/a16.js': JSON.stringify({ title: 'Galaxy A16 5G', variants: [{ id: 1, title: '128GB', price: 2150000, available: true }, { id: 2, title: '256GB', price: 2450000, available: false }] })
  };
  const recheck = createRechecker({
    fetchPage: async url => { fetched.push(url); return url in pages ? { ok: true, status: 200, text: pages[url] } : { ok: false, status: 500, text: '' }; },
    robots: { allows: async url => !url.includes('d.bd') },
    shops: [{ shop: 's.bd', kind: 'shopify' }],
    now: () => NOW
  });

  const answer = await recheck(index, 'galaxy a16');
  assert.ok(!fetched.some(url => url.includes('c.bd')), 'a price read ten minutes ago is not read again');
  assert.ok(!fetched.some(url => url.includes('d.bd')), 'robots.txt is honoured');
  assert.equal(fetched.filter(url => url.startsWith('https://s.bd/')).length, 1, 'one read prices every Shopify version');
  const prices = Object.fromEntries(answer.groups.flatMap(group => group.offers).map(offer => [offer.url, offer]));
  assert.equal(prices['https://a.bd/product/galaxy-a16-5g'].price, 20500);
  assert.equal(prices['https://a.bd/product/galaxy-a16-5g'].checkedAt, new Date(NOW).toISOString());
  assert.equal(prices['https://s.bd/products/a16?variant=1'].price, 21500);
  assert.equal(prices['https://s.bd/products/a16?variant=2'].inStock, false);
  assert.equal(answer.changed, 3);

  const again = await recheck(index, 'galaxy a16');
  assert.equal(again.rechecked, 1, 'just-read pages are skipped; only the page robots refused stays stale');

  /* Pictured multi-shop cards must not exhaust a shop's per-recheck quota before unpictured single-shop cards. */
  const fanIndex = createPriceIndex(listOf(
    entry('a.bd', 'JisuLife Handheld Fan Pro1', 3000, { checkedAt: stale }),
    entry('b.bd', 'JisuLife Handheld Fan Pro1', 3100, { checkedAt: stale, image: 'https://b.bd/pro1.jpg' }),
    entry('a.bd', 'AGX HF40 Portable Handheld Fan', 999, { checkedAt: stale })
  ), { now: () => NOW });
  const fanFetched = [];
  const fanRecheck = createRechecker({
    fetchPage: async url => {
      fanFetched.push(url);
      return { ok: true, status: 200, text: `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name: 'AGX HF40', image: 'https://a.bd/agx.jpg', offers: { price: 999, priceCurrency: 'BDT' } })}</script>` };
    },
    robots: { allows: async () => true },
    perShop: 1,
    now: () => NOW
  });
  const fanAnswer = await fanRecheck(fanIndex, 'handheld fan');
  assert.deepEqual(fanFetched, ['https://a.bd/product/agx-hf40-portable-handheld-fan', 'https://b.bd/product/jisulife-handheld-fan-pro1']);
  const agx = fanAnswer.groups.flatMap(group => group.offers).find(offer => /AGX HF40/i.test(offer.title));
  assert.equal(agx.image, 'https://a.bd/agx.jpg');
});

test('the re-check endpoint runs the server\'s re-check, and says so when there is none', async () => {
  const asked = [];
  const api = createApi({ liveSearch: null, recheck: async (query, options) => { asked.push([query, options]); return { query, groups: [], rechecked: 0 }; } });
  assert.equal((await call(api, '/api/recheck', 'galaxy a16')).status, 200);
  assert.deepEqual(asked, [['galaxy a16', { product: '' }]]);
  assert.equal((await call(createApi({ liveSearch: null }), '/api/recheck')).status, 503);
  assert.equal((await call(createApi({ liveSearch: null }), '/api/nothing')).status, 404);
});

test('words shops write joined or apart are found either way, and nothing found falls back to the closest', () => {
  const index = createPriceIndex({ version: 1, shops: {
    'a.bd': { entries: [entry('a.bd', 'Anker 335 Power Bank 20000mAh', 3500), entry('a.bd', 'JBL Tune Earbuds', 4000), entry('a.bd', 'Anker Nano Charger 30W', 1800), entry('a.bd', 'Apple Watch SE 3', 30000)] },
    'b.bd': { entries: [entry('b.bd', 'Baseus Powerbank 10000mAh', 2000), entry('b.bd', 'Xiaomi Powerbank 20000mAh', 2600), entry('b.bd', 'Apple Watch SE 3 GPS', 31000), entry('b.bd', 'Amazfit Smart Watch', 9000), entry('b.bd', 'Romoss Power Bank 30000mAh', 3900), entry('b.bd', 'QCY T13 Earbuds', 1900), entry('b.bd', 'Kieslect Smart Watch', 3000), entry('b.bd', 'Colmi Smart Watch', 2500)] }
  } }, { now: () => NOW });

  const split = index.search('anker powerbank');
  assert.equal(split.query, 'anker power bank', 'one shop writes Powerbank, Anker writes Power Bank');
  assert.equal(split.correctedFrom, 'anker powerbank');
  assert.equal(index.search('jbl ear buds').query, 'jbl earbuds');
  assert.equal(index.search('xiaomi powerbank 20000').priced, 1, 'a bare number matches it with its unit, 20000mAh');

  assert.equal(index.search('anker zzzz').found, 0, 'a plain search never broadens: a web search merges with it');
  const closest = index.search('anker zzzz', { closest: true });
  assert.equal(closest.query, 'anker');
  assert.equal(closest.broadenedFrom, 'anker zzzz');
  assert.equal(index.search('apple smartwatch', { closest: true }).query, 'apple watch', 'the narrowest search that finds something');
});

test('the closest search never drops the word that says what kind of thing was asked for', () => {
  const index = createPriceIndex({ version: 1, shops: {
    'a.bd': { entries: [entry('a.bd', 'DJI Mini 5 Pro', 124990), entry('a.bd', 'DJI Mini 2 Intelligent Flight Battery', 6500), entry('a.bd', 'Anker Nano Charger 30W', 1800)] }
  } }, { now: () => NOW });
  const battery = index.search('dji mini 5 pro battary', { closest: true });
  assert.equal(battery.found, 0, 'a battery search shows no drone; the web search looks for the battery');
  assert.equal(index.search('anker nano charger 65w', { closest: true }).query, 'anker nano charger', 'a size can still go');
});

test('home cards without a photo get one from a shop that answers, not one that keeps refusing', async () => {
  const { createRechecker } = await import('../server/recheck.mjs');
  const index = createPriceIndex({ version: 1, shops: {
    'no.bd': { entries: [entry('no.bd', 'Galaxy A16 5G', 21000), entry('no.bd', 'Galaxy A17 5G', 26000), entry('no.bd', 'Redmi Note 14', 24000)] },
    'ok.bd': { entries: [entry('ok.bd', 'Galaxy A16 5G', 22000), entry('ok.bd', 'Galaxy A17 5G', 27000), entry('ok.bd', 'Redmi Note 14', 25000)] }
  } }, { now: () => NOW });
  const page = (name, price) => `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name, image: `https://ok.bd/${name.replace(/\W+/g, '-')}.jpg`, offers: { price, priceCurrency: 'BDT' } })}</script>`;
  const asked = [];
  const recheck = createRechecker({
    fetchPage: async url => {
      asked.push(url);
      if (url.includes('no.bd')) return { ok: false, status: 403, text: '' };
      const name = url.includes('a16') ? 'Galaxy A16 5G' : url.includes('a17') ? 'Galaxy A17 5G' : 'Redmi Note 14';
      return { ok: true, status: 200, text: page(name, 1000) };
    },
    robots: { allows: async () => true },
    now: () => NOW
  });
  const cards = () => index.browse().shelves.flatMap(shelf => shelf.cards);
  assert.ok(cards().length >= 3 && cards().every(card => !card.image));

  const { filled, missing } = await recheck.fillPhotos(index);
  assert.equal(missing, 0);
  assert.equal(filled, cards().length);
  assert.ok(cards().every(card => card.image?.startsWith('https://ok.bd/')));
  assert.ok(asked.filter(url => url.includes('no.bd')).length <= 3, 'a shop that keeps refusing is left alone');
});

test('productKey keeps M4 after screen sizes, strips unbracketed RAM/ROM, and buildBrowse drops mismatched accessories', async () => {
  const { buildBrowse, productKey } = await import('../server/browse.mjs');
  assert.equal(productKey('MacBook Air 15-inch M4 16GB / 256GB'), 'macbook air m4');
  assert.equal(productKey('Galaxy A16 5G 8/256GB Official'), 'galaxy a16');

  const [deduped] = readShopifyProduct({ title: 'AirPods 4', variants: [{ id: 1, title: 'AirPods 4', price: 1499900, available: true }] }, 'https://s.bd/products/airpods-4');
  assert.equal(deduped.name, 'AirPods 4');

  const index = createPriceIndex({ version: 1, shops: {
    'a.bd': { entries: [entry('a.bd', 'iPhone 17 Pro Max 256GB', 175000)] },
    'b.bd': { entries: [entry('b.bd', 'Green Lion Camera Lens for iPhone 17 Pro Max', 1990)] }
  } }, { now: () => NOW });
  const shelves = buildBrowse(query => index.search(query), { 'a.bd': 1, 'b.bd': 1 }, [{ id: 'phones', label: 'Phones', products: ['iPhone 17 Pro Max'] }]);
  assert.equal(shelves.shelves.length, 0);
});

test('a model code ending in W is not a size, routers are not watches, and card names keep their hyphens', async () => {
  const { discoverCategories, displayName, productKey } = await import('../server/browse.mjs');

  /* B8: "F-91W" is a watch, not 91 watts; two models must not share a card. */
  assert.notEqual(productKey('Casio Vintage F-91W-1DG Digital Resin Band Unisex Watch'), productKey('Casio Vintage F-105W-1ADF Digital Resin Band Unisex Watch'));
  assert.equal(productKey('Micropack KM-205W Wireless Keyboard'), productKey('Micropack KM205W Wireless Keyboard'));
  assert.notEqual(productKey('Micropack KM-205W Wireless Keyboard'), productKey('Micropack KM-270W Wireless Keyboard'));
  /* A size written against a word is still a size. */
  assert.equal(productKey('UGREEN S550 Universal Travel Power Adapter-65W'), 'ugreen s550 universal travel power adapter');

  /* B6: "Dual Band" is a router; a Huawei Band is a watch. */
  const listing = (shop, name) => ({ shop, name });
  const shelves = discoverCategories([
    listing('a.bd', 'Cudy M1500 AX1500 Dual Band Wi-Fi 6 Mesh Router'), listing('b.bd', 'Cudy M1500 AX1500 Dual Band Wi-Fi 6 Mesh Router'),
    listing('a.bd', 'Huawei Band 11 Pro'), listing('b.bd', 'Huawei Band 11 Pro')
  ]);
  const shelfOf = name => shelves.find(shelf => shelf.products.some(product => product.startsWith(name)))?.id;
  assert.equal(shelfOf('Cudy'), 'pc');
  assert.equal(shelfOf('Huawei'), 'watches');

  /* B7: names as the shops write them, and still the same search. */
  for (const [name, shown] of [
    ['Sony BRAVIA 7 K-75XR70 75-Inch Mini LED QLED 4K HDR Google TV', 'Sony BRAVIA 7 K-75XR70 Mini'],
    ['T-Wolf G580 Wired Mouse with Grip Tape', 'T-Wolf G580 Wired Mouse'],
    ['Apple USB-C to Lightning Cable (1m)', 'Apple USB-C to Lightning Cable'],
    ['Micropack KM-205W Wireless Keyboard', 'Micropack KM-205W Wireless Keyboard']
  ]) {
    const key = productKey(name);
    assert.equal(displayName(key, [name]), shown);
    assert.equal(productKey(displayName(key, [name])), key);
  }
});

test('the Laptops shelf holds only laptops: ROG/TUF/Legion parts, monitors and laptop accessories go elsewhere', async () => {
  const { discoverCategories } = await import('../server/browse.mjs');
  const twice = name => [{ shop: 'a.bd', name }, { shop: 'b.bd', name }];
  const shelves = discoverCategories([
    'ASUS ROG STRIX B850-A GAMING WIFI AM5 ATX Motherboard',
    'ASUS TUF GAMING LC II 360 ARGB Liquid CPU Cooler',
    'ASUS ROG THOR 1000W Platinum II Power Supply',
    'Lenovo Legion 27-10 27" 240Hz FHD IPS, Headphone, Gaming Monitor',
    'ASUS ROG Delta II Tri-Mode Gaming Headset',
    'ASUS ROG Scabbard II Medium Gaming Mouse Pad',
    'Lexar 16GB DDR4 3200MHz SODIMM Laptop RAM',
    'DeepCool N200 Laptop Cooler',
    'ASUS ROG BP1800 Laptop Gaming Backpack',
    'ASUS ROG Ally X Gaming Console',
    'ASUS ROG Strix G16 G614JU Core i7 13th Gen RTX 4050 16GB RAM 512GB SSD 16" Gaming Laptop',
    'ASUS VivoBook 15 X515JA Core i3 10th Gen 8GB Ram 1TB HDD 15.6" FHD Laptop',
    'HP Victus 15-fa1393TX Core i5 12th Gen RTX 3050 15.6" FHD Gaming Laptop with Free Mouse & Bag'
  ].flatMap(twice));
  const shelfOf = start => shelves.find(shelf => shelf.products.some(product => product.toLowerCase().startsWith(start)))?.id;
  assert.equal(shelfOf('asus rog strix b850'), 'pc');
  assert.equal(shelfOf('asus tuf gaming lc'), 'pc');
  assert.equal(shelfOf('asus rog thor'), 'pc');
  assert.equal(shelfOf('lenovo legion 27'), 'screens');
  assert.equal(shelfOf('asus rog delta'), 'audio');
  assert.equal(shelfOf('asus rog scabbard'), 'pc');
  assert.equal(shelfOf('lexar'), 'pc');
  assert.equal(shelfOf('deepcool'), 'pc');
  assert.notEqual(shelfOf('asus rog bp1800'), 'laptops');
  assert.equal(shelfOf('asus rog ally'), 'gaming');
  assert.equal(shelfOf('asus rog strix g16'), 'laptops');
  assert.equal(shelfOf('asus vivobook'), 'laptops');
  assert.equal(shelfOf('hp victus'), 'laptops');
});

test('the Phones shelf holds only phones: Redmi monitors, pens and brackets go elsewhere', async () => {
  const { discoverCategories } = await import('../server/browse.mjs');
  const twice = name => [{ shop: 'a.bd', name }, { shop: 'b.bd', name }];
  const shelves = discoverCategories([
    'Xiaomi Redmi G27Q 2026 27" 2K 200Hz Fast IPS Gaming Monitor',
    'Xiaomi Redmi Smart Pen',
    'Xiaomi Redmi G27Q 2026 Multifunction Bracket',
    'Xiaomi Redmi Fast Charge Power Bank PB200LZM 20000mAh',
    'Xiaomi Redmi Note 14 8GB/256GB',
    'Xiaomi Poco X7 Pro 12GB/512GB'
  ].flatMap(twice));
  const shelfOf = start => shelves.find(shelf => shelf.products.some(product => product.toLowerCase().startsWith(start)))?.id;
  assert.equal(shelfOf('redmi g27q 2026 2k'), 'screens');
  assert.notEqual(shelfOf('redmi smart pen'), 'phones');
  assert.notEqual(shelfOf('redmi g27q 2026 multifunction'), 'phones');
  assert.equal(shelfOf('redmi note 14'), 'phones');
  assert.equal(shelfOf('poco x7'), 'phones');
  assert.notEqual(shelfOf('redmi fast charge'), 'phones');
});

test('crawlShop remembers unpriced pages so they do not starve priced pages, and keeps saved prices if robots.txt is unreachable', async () => {
  const { createRobots } = await import('../server/robots.mjs');
  const pages = {
    'https://a.bd/sitemap.xml': urlset(['https://a.bd/product/category', 'https://a.bd/product/phone']),
    'https://a.bd/product/category': '<html><title>Category</title></html>',
    'https://a.bd/product/phone': product('Phone 15', 50000)
  };
  let time = Date.parse('2026-11-21T00:00:00Z');
  const first = await crawlShop(shop, { fetchPage: site(pages), robots: allowAll, sleep: noWait, now: () => time });
  assert.equal(first.entries.length, 1);
  assert.ok('https://a.bd/product/category' in first.checked);

  time += 60_000;
  const opened = [];
  const second = await crawlShop(shop, {
    fetchPage: async url => { opened.push(url); return site(pages)(url); },
    robots: allowAll, previous: first.entries, checked: first.checked, limit: 1, sleep: noWait, now: () => time
  });
  assert.deepEqual(opened.slice(1), ['https://a.bd/product/category'], 'oldest checked page goes next');
  assert.equal(second.entries[0].price, 50000, 'existing priced entry is preserved');

  const downRobots = createRobots(async () => ({ status: 503, text: '' }));
  const preserved = await crawlShop(shop, {
    fetchPage: site(pages), robots: downRobots, previous: first.entries, sleep: noWait, now: () => time
  });
  assert.equal(preserved.entries.length, 1, 'unreachable robots.txt must not wipe saved prices');
  assert.equal(preserved.stats.failed, 2);
});

test('a list prepared by the build answers like one loaded at start, and only for the list it was made from', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'prepared-'));
  const file = path.join(dir, 'price-index.json');
  const list = price => ({ version: 1, shops: {
    'a.bd': { entries: [entry('a.bd', 'Samsung Galaxy A16 5G 8/256GB', price)] },
    'b.bd': { entries: [entry('b.bd', 'Samsung Galaxy A16 5G 8/256GB', 29000)] }
  } });
  const options = { now: () => NOW };
  const cheapest = index => index.search('galaxy a16').groups[0].offers[0].price;
  await saveIndexFile(file, list(30000));
  assert.equal(await openPreparedIndex(file, options), null, 'nothing prepared yet');

  await prepareIndex(file, options);
  assert.deepEqual((await readdir(dir)).sort(), ['price-index.db', 'price-index.json'], 'no half-made file is left');
  const prepared = await openPreparedIndex(file, options);
  const loaded = await loadPriceIndexFromFile(file, options);
  assert.equal(prepared.shelvesReady(), true, 'the home page has its shelves at once');
  assert.deepEqual(prepared.currentShelves(), JSON.parse(JSON.stringify(loaded.browse())));
  assert.deepEqual([prepared.size, prepared.shops, prepared.updatedAt], [loaded.size, loaded.shops, loaded.updatedAt]);
  for (const query of ['galaxy a16', 'samsng galaxy', 'phones under 30k', 'gala']) {
    assert.deepEqual(prepared.search(query, { partial: true }), loaded.search(query, { partial: true }), query);
  }

  /* Re-checked prices go to the server's own copy, never into the prepared file. */
  const [offer] = prepared.search('galaxy a16').groups[0].offers;
  prepared.update([{ url: offer.url, price: 25000, inStock: true, checkedAt: new Date(NOW).toISOString() }]);
  assert.equal(cheapest(prepared), 25000);
  const again = await openPreparedIndex(file, options);
  assert.equal(cheapest(again), 29000);
  for (const index of [prepared, loaded, again]) index.close();

  await saveIndexFile(file, list(28000));
  assert.equal(await openPreparedIndex(file, options), null, 'another list needs its own');
});

test('a damaged prepared list is passed over: the server builds its own from the list', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'prepared-'));
  const file = path.join(dir, 'price-index.json');
  await saveIndexFile(file, { version: 1, shops: { 'a.bd': { entries: [entry('a.bd', 'Galaxy A16', 20000)] } } });
  await writeFile(preparedFileFor(file), 'not a database');
  const logged = [];
  const search = watchIndexFile(file, { now: () => NOW, log: line => logged.push(line) });
  assert.equal((await search('galaxy a16')).priced, 1);
  assert.match(logged[0], /prepared price list not used/);
});

test('watchIndexFile concurrent cold-start requests wait for the initial load', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'daamkhoj-cold-'));
  const file = path.join(dir, 'list.json');
  /* Checked just now: watchIndexFile runs on the real clock, which leaves out prices over a week old. */
  await saveIndexFile(file, listOf(entry('a.bd', 'iPhone 15 128GB', 82000, { checkedAt: new Date().toISOString() })));
  const search = watchIndexFile(file, { checkEveryMs: 1000 });
  const [browsed, found] = await Promise.all([search.browse(), search('iphone 15')]);
  assert.equal(browsed.prices, 1);
  assert.equal(found.priced, 1);
});

test('compound searches merge joined and spaced spellings without splitting strong single words', () => {
  const index = createPriceIndex({ version: 1, shops: {
    'a.bd': { entries: [
      entry('a.bd', 'Baseus Powerbank 10000mAh', 2000),
      entry('a.bd', 'MagSafe Charger 15W', 4500),
      entry('a.bd', 'MagSafe Power Bank 5000mAh', 3500)
    ] },
    'b.bd': { entries: [
      entry('b.bd', 'Baseus Power Bank 20000mAh', 2800),
      entry('b.bd', 'Anker Power Bank 10000mAh', 2500),
      entry('b.bd', 'MagSafe Wallet', 2200),
      entry('b.bd', 'Mag Wallet', 900),
      entry('b.bd', 'Safe Box', 1200)
    ] }
  } }, { now: () => NOW });

  const merged = index.search('baseus powerbank');
  assert.equal(merged.priced, 2, 'merges Baseus Powerbank and Baseus Power Bank');
  const magsafe = index.search('magsafe powerbank');
  assert.equal(magsafe.query, 'magsafe power bank', 'keeps magsafe whole while splitting powerbank');
  assert.equal(magsafe.priced, 1);
});

test('a search of only numbers finds what checking every name would, written any way', () => {
  const names = ['Kingston NV2 256 GB SSD', 'Lexar 256GB microSD', 'Lexar 512GB microSD', 'Anker 65W Charger', 'Anker 65 W GaN',
    'Casio F-91W', 'Xiaomi Power Bank 20000mAh', 'Romoss 10000 mAh', 'Galaxy S24 256GB', 'Phone 1256GB Case', 'Model A15 16 Kit',
    'Casio F 91 W Classic', 'Seagate 1 TB HDD', 'WD 1TB SSD', 'Ryzen 7 7800X3D', 'Galaxy A-15 Cover'];
  const index = createPriceIndex(listOf(...names.map((name, i) => entry(`s${i}.bd`, name, 1000 + i))), { now: () => NOW });
  /* The list finds number searches through its word table: a word, the word with a unit after
     it, or a model code written in two or three pieces. */
  for (const query of ['256gb', '65w', '65', '20000', '91w', '1516', '512gb', 'f91w', '1tb', '7800x3d', 'a15', '15']) {
    const everyName = names.filter(name => matchesQuery(name, query)).length;
    assert.equal(index.search(query).found, everyName, query);
  }
  assert.equal(index.search('256gb').found, 3);
});

test('search engines get robots.txt, one sitemap address per product, and a head built from real prices', async () => {
  const base = 'https://example.test';
  assert.match(robotsTxt(base), /Disallow: \/api\/[\s\S]*Sitemap: https:\/\/example\.test\/sitemap\.xml/);

  const map = sitemapXml(base, { updatedAt: '2026-11-24T05:00:00.000Z', shelves: [
    { cards: [{ name: 'iPhone 17' }, { name: 'JBL Flip 7' }] }, { cards: [{ name: 'iphone 17' }] }
  ] });
  assert.equal((map.match(/<url>/g) ?? []).length, 5);
  assert.ok(map.includes('<loc>https://example.test/?q=iphone+17</loc><lastmod>2026-11-24</lastmod>'));

  const offers = [
    { shop: 'a.bd', url: 'https://a.bd/1', title: 'LG 24MR400 Monitor', price: 12000, inStock: true },
    { shop: 'b.bd', url: 'https://b.bd/1', title: 'LG 24MR400 IPS Monitor', price: 11500, inStock: false }
  ];
  const search = async query => ({ query, groups: query === 'lg monitor' ? [{ offers }] : [] });
  const meta = await pageMeta(new URL('https://x/?q=lg+monitor'), { base, search });
  assert.equal(meta.title, 'LG Monitor price in Bangladesh: from ৳11,500 at 2 shops | DaamKhoj');
  assert.equal(meta.canonical, 'https://example.test/?q=lg+monitor');
  assert.equal(meta.jsonLd.offers.lowPrice, 11500);
  assert.equal(meta.jsonLd.offers.offers[1].availability, 'https://schema.org/OutOfStock');
  assert.ok(!meta.noindex);
  assert.equal((await pageMeta(new URL('https://x/?q=nothing+here'), { base, search })).noindex, true);

  const page = '<html><head><title>Old</title><meta name="description" content="old"></head><body></body></html>';
  const filled = withMeta(page, { title: '</title><script>x</script>', description: 'a "b"', canonical: `${base}/`, jsonLd: { name: '</script>' } });
  assert.ok(filled.includes('<title>&lt;/title&gt;&lt;script&gt;x&lt;/script&gt;</title>'));
  assert.ok(filled.includes('content="a &quot;b&quot;"'));
  assert.ok(!filled.includes('"name":"</script>"'));
  assert.ok(filled.includes('<link rel="canonical" href="https://example.test/">'));

  /* Product pages share the product's photo; other pages keep the site's card. */
  const card = '<head><meta property="og:image" content="https://site/card.png">\n<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">\n<meta property="og:image:alt" content="DaamKhoj">\n</head>';
  const withPhoto = await pageMeta(new URL('https://x/?q=lg+monitor'), { base, search: async query => ({ query, groups: [{ offers: offers.map(offer => ({ ...offer, image: 'https://cdn.test/lg.jpg' })) }] }) });
  assert.equal(withPhoto.image, 'https://cdn.test/lg.jpg');
  const shared = withMeta(card, { ...withPhoto, title: 't', description: 'd' });
  assert.ok(shared.includes('<meta property="og:image" content="https://cdn.test/lg.jpg">'));
  assert.ok(!shared.includes('og:image:width'));
  assert.ok(shared.includes('<meta property="og:image:alt" content="t">'));
  assert.ok(withMeta(card, { title: 't', description: 'd', canonical: `${base}/` }).includes('content="https://site/card.png"'));
});

test('the shipped page is open to search engines and shows no sample trust scores', async () => {
  const html = await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.html'), 'utf8');
  assert.ok(!/name="robots" content="noindex"/.test(html));
  assert.ok(!/trust score/i.test(html));
  assert.ok(!/data-view="compare"/.test(html));
});

test('between crawls, the most-stocked products are re-read every turn and the rest in rotation', async () => {
  const card = (name, shops) => ({ name, shops });
  const shelves = [{ cards: [card('A', 2), card('B', 9), card('C', 1)] }, { cards: [card('b', 9), card('D', 5)] }];
  const order = freshenOrder(shelves);
  assert.deepEqual(order.popular.slice(0, 2), ['B', 'D']);
  assert.equal(order.popular.length + order.rest.length, 4);

  const read = [];
  const index = { browseSoon: async () => ({ shelves }) };
  const freshener = createFreshener({ recheck: async (_, name) => { read.push(name); return { rechecked: 1, changed: 0 }; }, getIndex: async () => index });
  await freshener.tick();
  await freshener.tick();
  assert.deepEqual(read, ['B', 'D']);
  /* A tick that starts while one runs is skipped, never doubled. */
  const slow = createFreshener({ recheck: () => new Promise(resolve => setTimeout(() => resolve({}), 20)), getIndex: async () => index });
  await Promise.all([slow.tick(), slow.tick()]);
});

test('the home page counts come from the list being served, never a number written into the page', async () => {
  const html = await readFile(fileURLToPath(new URL('../src/index.html', import.meta.url)), 'utf8');
  assert.doesNotMatch(html, /\d{1,3},\d{3}\+? prices|\b\d+ Bangladeshi (online )?shops/);
  assert.equal(countsLine({ shops: 30, prices: 108849 }), '30 Bangladeshi shops · 108,000+ prices');
  assert.equal(countsLine({ shops: 1, prices: 640 }), '1 Bangladeshi shop · 640 prices');
  const filled = withCounts(html, { shops: 31, prices: 120500 });
  assert.match(filled, /<p class="hero-kicker">31 Bangladeshi shops · 120,000\+ prices<\/p>/);
  assert.equal(withCounts(html, null), html);
  const home = await pageMeta(new URL('https://x.test/'), { base: 'https://x.test', search: async () => null, counts: { shops: 31, prices: 1 } });
  assert.match(home.description, /from 31 Bangladeshi online shops/);
  /* The home page says who runs the site, linked to the site itself. */
  const [site, org] = home.jsonLd['@graph'];
  assert.equal(site['@type'], 'WebSite');
  assert.equal(site.publisher['@id'], org['@id']);
  assert.equal(org['@type'], 'Organization');
  assert.equal(org.logo.url, 'https://x.test/assets/logo-512.png');
  assert.equal(site.potentialAction.target.urlTemplate, 'https://x.test/?q={search_term_string}');
});

test('a graphics card tier (Ti, Super, XT) is a different card unless asked for', () => {
  assert.equal(matchesQuery('NVidia Leadtek WinFast RTX 4060 Ti HURRICANE 8G Graphics Card', 'rtx 4060'), false);
  assert.equal(matchesQuery('MSI GeForce RTX 4060 Ti GAMING X 8G GDDR6 Graphics Card', 'rtx 4060'), false);
  assert.equal(matchesQuery('MSI GeForce RTX 4060 Ti GAMING X 8G GDDR6 Graphics Card', 'rtx 4060 ti'), true);
  assert.equal(matchesQuery('ASUS Dual GeForce RTX 4070 SUPER OC 12GB', 'rtx 4070'), false);
  assert.equal(matchesQuery('ASUS Dual GeForce RTX 4070 SUPER OC 12GB', 'rtx 4070 super'), true);
  assert.equal(matchesQuery('Sapphire PULSE Radeon RX 7600 XT 16GB', 'rx 7600'), false);
  assert.equal(matchesQuery('ASUS Dual GeForce RTX 4060 OC Edition 8GB GDDR6', 'rtx 4060'), true);
  assert.equal(matchesQuery('Anker 737 Power Bank PowerCore 24K', 'anker 737 power bank'), true, 'only cards: other names are left alone');
});

test('a processor search shows no PC, whatever the shop calls it, so its real prices stay', () => {
  for (const name of ['Intel Core i5 12400 12th Gen Graphics PC', 'Intel Core i5-12400 12th Gen Freelancing PC', 'Intel 12th Gen Core I5 12400 Binary PC']) {
    assert.equal(matchesQuery(name, 'core i5 12400'), false, name);
  }
  assert.equal(matchesQuery('AMD Ryzen 7 7800X3D Components Combo', 'ryzen 7 7800x3d'), false);
  assert.equal(matchesQuery('Intel Core i5-12400 12th Gen Alder Lake Processor', 'core i5 12400'), true);
  assert.equal(matchesQuery('Intel Core i5 12400 12th Gen Graphics PC', 'core i5 12400 pc'), true, 'asked for');
  assert.equal(matchesQuery('AMD Ryzen 7 7800X3D Components Combo', 'ryzen 7 7800x3d combo'), true, 'asked for');
});

test('drone propellers are not the drone', () => {
  assert.equal(matchesQuery('Dji Mini 4 pro Propellers', 'dji mini 4 pro'), false);
  assert.equal(matchesQuery('Dji Mini 3pro/Mini 3 Propellers', 'dji mini 3'), false);
  assert.equal(matchesQuery('DJI Mini 4 Pro with DJI RC-N2', 'dji mini 4 pro'), true);
  assert.equal(matchesQuery('Dji Mini 4 pro Propellers', 'dji mini 4 pro propellers'), true, 'asked for');
});

test('PC part cards keep RAM/SSD/WD lines apart, drop wrong-slug pages, price from buyable stock, and update out-of-stock/404 on recheck', async () => {
  const { buildBrowse, productKey } = await import('../server/browse.mjs');
  const { createRechecker } = await import('../server/recheck.mjs');
  const { liveView } = await import('../dist/js/ui/live.js');

  assert.notEqual(
    productKey('Kingston FURY Renegade 16GB DDR5 6000MHz RGB Desktop RAM'),
    productKey('Kingston FURY Renegade 500GB PCIe 4.0 NVMe M.2 SSD')
  );
  assert.notEqual(
    productKey('Western Digital 2TB WD Blue Mobile 2.5 Inch SATA HDD'),
    productKey('Western Digital 512GB WD Blue SN550 NVMe Internal SSD')
  );
  assert.notEqual(productKey('WD Blue SN580 1TB NVMe SSD'), productKey('WD Black SN850X 1TB NVMe SSD'));
  assert.match(productKey('SAPPHIRE PULSE Radeon RX 7600 8GB Graphics Card'), /^sapphire\b/);
  assert.match(productKey('ASRock B650M Steel Legend WiFi Motherboard'), /\bsteel legend\b/);

  const stale = '2026-11-20T00:00:00.000Z';
  const index = createPriceIndex(listOf(
    /* Wrong-product slug ("toten-32u-server-rack" serving a Deco router) is filtered out on load. */
    { shop: 'a.bd', url: 'https://a.bd/toten-32u-server-rack', name: 'TP-Link Deco X50 AX3000 Router', price: 8990, inStock: true, checkedAt: stale },
    { shop: 'a.bd', url: 'https://a.bd/srsltid=broken', name: 'AFOX ME300 256GB NVMe SSD', price: 7000, inStock: true, checkedAt: stale },
    /* Stale out-of-stock low price must not lead a shelf card ahead of buyable offers. */
    entry('a.bd', 'ZOTAC GAMING GeForce RTX 3050 Twin Edge 6GB Graphics Card', 23500, { inStock: false, checkedAt: stale }),
    entry('b.bd', 'ZOTAC GAMING GeForce RTX 3050 Twin Edge 6GB Graphics Card', 39000, { inStock: true, checkedAt: stale }),
    entry('c.bd', 'ZOTAC GAMING GeForce RTX 3050 Twin Edge 6GB Graphics Card', 40000, { inStock: true, checkedAt: stale })
  ), { now: () => NOW });

  assert.equal(index.search('deco x50').found, 0, 'wrong-product URL slug is dropped');
  assert.equal(index.search('afox me300').found, 0, 'srsltid URL is dropped');

  const shelves = buildBrowse(query => index.search(query), { 'a.bd': 1, 'b.bd': 1, 'c.bd': 1 }, [
    { id: 'pc', label: 'PC & accessories', products: ['ZOTAC GAMING GeForce RTX 3050 Twin Edge'] }
  ]);
  assert.equal(shelves.shelves[0].cards[0].from, 39000, 'shelf card starts at cheapest buyable offer');
  assert.equal(shelves.shelves[0].cards[0].shop, 'b.bd');

  /* Live UI prices from buyable offers and gives each Visit shop link a distinct accessible name. */
  const detailHtml = liveView({ status: 'done', query: 'rtx 3050', result: index.search('zotac rtx 3050') });
  assert.match(detailHtml, /aria-label="Visit shop: ZOTAC GAMING GeForce RTX 3050 Twin Edge 6GB Graphics Card on b\.bd"/);

  /* Live recheck flips a newly unpriced ("Out Of Stock") page to inStock=false and removes a 404 dead link. */
  const recheck = createRechecker({
    fetchPage: async url => {
      if (url.includes('b.bd')) return { ok: true, status: 200, url, text: '<html><title>RTX 3050</title><td class="product-status">Out Of Stock</td></html>' };
      if (url.includes('c.bd')) return { ok: false, status: 404, url, text: '' };
      return { ok: true, status: 200, url, text: product('ZOTAC GAMING GeForce RTX 3050 Twin Edge 6GB Graphics Card', 23500) };
    },
    robots: allowAll,
    now: () => NOW
  });
  const after = await recheck(index, 'zotac rtx 3050');
  const byShop = Object.fromEntries(after.groups.flatMap(group => group.offers).map(offer => [offer.shop, offer]));
  assert.equal(byShop['b.bd'].inStock, false, 'page with no price on recheck becomes out of stock');
  assert.equal(byShop['c.bd'], undefined, '404 product link is removed on recheck');
});

test('a processor or graphics card gets one key however each shop words it', async () => {
  const { displayName, productKey } = await import('../server/browse.mjs');
  const same = (names, key) => { for (const name of names) assert.equal(productKey(name), key, name); };
  same(['AMD Ryzen 5 7600 AM5 Gaming Processor', 'Ryzen 5 7600 3.8GHz 6-Core Processor', 'AMD Ryzen 5 7600 Tray'], 'amd ryzen 5 7600');
  same(['Intel 12th Gen Core i5-12400F Processor', 'Intel Core i5 12400F Alder Lake'], 'intel core i5 12400f');
  same(['Intel Core Ultra 7 265K Desktop Processor'], 'intel core ultra 7 265k');
  same(['MSI GeForce RTX 5060 8G Ventus 2X OC', 'MSI RTX 5060 VENTUS 2X OC 8GB GDDR7 Graphics Card Price in BD'], 'msi rtx 5060 ventus 2x oc');
  same(['ZOTAC GAMING GeForce RTX 5060 Twin Edge 8GB', 'ZOTAC GeForce RTX 5060 Twin Edge'], 'zotac rtx 5060 twin edge');
  /* Different board lines, suffixes and chips stay apart. */
  assert.notEqual(productKey('MSI GeForce RTX 5060 8G GAMING OC'), productKey('MSI GeForce RTX 5060 8G Ventus 2X OC'));
  assert.notEqual(productKey('Intel Core i7-12700K'), productKey('Intel Core i7-12700KF'));
  assert.notEqual(productKey('AMD Ryzen 7 7800X3D'), productKey('AMD Ryzen 7 7800'));
  assert.notEqual(productKey('Gigabyte RTX 4060 Ti Eagle OC'), productKey('Gigabyte RTX 4060 Eagle OC'));
  /* Whole computers, combos, laptops and coolers that name a chip are not the chip. */
  for (const name of [
    'Dell Pro Tower Essential QVT1260 14th Gen Intel Core i5 14500',
    'Intel 12th Gen Core i5-12400F Alder Lake Processor and 500GB SSD',
    'Intel 8th Generation Core i3 8100 Processor (With Full PC)',
    'MSI GF63 Thin 11UC Core i5 RTX 3050',
    'ASUS Vivobook 15 Ryzen 5 7520U',
    'MSI B650M + Ryzen 7 7700 Combo',
    'Creator Productivity Build Ryzen 7 7700',
    'Deepcool AK400 Cooler for Ryzen'
  ]) assert.ok(!/^(amd ryzen|intel core|\w+ (rtx|gtx|rx) \d)/.test(productKey(name)), name);
  /* A card's name searches back to the same key. */
  for (const name of ['Intel Core i5-12400F Processor', 'MSI GeForce RTX 5060 8G Ventus 2X OC', 'AMD Ryzen 7 7800X3D']) {
    const key = productKey(name);
    assert.equal(productKey(displayName(key, [name])), key, name);
  }
});

test('loadPriceIndexFromFile streams large lists past checked maps and rejects truncated JSON', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'daamkhoj-stream-'));
  const file = path.join(dir, 'list.json');
  const missing = await loadPriceIndexFromFile(file, { now: () => NOW });
  assert.equal(missing.size, 0);
  missing.close();

  const checked = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`https://a.bd/no-price-${i}`, '2026-11-21T01:00:00.000Z']));
  const entries = Array.from({ length: 600 }, (_, i) => entry(i % 2 ? 'a.bd' : 'b.bd', `Galaxy A55 5G 8/256GB "${i}"`, 44000 + (i % 500)));
  const raw = {
    updatedAt: '2026-11-21T06:00:00.000Z',
    shops: {
      'a.bd': { crawledAt: '2026-11-21T06:00:00.000Z', stats: { listed: 2000, priced: 300 }, checked, entries: entries.filter(e => e.shop === 'a.bd') },
      'b.bd': { entries: entries.filter(e => e.shop === 'b.bd'), checked: {}, crawledAt: '2026-11-21T06:00:00.000Z' },
      'empty.bd': { entries: null }
    },
    version: 1
  };
  await writeFile(file, JSON.stringify(raw));

  const streamed = await loadPriceIndexFromFile(file, { now: () => NOW });
  const inMemory = createPriceIndex(raw, { now: () => NOW });
  assert.equal(streamed.size, inMemory.size);
  assert.equal(streamed.shops, 3);
  assert.equal(streamed.updatedAt, '2026-11-21T06:00:00.000Z');
  assert.deepEqual(streamed.search('galaxy a55'), inMemory.search('galaxy a55'));
  streamed.close();
  inMemory.close();

  const aborted = await loadPriceIndexFromFile(file, { now: () => NOW, shouldAbort: () => true });
  assert.equal(aborted, null);

  for (const broken of ['{"version":1,"shops":{"a.bd":{"entries":[', '{"version":2,"shops":{}}', '{"version":1}']) {
    await writeFile(file, broken);
    await assert.rejects(loadPriceIndexFromFile(file, { now: () => NOW }), /not a price list/);
  }
});

test('readPage strips a trailing og:site_name suffix from product names', async () => {
  const { cleanProductTitle, readPage } = await import('../server/page-price.mjs');
  const html = `<html><head>
    <title>Sony Alpha A7 IV Mirrorless Camera - The Camera House</title>
    <meta property="og:site_name" content="The Camera House">
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      name: 'Sony Alpha A7 IV Mirrorless Camera - The Camera House',
      offers: { price: 245000, priceCurrency: 'BDT', availability: 'https://schema.org/InStock' }
    })}</script>
  </head><body><h1>Sony Alpha A7 IV Mirrorless Camera - The Camera House</h1></body></html>`;
  const parsed = readPage(html);
  assert.equal(parsed.name, 'Sony Alpha A7 IV Mirrorless Camera');
  assert.equal(parsed.price, 245000);
  assert.equal(cleanProductTitle("Valdus VL40 Pro Women's Smart Watch | TechStudio", 'Tech Studio'), "Valdus VL40 Pro Women's Smart Watch");
  assert.equal(cleanProductTitle('Sony A7 IV - Price in BD - The Camera House', 'The Camera House'), 'Sony A7 IV');
  assert.equal(cleanProductTitle('Sony A7 IV - The Camera House | Price in BD', 'The Camera House'), 'Sony A7 IV');
  assert.equal(cleanProductTitle('Logitech Zone-Vibe', 'Vibe'), 'Logitech Zone-Vibe');
  const apostropheSite = readPage(`<html><head><title>MacBook Air M4 - Ryan's Computers</title>
    <meta property="og:site_name" content="Ryan's Computers">
    <script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name: "MacBook Air M4 - Ryan's Computers", offers: { price: 145000, priceCurrency: 'BDT' } })}</script>
  </head></html>`);
  assert.equal(apostropheSite.name, 'MacBook Air M4');
});

test('home page links 48px-multiple favicons, /favicon.ico, presentation-attribute SVG, and Organization logo + image for Google Search', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const html = await readFile(path.join(root, 'dist', 'index.html'), 'utf8');
  for (const href of ['/favicon.ico', '/assets/favicon-48.png', '/assets/favicon-96.png', '/assets/favicon-192.png', '/assets/favicon-taka.svg', '/assets/apple-touch-icon.png']) {
    assert.ok(html.includes(`href="${href}"`), `missing ${href} link in index.html`);
  }
  const svg = await readFile(path.join(root, 'dist', 'assets', 'favicon-taka.svg'), 'utf8');
  assert.match(svg, /width="48"\s+height="48"/);
  assert.match(svg, /<path class="tag" fill="#10b981"/);
  const meta = await pageMeta(new URL('https://damkhoj.tech/'), { base: 'https://damkhoj.tech', search: async () => null });
  const org = meta.jsonLd['@graph'].find(node => node['@type'] === 'Organization');
  assert.equal(org.logo.url, 'https://damkhoj.tech/assets/logo-512.png');
  assert.equal(org.image, 'https://damkhoj.tech/assets/logo-512.png');
});

test('a shop with no current prices is not listed or counted', async () => {
  const { buildBrowse } = await import('../server/browse.mjs');
  const browse = buildBrowse(() => ({ groups: [] }), { 'a.bd': 3, 'stale.bd': 0, 'b.bd': 7 }, []);
  assert.deepEqual(browse.shops, [{ shop: 'b.bd', prices: 7 }, { shop: 'a.bd', prices: 3 }]);
  assert.equal(browse.prices, 10);
});
