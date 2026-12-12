/* A price in a search: "phones 20000", "samsung under 30k". No network calls. */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createApi } from '../server/api.mjs';
import { readBudget } from '../server/budget.mjs';
import { createPriceIndex } from '../server/price-index.mjs';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const entry = (shop, name, price, extra = {}) => ({ shop, url: `https://${shop}/product/${name.toLowerCase().replace(/\W+/g, '-')}`, name, price, inStock: true, checkedAt: '2026-12-12T03:00:00.000Z', ...extra });
const listOf = (...entries) => {
  const shops = {};
  for (const item of entries) (shops[item.shop] ??= { crawledAt: item.checkedAt, entries: [] }).entries.push(item);
  return { version: 1, shops };
};
const range = query => {
  const budget = readBudget(query);
  return budget && [budget.words, budget.kind, budget.min, budget.max, budget.sure];
};

test('a price is read however it is written, and model numbers stay words', () => {
  assert.deepEqual(range('phones 20000'), ['', 'phones', 18000, 22000, true]);
  assert.deepEqual(range('phones 12,000'), ['', 'phones', 10800, 13200, true]);
  assert.deepEqual(range('samsung under 30k'), ['samsung', null, 0, 30000, true]);
  assert.deepEqual(range('laptop 50,000-70,000'), ['', 'laptops', 50000, 70000, true]);
  assert.deepEqual(range('between 10k and 15k phone'), ['', 'phones', 10000, 15000, true]);
  assert.deepEqual(range('phone less than 15000 tk'), ['', 'phones', 0, 15000, true]);
  assert.deepEqual(range('phones above 1 lakh'), ['', 'phones', 100000, Infinity, true]);
  assert.deepEqual(range('20000 taka er moddhe phone'), ['', 'phones', 0, 20000, true]);
  assert.deepEqual(range('20 হাজার টাকার মধ্যে phone'), ['', 'phones', 0, 20000, true]);
  assert.deepEqual(range('৳500 charger'), ['charger', null, 450, 550, true]);
  /* A bare number beside a name might be the name: only a guess. */
  assert.deepEqual(range('power bank 20000'), ['power bank', null, 18000, 22000, false]);
  for (const query of ['iphone 15', 'galaxy a16', '4k tv', 'intel 14900k', 'under 20000', 'redmi note 14 pro 5g']) {
    assert.equal(readBudget(query), null, query);
  }
});

test('"phones 20000" shows every phone in the range, and nothing that only shares a phone\'s name', () => {
  const index = createPriceIndex(listOf(
    entry('a.bd', 'Samsung Galaxy A16 4G (6/128GB)', 19500),
    entry('b.bd', 'Galaxy A16 4G 6/128GB', 20500),
    entry('a.bd', 'Redmi 15C (8/256GB)', 18700),
    entry('a.bd', 'Galaxy S25 Ultra 12/256GB', 135000),
    entry('b.bd', 'Redmi A5 (4/64GB)', 12999),
    entry('a.bd', 'Xiaomi Redmi G24 23.8 Inch 165Hz Gaming Monitor', 19000),
    entry('b.bd', 'Galaxy A16 Silicone Case', 20000),
    entry('c.bd', 'Honor X6c 6/128GB', 21000),
    /* A typo: this phone costs about ৳60,000 everywhere else. */
    entry('a.bd', 'Galaxy A56 5G 8/256GB', 20000),
    entry('b.bd', 'Galaxy A56 5G 8/256GB', 60000),
    entry('c.bd', 'Galaxy A56 5G 8/256GB', 61000)
  ), { now: () => NOW });
  const answer = index.search('phones 20000');
  const titles = answer.groups.flatMap(group => group.offers.map(offer => offer.title));
  assert.equal(answer.query, 'phones 20000');
  assert.deepEqual(answer.budget, { min: 18000, max: 22000, how: 'around', kind: 'Phones', words: '' });
  assert.deepEqual(new Set(answer.groups.flatMap(group => group.offers.map(offer => offer.product))),
    new Set(['galaxy a16', 'redmi 15c', 'honor x6c']));
  assert.ok(!titles.some(title => /monitor|case|s25|a5 |a56/i.test(title)), titles.join(', '));

  const samsung = index.search('samsung phones 20000');
  assert.deepEqual([...new Set(samsung.groups.flatMap(group => group.offers.map(offer => offer.product)))], ['galaxy a16']);
});

test('a bare number that is part of names stays a size; one no name has is a price', () => {
  const index = createPriceIndex(listOf(
    entry('a.bd', 'Awei P6K 20000mAh Power Bank', 1500),
    entry('b.bd', 'Baseus 10000mAh Power Bank', 1200),
    entry('a.bd', 'Samsung Galaxy A16 4G (6/128GB)', 19500),
    entry('b.bd', 'Samsung 25W Charger', 1500)
  ), { now: () => NOW });
  const bank = index.search('power bank 20000');
  assert.equal(bank.budget, undefined);
  assert.deepEqual(bank.groups.flatMap(group => group.offers.map(offer => offer.price)), [1500]);
  const samsung = index.search('samsung 20000');
  assert.equal(samsung.budget.max, 22000);
  assert.deepEqual(samsung.groups.flatMap(group => group.offers.map(offer => offer.price)), [19500]);
});

test('a price search is answered by the price list alone, with no paid web search', async () => {
  const answer = { query: 'phones 20000', source: 'index', budget: { min: 18000, max: 22000, how: 'around', kind: 'Phones', words: '' }, groups: [] };
  let searched = 0;
  const api = createApi({ liveSearch: { run: async () => { searched++; return { groups: [] }; } }, searchIndex: async () => answer, log: () => {} });
  let body = '';
  await api({ method: 'GET', headers: {}, socket: {} }, { writeHead: () => {}, end: text => { body = text; } }, new URL('http://x/api/search?q=phones+20000'));
  assert.equal(searched, 0);
  assert.deepEqual(JSON.parse(body).budget, answer.budget);
});

test('the Phones shelf keeps phones, not what phone brands also sell', async () => {
  const { CATEGORY_RULES, categoryOf, productKey } = await import('../server/browse.mjs');
  const shelf = name => CATEGORY_RULES[categoryOf(productKey(name), [name])]?.id;
  assert.equal(shelf('Xiaomi Redmi G27 27-Inch 180Hz FHD IPS Gaming Monitor'), 'screens');
  assert.equal(shelf('Samsung Galaxy Watch8 Classic'), 'watches');
  assert.equal(shelf('Huawei FreeBuds 5'), 'audio');
  assert.equal(shelf('Galaxy Buds4 Pro'), 'audio');
  assert.equal(shelf('Tecno Megapad SE'), 'tablets');
  assert.notEqual(shelf('Tecno TCD-C11 USB Male to USB Type-C Male, 1 Meter, White Charging Cable'), 'phones');
  assert.notEqual(shelf('Spigen Galaxy A52 | A52s Case Liquid Crystal'), 'phones');
  assert.notEqual(shelf('Realme DIZO Trimmer Neo for Men'), 'phones');
  assert.equal(shelf('Redmi Note 13 Pro 8GB RAM 256GB ROM 5000mAh Smartphone with Free Back Cover'), 'phones');
  assert.equal(shelf('Samsung Galaxy A16 4G (6/128GB)'), 'phones');
  assert.equal(shelf('Symphony A21'), 'phones');
});
