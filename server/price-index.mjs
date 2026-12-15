/* The saved price list, and the instant search over it. The file holds what the crawler read:

     { version: 1, shops: { "dazzle.com.bd": { crawledAt, stats, entries: [
         { shop, url, name, price, inStock, checkedAt } ] } } }

   with times as ISO strings. Searching it needs no network and no paid request. */

import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdtemp, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { fromBangla } from './bangla.mjs';
import { readBudget } from './budget.mjs';
import { decodeEntities } from './page-price.mjs';
import { cleanQuery, dropSuspiciousPrices, groupOffers, mergeGroups, validQuery } from './live-search.mjs';
import { buildBrowseSteps, CATEGORY_RULES, categoryOf, discoverCategoriesSteps, displayName, productKey, runInSlices, runNow } from './browse.mjs';
import { countSpellings, createSpeller, matchesQuery, mentionsInTokens, queryTokens, requiredWords, variantOf, wordSet } from './matching.mjs';
import { cleanProductTitle, isPlausibleProductPage } from './page-price.mjs';

const EMPTY = { version: 1, shops: {} };

/** The saved list, or an empty one if there is none yet. A damaged file is an error, not empty. */
export async function loadIndexFile(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return structuredClone(EMPTY);
    throw error;
  }
  const data = JSON.parse(text);
  if (data?.version !== 1 || typeof data.shops !== 'object') throw new Error(`${file} is not a price list`);
  return data;
}

/** How new a list is: its last save, or failing that its latest crawl. ISO times sort as text. */
export const listVersion = data => [data?.updatedAt ?? '', ...Object.values(data?.shops ?? {}).map(shop => shop.crawledAt ?? '')]
  .reduce((latest, time) => (time > latest ? time : latest), '');

/** Written beside the real file and then swapped in, so a crash never leaves half a list. */
export async function saveIndexFile(file, data) {
  data.updatedAt = new Date().toISOString();
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(data));
  await rename(temporary, file);
}

/* A list's version, its shape and how it ends, read from its bytes as they pass, without holding
   or parsing the list: at 54 MB a parse costs about 150 MB of heap, and on Render's 252 MB heap
   two of them at once (the server loading its list at start while the pull checked the
   download) ran it out. The times are the only "updatedAt" and "crawledAt" keys in the file. */
function listScanner() {
  const TIME = /"(?:updatedAt|crawledAt)"\s*:\s*"([^"\\]*)"/g;
  let head = '';
  let tail = '';
  let version = '';
  let shops = false;
  return {
    push(chunk) {
      /* A web stream's pieces may be plain byte arrays, whose toString lists numbers. */
      const piece = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('latin1');
      if (head.length < 64) head += piece.slice(0, 64 - head.length);
      const text = tail + piece;
      for (const [, time] of text.matchAll(TIME)) if (time > version) version = time;
      shops ||= /(?<!\\)"shops"\s*:\s*\{/.test(text);
      /* Kept so a key cut between two chunks is still found whole. */
      tail = text.slice(-96);
    },
    result() {
      const isList = /^\s*\{\s*"version"\s*:\s*1\s*[,}]/.test(head) && shops && /\}\s*$/.test(tail);
      return { isList, version };
    }
  };
}

/** How new the list in a file is, as listVersion would say, or null when there is none. */
async function fileVersion(file) {
  const scan = listScanner();
  try {
    for await (const chunk of createReadStream(file)) scan.push(chunk);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  return scan.result().version;
}

/**
 * Fetches a published copy of the list (the one the nightly crawl commits) and saves it over the
 * local file when it is newer, so a server that is never redeployed still gets each night's
 * prices. A download that is not a price list, or not newer, leaves the file alone. Says whether
 * it changed. With `cache` (an object kept between calls), the copy last seen is named by its
 * ETag, so an unchanged list answers "not modified" instead of sending 54 MB again.
 */
export async function pullIndexFile(url, file, { fetchImpl = fetch, timeoutMs = 10 * 60_000, maxBytes = 200_000_000, cache = null } = {}) {
  const headers = cache?.etag ? { 'if-none-match': cache.etag } : {};
  /* At 54 MB, reading the whole answer into memory first took over a minute on Render's small
     share of a CPU, so every pull since 2026-11-24 timed out: it is written to disk as it
     arrives, with ten minutes to finish. The list itself is only parsed when the server loads it. */
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers });
  if (response.status === 304) return false;
  if (!response.ok) throw new Error(`price list download answered ${response.status}`);
  const temporary = `${file}.${process.pid}.pull.tmp`;
  try {
    let bytes = 0;
    const scan = listScanner();
    const counted = async function* (chunks) {
      for await (const chunk of chunks) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw new Error('price list download is too large');
        scan.push(chunk);
        yield chunk;
      }
    };
    await pipeline(Readable.fromWeb(response.body ?? new Response('').body), counted, createWriteStream(temporary));
    const { isList, version: incoming } = scan.result();
    if (!isList) throw new Error('the download is not a price list');
    const etag = response.headers?.get?.('etag') ?? null;
    /* Only ever forward: a cache can hand back yesterday's copy, which must not replace a newer
       list deployed with the site. The local list's version is read from its file once. */
    const current = cache?.version ?? await fileVersion(file);
    if (cache) Object.assign(cache, { etag, version: current });
    if (current !== null && incoming <= current) {
      await unlink(temporary).catch(() => {});
      return false;
    }
    await rename(temporary, file);
    if (cache) cache.version = incoming;
    return true;
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/* Where the list lives while it is searched: a private SQLite database on disk, built from the
   file when it loads and deleted when it closes. On Render's 512 MB plan the list held in memory,
   with the tables that made it fast, used about 100 MB of a 252 MB heap at 109k prices and once
   ran it out. On disk it costs a few MB of cache, however long the list grows. */
const PRAGMAS = `
  PRAGMA journal_mode = OFF;
  PRAGMA synchronous = OFF;
  PRAGMA temp_store = FILE;
  PRAGMA cache_size = -8000;`;
const SCHEMA = `${PRAGMAS}
  CREATE TABLE entries (
    id INTEGER PRIMARY KEY, shop TEXT, url TEXT, name TEXT, price REAL, in_stock INTEGER,
    checked_at TEXT, checked_ms REAL, image TEXT, pkey TEXT);
  -- Every word of a listing's name and address; in_name marks the name's own.
  CREATE TABLE words (word TEXT, id INTEGER, in_name INTEGER, PRIMARY KEY (word, id)) WITHOUT ROWID;
  -- How many listings' names use each word.
  CREATE TABLE word_counts (word TEXT PRIMARY KEY, n INTEGER) WITHOUT ROWID;
  -- Products for suggestions, id in the order they are offered: most shops first.
  CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, words TEXT, shops INTEGER);
  CREATE TABLE product_words (word TEXT, pid INTEGER, PRIMARY KEY (word, pid)) WITHOUT ROWID;
  -- Built as rows arrive, never in one long step at the end: that froze the site for seconds.
  CREATE INDEX entries_by_url ON entries (url);
  CREATE INDEX entries_by_key ON entries (pkey);
  CREATE INDEX entries_by_price ON entries (price);`;

const ANSWER_TTL_MS = 5 * 60 * 1000;
/* About 60 × 150 KB at most, for the broadest answers. */
const MAX_ANSWERS = 60;

/* Above every character, so `word >= start AND word < start || END` is "starts with". */
const END = String.fromCodePoint(0x10ffff);

const rowToEntry = row => ({
  shop: row.shop,
  url: row.url,
  name: row.name,
  price: row.price,
  inStock: row.in_stock === null ? null : row.in_stock === 1,
  checkedAt: row.checked_at,
  ...(row.image && { image: row.image })
});

/**
 * Instant search over a loaded list. Prices older than `maxAgeMs` are left out rather than
 * shown as current, and at most `maxOffers` are returned, cheapest first within each version.
 */
/* Words that say what kind of thing a search is for: an accessory or part, not the product it
   fits. The closest search never leaves them out. */
const KIND_WORDS = new Set([
  'battery', 'batteries', 'charger', 'charging', 'adapter', 'cable', 'case', 'cover', 'protector', 'glass',
  'strap', 'band', 'pouch', 'skin', 'sleeve', 'film', 'lens', 'propeller', 'propellers', 'controller',
  'remote', 'filter', 'filters', 'gimbal', 'mount', 'stand', 'holder', 'dock', 'hub', 'bag', 'replacement', 'parts'
]);

/* `databaseFile` keeps the database in a named file, with what the speller learned, so a later
   start can open it (prepareIndex); without one it is private and goes when it closes. */
function createDatabaseBuilder({ loadedAt, maxAgeMs, databaseFile = '' }) {
  const built = new DatabaseSync(databaseFile);
  built.exec(SCHEMA);
  const addEntry = built.prepare(`INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const addWord = built.prepare(`INSERT INTO words VALUES (?, ?, ?)`);
  const products = new Map();
  const counts = new Map();
  const spellings = new Map();
  let nextId = 0;
  built.exec('BEGIN');

  return {
    add(entry) {
      if (!entry || typeof entry !== 'object') return false;
      if (loadedAt - Date.parse(entry.checkedAt) > maxAgeMs || !isPlausibleProductPage(entry.url, entry.name)) return false;
      const id = nextId++;
      /* Lists crawled before names were fully decoded still hold "&quot;" and "&#x2122;". */
      const name = cleanProductTitle(decodeEntities(String(entry.name ?? '')));
      const key = productKey(name);
      addEntry.run(id, entry.shop ?? null, entry.url ?? null, name, entry.price ?? null,
        typeof entry.inStock === 'boolean' ? Number(entry.inStock) : null, entry.checkedAt ?? null,
        Date.parse(entry.checkedAt) || null, entry.image || null, key);
      const inName = wordSet(name);
      const all = wordSet(`${name} ${entry.url}`);
      for (const word of inName) all.add(word);
      for (const word of all) addWord.run(word, id, inName.has(word) ? 1 : 0);
      for (const word of inName) counts.set(word, (counts.get(word) ?? 0) + 1);
      countSpellings(name, spellings);
      if (key.length >= 3) {
        const product = products.get(key) ?? { key, names: [], shops: new Set(), count: 0 };
        if (product.names.length < 3) product.names.push(name);
        product.shops.add(entry.shop);
        product.count++;
        products.set(key, product);
      }
      return true;
    },
    size: () => nextId,
    *finish() {
      const ranked = [...products.values()].sort((a, b) => b.shops.size - a.shops.size || b.count - a.count);
      products.clear();
      const addProduct = built.prepare(`INSERT INTO products VALUES (?, ?, ?, ?)`);
      const addProductWord = built.prepare(`INSERT INTO product_words VALUES (?, ?)`);
      for (let pid = 0; pid < ranked.length; pid++) {
        const { key, names, shops } = ranked[pid];
        addProduct.run(pid, displayName(key, names), key, shops.size);
        for (const word of new Set(key.split(' '))) addProductWord.run(word, pid);
        if (pid % 1000 === 999) yield;
      }
      ranked.length = 0;
      const addCount = built.prepare('INSERT INTO word_counts VALUES (?, ?)');
      let step = 0;
      for (const [word, n] of counts) {
        addCount.run(word, n);
        if (++step % 2000 === 0) yield;
      }
      counts.clear();
      if (databaseFile) {
        built.exec('CREATE TABLE spellings (id INTEGER PRIMARY KEY, word TEXT, n INTEGER); CREATE TABLE prepared (value TEXT)');
        const addSpelling = built.prepare('INSERT INTO spellings (word, n) VALUES (?, ?)');
        for (const [word, n] of spellings) {
          addSpelling.run(word, n);
          if (++step % 2000 === 0) yield;
        }
      }
      built.exec('COMMIT');
      yield;
      const builtSpeller = createSpeller([], spellings);
      return { db: built, speller: builtSpeller };
    },
    abort() {
      if (built.isOpen) built.close();
    }
  };
}

export function createPriceIndex(input, { now = Date.now, maxAgeMs = 7 * 24 * 60 * 60 * 1000, maxOffers = 300, prebuilt = null } = {}) {
  const shopNames = prebuilt?.shopNames ?? Object.keys(input?.shops ?? {});
  const updatedAt = prebuilt ? prebuilt.updatedAt : (input?.updatedAt ?? null);
  /* Prices too old to show are not kept at all: the file keeps them for the crawl. */
  const loadedAt = now();
  let source = prebuilt ? null : Object.values(input?.shops ?? {}).flatMap(shop => shop.entries ?? [])
    .filter(entry => !(loadedAt - Date.parse(entry.checkedAt) > maxAgeMs) && isPlausibleProductPage(entry.url, entry.name));
  const size = prebuilt ? prebuilt.size : source.length;

  let db = prebuilt?.db ?? null;
  /* Learned from the names while the database is built. */
  let speller = prebuilt?.speller ?? null;
  let shelves = prebuilt?.shelves ?? null;
  let shelvedAt = prebuilt?.shelvedAt ?? -Infinity;
  let rebuilding = null;
  /* Set when a re-check changed a price, so the shelves catch up within minutes, not an hour. */
  let shelvesStale = false;

  /* A job done one step at a time: the warm-up after loading advances it a slice at a time, and a
     request that needs it sooner finishes that same job. */
  function stepwise(build) {
    let steps = null;
    let done = false;
    let value = null;
    const advance = () => {
      steps ??= build();
      const next = steps.next();
      if (next.done) { done = true; value = next.value; steps = null; }
    };
    return {
      get() { while (!done) advance(); return value; },
      *warm() { while (!done) { advance(); yield; } }
    };
  }

  /* The database, filled a few hundred listings per step. The listings are then let go: from
     here on they are read from disk. */
  const database = stepwise(function* () {
    const builder = createDatabaseBuilder({ loadedAt, maxAgeMs });
    for (let i = 0; i < source.length; i++) {
      builder.add(source[i]);
      if (i % 250 === 249) yield;
    }
    source = null;
    const finished = yield* builder.finish();
    speller = finished.speller;
    return finished.db;
  });
  const ready = () => (db ??= database.get());

  /* Recent answers. A broad search ("samsung", "15") checks over a thousand listings, which took
     0.5–1 s on Render's small share of a CPU; many shoppers type the same ones. Kept a few
     minutes, and dropped as soon as a price they show is read again. */
  const answers = new Map();

  /* Statements are prepared once per shape: a search with three words has its own. */
  const statements = new Map();
  const statement = sql => {
    let prepared = statements.get(sql);
    if (!prepared) {
      prepared = ready().prepare(sql);
      statements.set(sql, prepared);
    }
    return prepared;
  };
  /* The listings holding every one of these words, as SQL and its values. */
  const holdingAll = words => [words.map(() => 'SELECT id FROM words WHERE word = ?').join(' INTERSECT '), words];

  const candidates = (query, oldest) => {
    const required = [...new Set(requiredWords(query))];
    if (required.length) {
      const [ids, values] = holdingAll(required);
      return statement(`SELECT * FROM entries WHERE id IN (${ids}) AND checked_ms >= ? ORDER BY id`).all(...values, oldest);
    }
    /* Only numbers and sizes ("256gb", "65w", "15"). Nearly every name has a "1" in it, so
       filtering names by their digits read most of the list ("1tb" took ~1.8 s on Render).
       Instead, each word is looked up the ways matchesQuery can find it, and only listings
       holding every word are read:
       - the word itself, or the word with a unit after it ("65" → "65w"): a word that starts with it;
       - a model code shops write apart ("f91w" as "F-91W"): a word that is its start, followed by
         a word that starts what is left. */
    const parts = [];
    const values = [];
    for (const token of [...new Set(queryTokens(query))]) {
      const ways = ['SELECT id FROM words WHERE word >= ? AND word < ?'];
      values.push(token, token + END);
      if (/\p{L}/u.test(token) && /\d/.test(token) && token.length >= 4) {
        for (let cut = 1; cut < token.length; cut++) {
          const rest = token.slice(cut);
          const starts = Array.from(rest, (_, i) => rest.slice(0, i + 1));
          ways.push(`SELECT id FROM (SELECT id FROM words WHERE word = ?
            INTERSECT SELECT id FROM words WHERE word IN (${starts.map(() => '?').join(', ')}))`);
          values.push(token.slice(0, cut), ...starts);
        }
      }
      parts.push(`SELECT id FROM (${ways.join(' UNION ')})`);
    }
    return statement(`SELECT * FROM entries WHERE id IN (${parts.join(' INTERSECT ')}) AND checked_ms >= ? ORDER BY id`)
      .all(...values, oldest);
  };

  /** Prices whose names hold every word of the query, freshest list only. */
  function searchExactly(rawQuery, range = null) {
    const query = validQuery(rawQuery);
    const matched = candidates(query, now() - maxAgeMs)
      .filter(row => matchesQuery(row.name, query))
      .map(rowToEntry);

    const offers = matched.map(entry => ({
      shop: entry.shop,
      url: entry.url,
      title: entry.name,
      price: entry.price,
      inStock: entry.inStock,
      checkedAt: entry.checkedAt,
      image: entry.image,
      variant: variantOf(entry.name, query)
    }));
    const { kept, dropped } = dropSuspiciousPrices(offers);
    /* A price search's range comes after the typo check, which needs all of a product's prices. */
    const shown = kept.filter(offer => !range || (offer.price >= range.min && offer.price <= range.max))
      .sort((a, b) => a.price - b.price).slice(0, maxOffers);
    const groups = groupOffers(shown);
    const listed = groups.flatMap(group => group.offers);
    const newest = listed.reduce((latest, offer) => (offer.checkedAt > latest ? offer.checkedAt : latest), '');

    return {
      query,
      source: 'index',
      checkedAt: newest || new Date(now()).toISOString(),
      cached: true,
      found: matched.length,
      priced: listed.length,
      skipped: { notShop: 0, blocked: 0, noPrice: dropped, otherProduct: 0, failed: 0 },
      groups
    };
  }

  /* How many product names use a word, for telling known words from slips. */
  const countOf = word => statement('SELECT n FROM word_counts WHERE word = ?').get(word)?.n ?? 0;

  /** Words shops write both joined and apart, written the other way: "powerbank" → "power bank",
      "ear buds" → "earbuds". Only words the list's names use count. */
  function respace(query) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const out = [];
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      const next = words[i + 1];
      if (next && countOf(word + next) >= 2) {
        out.push(word + next);
        i++;
        continue;
      }
      let best = null;
      /* Tried even when the joined word is known: this runs only when the search found nothing,
         and one shop's "Powerbank" is another's "Power Bank". */
      if (word.length >= 6 && /^\p{L}+$/u.test(word)) {
        for (let cut = 3; cut <= word.length - 3; cut++) {
          const score = Math.min(countOf(word.slice(0, cut)), countOf(word.slice(cut)));
          if (score >= 2 && score >= countOf(word) && (!best || score > best.score)) {
            best = { score, words: [word.slice(0, cut), word.slice(cut)] };
          }
        }
      }
      out.push(...(best?.words ?? [word]));
    }
    return out.join(' ');
  }

  /* A search that finds nothing is tried again with words joined or split the way the list's
     names write them, then with its spelling corrected, and says so. A search that finds
     something is never "corrected", though compound variants ("powerbank" / "power bank") merge. */
  function searchCorrecting(rawQuery, range = null) {
    const answer = searchExactly(rawQuery, range);
    const respaced = respace(answer.query);
    if (respaced !== answer.query.toLowerCase()) {
      const retried = searchExactly(respaced, range);
      if (!answer.found && retried.found) return { ...retried, correctedFrom: answer.query };
      if (answer.found && retried.found) {
        const groups = mergeGroups(answer.groups, retried.groups);
        const listed = groups.flatMap(group => group.offers);
        return { ...answer, found: answer.found + retried.found, priced: listed.length, groups };
      }
    }
    if (answer.found) return answer;
    const corrected = speller(answer.query);
    if (corrected.toLowerCase() === answer.query.toLowerCase()) return answer;
    const retried = searchExactly(corrected, range);
    return retried.found ? { ...retried, correctedFrom: answer.query } : answer;
  }

  /* When nothing matches, the closest thing the list has: the search with one word left out,
     keeping the narrowest that still finds something ("apple smartwatch" → "apple watch", not
     every smart watch). The answer says it is a broader search, so the page can say so while the
     web search looks for the real thing. */
  function searchClosest(rawQuery) {
    const answer = searchCorrecting(rawQuery);
    if (answer.found) return answer;
    /* Spelling fixed first, so "battary" is known as "battery" below. */
    const words = respace(speller(answer.query)).split(/\s+/);
    if (words.length < 2) return answer;
    const pickBest = indices => {
      let best = null;
      for (const skip of indices) {
        let broader;
        try {
          broader = searchCorrecting(words.filter((_, i) => i !== skip).join(' '));
        } catch {
          continue;
        }
        if (broader.found && (!best || broader.found < best.found)) best = broader;
      }
      return best;
    };
    /* A word naming what kind of thing it is stays: without it "dji mini 5 pro battery" showed
       the ৳1,24,990 drone. Nothing found is better; the web search looks for the battery. */
    const all = words.map((_, i) => i).filter(i => !KIND_WORDS.has(words[i].toLowerCase()));
    const sizes = all.filter(i => /^\d+(?:\.\d+)?(?:gb|tb|mah|w|mm|inch)$/i.test(words[i]));
    const rest = all.filter(i => i > 0 && !sizes.includes(i));
    const best = (sizes.length && pickBest(sizes)) || (rest.length && pickBest(rest)) || (all.includes(0) && pickBest([0]));
    return best ? { ...best, broadenedFrom: answer.query } : answer;
  }

  /* A search with a price in it ("phones 20000", "samsung under 30k"): only products in that
     range. A kind of product its names don't say ("phones") is read off the home page's shelf of
     that kind, every product on it; other words are searched as usual, then kept to the range.
     The answer keeps the search as typed and says the range, so the page can say so. */
  /* Which shelf a product is on, by its key and a few of its names, remembered per key. */
  const kinds = new Map();
  const kindOf = (key, names) => {
    if (!kinds.has(key)) kinds.set(key, CATEGORY_RULES[categoryOf(key, names)]?.id ?? null);
    return kinds.get(key);
  };

  /* A search with a price in it ("phones 20000", "samsung under 30k"): only products in that
     range. A kind of product its names don't say ("phones") is told by the home page's shelf
     rules, over every listing in the range; other words are searched as usual. Each product's
     typo check sees all its prices before the range is applied. The answer keeps the search as
     typed and says the range, so the page can say so. */
  function searchBudget(rawQuery, budget) {
    const query = validQuery(rawQuery);
    const range = { min: budget.min, max: Number.isFinite(budget.max) ? budget.max : Number.MAX_SAFE_INTEGER };
    const fresh = now() - maxAgeMs;
    let groups;
    let found;
    let dropped;
    if (budget.words) {
      const answer = searchCorrecting(budget.words, range);
      const offers = answer.groups.flatMap(group => group.offers)
        .filter(offer => !budget.kind || kindOf(offer.product ?? productKey(offer.title), [offer.title]) === budget.kind);
      found = offers.length;
      dropped = answer.skipped?.noPrice ?? 0;
      groups = groupOffers(offers.map(offer => ({ ...offer, variant: variantOf(offer.title, budget.words) })));
    } else {
      const names = new Map();
      for (const row of statement('SELECT pkey, name FROM entries WHERE price >= ? AND price <= ? AND checked_ms >= ?').all(range.min, range.max, fresh)) {
        if (row.pkey.length < 3) continue;
        const list = names.get(row.pkey) ?? [];
        if (list.length < 3) list.push(row.name);
        names.set(row.pkey, list);
      }
      const bucket = statement('SELECT * FROM entries WHERE pkey = ? AND checked_ms >= ? ORDER BY id');
      /* The shelf's own words first: most of the list can't be on it, and the full rules are slower. */
      const rule = CATEGORY_RULES.find(one => one.id === budget.kind);
      const offers = [];
      for (const [key, some] of names) {
        if (!rule.test.test(key) && !rule.test.test(some.join(' ').toLowerCase())) continue;
        if (kindOf(key, some) !== budget.kind) continue;
        for (const entry of bucket.all(key, fresh).map(rowToEntry)) {
          offers.push({
            shop: entry.shop, url: entry.url, title: entry.name, price: entry.price, inStock: entry.inStock,
            checkedAt: entry.checkedAt, image: entry.image, product: key, variant: variantOf(entry.name, key)
          });
        }
      }
      const checked = dropSuspiciousPrices(offers);
      const fits = checked.kept.filter(offer => offer.price >= range.min && offer.price <= range.max);
      found = fits.length;
      dropped = checked.dropped;
      groups = groupOffers(fits.sort((a, b) => a.price - b.price).slice(0, maxOffers));
    }
    const listed = groups.flatMap(group => group.offers);
    const newest = listed.reduce((latest, offer) => (offer.checkedAt > latest ? offer.checkedAt : latest), '');
    return {
      query,
      source: 'index',
      checkedAt: newest || new Date(now()).toISOString(),
      cached: true,
      found,
      priced: listed.length,
      skipped: { notShop: 0, blocked: 0, noPrice: dropped, otherProduct: 0, failed: 0 },
      budget: {
        min: range.min, max: Number.isFinite(budget.max) ? budget.max : null, how: budget.how,
        kind: budget.kindLabel, words: budget.words
      },
      groups
    };
  }

  /** The commonest word that starts with `start` (itself included) among the listings holding
      every word in `before`: "a1" after "galaxy" is "a16", while "ip" alone is "iphone". */
  function completeWord(start, before) {
    const range = [start, start + END];
    let counts = null;
    if (before.length) {
      const [ids, values] = holdingAll([...new Set(before)]);
      /* A pool with no listings falls back to the whole list. */
      if (statement(`SELECT 1 FROM (${ids}) LIMIT 1`).get(...values)) {
        counts = statement(`SELECT word, count(*) AS n FROM words WHERE in_name = 1 AND word >= ? AND word < ?
          AND id IN (${ids}) GROUP BY word`).all(...range, ...values);
      }
    }
    counts ??= statement('SELECT word, n FROM word_counts WHERE word >= ? AND word < ?').all(...range);
    let best = start;
    let bestCount = 0;
    for (const { word, n } of counts) {
      if (before.includes(word)) continue;
      if (n > bestCount || (n === bestCount && word.length < best.length)) { best = word; bestCount = n; }
    }
    return best;
  }

  /* Up to six products for the list under the box, most widely sold first: each holds every
     finished word, and a word that starts with the one still being typed. */
  function suggest(typed) {
    const typedWords = String(typed).toLowerCase().split(/[^\p{L}\p{N}+]+/u).filter(Boolean);
    if (!typedWords.length) return [];
    const last = typedWords.pop();
    const finished = [...new Set(typedWords)];
    const each = finished.map(() => ' AND id IN (SELECT pid FROM product_words WHERE word = ?)').join('');
    return statement(`SELECT name, words, shops FROM products
      WHERE id IN (SELECT pid FROM product_words WHERE word >= ? AND word < ?)${each} ORDER BY id LIMIT 6`)
      .all(last, last + END, ...finished)
      .map(row => ({ name: row.name, words: row.words.split(' '), shops: row.shops }));
  }

  /* While a word is still being typed, it is completed to the commonest word that starts that
     way ("iph" → "iphone", "galaxy a1" → "galaxy a16"), and the answer says what was typed. */
  function searchAsTyped(rawQuery, closest) {
    const fallback = closest ? searchClosest : searchCorrecting;
    const typed = String(rawQuery ?? '').trim();
    const words = typed.split(/\s+/);
    const last = words.at(-1).toLowerCase();
    const before = [...wordSet(words.slice(0, -1).join(' '))];
    const suggested = suggest(typed);
    /* Completions to try, best first: the word the top suggestion uses, so the results agree
       with the list under the box, then the commonest word that starts that way. The first that
       finds prices wins; if none does, the search runs as typed. */
    const suggestions = suggested.map(({ name, shops }) => ({ name, shops }));
    if (!/^[\p{L}\p{N}]+$/u.test(last) || (last.length < 2 && !before.length)) return { ...fallback(typed), suggestions };
    /* A last word the list knows in full ("5600", "pro") is what the shopper meant: when it finds
       prices as typed, it is not stretched into a longer word ("5600" → "5600gt", another CPU). */
    if (last.length >= 3 && countOf(last) >= 2) {
      const asTyped = searchCorrecting(typed);
      if (asTyped.found) return { ...asTyped, suggestions };
    }
    const options = [
      suggested[0]?.words.find(word => word.startsWith(last) && !before.includes(word)),
      completeWord(last, before)
    ].filter((word, i, all) => word && word !== last && all.indexOf(word) === i);
    for (const word of options) {
      const completed = [...words.slice(0, -1), word].join(' ');
      const answer = searchCorrecting(completed);
      if (answer.found) return { ...answer, completedFrom: typed, suggestions };
    }
    return { ...fallback(typed), suggestions };
  }

  /* Prices re-read from the shops' pages, written to the list until the next one loads. */
  function update(fresh) {
    const find = statement('SELECT id, price, in_stock, image FROM entries WHERE url = ? ORDER BY id DESC LIMIT 1');
    const write = statement(`UPDATE entries SET price = ?, in_stock = ?, checked_at = ?, checked_ms = ?,
      image = coalesce(nullif(image, ''), ?) WHERE id = ?`);
    const markOut = statement('UPDATE entries SET in_stock = 0, checked_at = ?, checked_ms = ? WHERE id = ?');
    const remove = statement('DELETE FROM entries WHERE id = ?');
    let changed = 0;
    let pictured = 0;
    const written = new Set();
    db.exec('BEGIN');
    try {
      for (const item of fresh) {
        const row = item?.url ? find.get(item.url) : undefined;
        if (!row) continue;
        if (item.gone) {
          remove.run(row.id);
          changed++;
          written.add(item.url);
          continue;
        }
        if (item.outOfStock) {
          if (row.in_stock !== 0) changed++;
          markOut.run(item.checkedAt, Date.parse(item.checkedAt) || null, row.id);
          written.add(item.url);
          continue;
        }
        if (!(item.price > 0)) continue;
        const inStock = typeof item.inStock === 'boolean' ? Number(item.inStock) : null;
        if (row.price !== item.price || row.in_stock !== inStock) changed++;
        if (item.image && !row.image) pictured++;
        write.run(item.price, inStock, item.checkedAt, Date.parse(item.checkedAt) || null, item.image || null, row.id);
        written.add(item.url);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (changed || pictured) shelvesStale = true;
    /* An answer that shows a page just read again is worked out afresh next time. */
    if (written.size) {
      for (const [key, saved] of answers) {
        if ([...written].some(url => saved.urls.has(url))) answers.delete(key);
      }
    }
    return changed;
  }

  const index = {
    size,
    shops: shopNames.length,
    /** When the list was saved, for a health check to see how old the prices are. */
    updatedAt,
    describe: () => ({ size, shopNames, updatedAt }),

    /** `partial` while the last word may still be half typed; `closest` to fall back to a broader
        search rather than nothing, for a shopper (never for merging with a web search). */
    search: (rawQuery, { partial = false, closest = false } = {}) => {
      /* A search typed in Bangla runs in the shops' English and says what it was read as, the way
         a spelling correction does: "আইফোন ১৫" → "iphone 15". */
      const typed = cleanQuery(rawQuery);
      const key = `${partial ? 'p' : '-'}${closest ? 'c' : '-'}${typed}`;
      const saved = answers.get(key);
      if (saved && now() - saved.at < ANSWER_TTL_MS) {
        answers.delete(key);
        answers.set(key, saved);
        return saved.answer;
      }
      const query = fromBangla(typed, { partial });
      ready();
      /* A price that might be part of a name ("power bank 20000" is 20000mAh) only counts when
         the words as typed find nothing. */
      const budget = readBudget(query);
      let answer;
      if (budget && (budget.sure || !searchCorrecting(query).found)) answer = searchBudget(typed, budget);
      else {
        const found = partial ? searchAsTyped(query, closest) : closest ? searchClosest(query) : searchCorrecting(query);
        answer = query === typed ? found : { ...found, correctedFrom: typed };
      }
      answers.delete(key);
      if (answers.size >= MAX_ANSWERS) answers.delete(answers.keys().next().value);
      answers.set(key, { at: now(), answer, urls: new Set(answer.groups.flatMap(group => group.offers.map(offer => offer.url))) });
      return answer;
    },
    update: fresh => {
      ready();
      return update(fresh);
    },

    /** Builds the shelves again at the next ask, as after a batch of photos arrives. */
    reshelve() {
      shelves = null;
      shelvedAt = now();
      shelvesStale = false;
    },

    /** The home page's shelves. Rebuilt hourly: the list doesn't change, but prices age out of it,
        and a card must never offer a price its own search would leave out. Built here at once,
        for tests and tools; a server uses browseSoon, which never makes a request wait. */
    browse() {
      if (shelvesDue()) shelves = null;
      if (!shelves) {
        shelvedAt = now();
        shelvesStale = false;
        shelves = runNow(shelfSteps());
      }
      return shelves;
    },

    /** The shelves as they are, rebuilding in the background when due; waits only if there are none yet. */
    browseSoon() {
      if (!shelves) return index.rebuildShelves();
      if (shelvesDue()) index.rebuildShelves().catch(() => {});
      return Promise.resolve(shelves);
    },

    /** Builds the shelves a few milliseconds at a time; the old ones are served until it is done. */
    rebuildShelves() {
      if (!rebuilding) {
        shelvedAt = now();
        shelvesStale = false;
        rebuilding = runInSlices(shelfSteps())
          .then(built => (shelves = built))
          .finally(() => { rebuilding = null; });
      }
      return rebuilding;
    },

    /** The last list's shelves, shown while this list's are built, so the home page never goes blank. */
    adoptShelves(previous) {
      const theirs = previous?.currentShelves?.();
      if (!shelves && theirs) {
        shelves = theirs;
        shelvedAt = -Infinity;
      }
    },

    currentShelves: () => shelves,

    /** Whether there are shelves that aren't due to be built again. */
    shelvesReady: () => Boolean(shelves) && !shelvesDue(),

    /** Listings whose names or addresses hold every one of `words` and that aren't out of stock,
        cheapest first: the build advisor's candidates (server/advisor.mjs). */
    listingsWith(words, limit = 600) {
      const [sql, values] = holdingAll(words);
      return statement(`SELECT shop, url, name, price, in_stock AS inStock, image, pkey AS product, checked_at AS checkedAt
        FROM entries WHERE id IN (${sql}) AND price > 0 AND (in_stock IS NULL OR in_stock = 1) ORDER BY price LIMIT ${Number(limit) || 600}`)
        .all(...values)
        .map(row => ({ ...row, inStock: row.inStock === null ? null : row.inStock === 1 }));
    },

    /** Builds the database in slices so the first visitor never waits. */
    warm() {
      if (db) return Promise.resolve();
      return runInSlices((function* () {
        yield* database.warm();
        ready();
      })());
    },

    /** Lets the database and cached answers go, deleting its file. */
    close() {
      statements.clear();
      answers.clear();
      kinds.clear();
      shelves = null;
      speller = null;
      if (db?.isOpen) db.close();
      db = null;
      void prebuilt?.discard?.();
    }
  };

  function shelvesDue() {
    return now() - shelvedAt >= 60 * 60 * 1000 || (shelvesStale && now() - shelvedAt >= 5 * 60 * 1000);
  }

  function* shelfSteps() {
    ready();
    const fresh = now() - maxAgeMs;
    const counts = Object.fromEntries(shopNames.map(shop => [shop, 0]));
    for (const { shop, n } of statement('SELECT shop, count(*) AS n FROM entries WHERE checked_ms >= ? GROUP BY shop').all(fresh)) {
      if (shop in counts) counts[shop] = n;
    }
    /* A page of listings at a time, so the list is never all in memory at once. */
    const page = statement('SELECT id, shop, name, pkey FROM entries WHERE id > ? AND checked_ms >= ? ORDER BY id LIMIT 2000');
    const freshEntries = (function* () {
      for (let after = -1; ;) {
        const rows = page.all(after, fresh);
        if (!rows.length) return;
        yield* rows;
        after = rows.at(-1).id;
      }
    })();
    const categories = yield* discoverCategoriesSteps(freshEntries);
    /* Shelf cards filter offers down to `offer.product === productKey(name)`, so only that key's
       own listings are read. */
    const bucket = statement('SELECT * FROM entries WHERE pkey = ? AND checked_ms >= ? ORDER BY id');
    const searchBucket = rawQuery => {
      const query = validQuery(rawQuery);
      const key = productKey(query);
      const rows = key.split(' ').length < 2 || key.length < 5 ? [] : bucket.all(key, fresh);
      const matched = rows.filter(row => matchesQuery(row.name, query)).map(rowToEntry);
      const offers = matched.map(entry => ({
        shop: entry.shop,
        url: entry.url,
        title: entry.name,
        price: entry.price,
        inStock: entry.inStock,
        checkedAt: entry.checkedAt,
        image: entry.image,
        variant: variantOf(entry.name, query)
      }));
      const { kept } = dropSuspiciousPrices(offers);
      const shown = kept.sort((a, b) => a.price - b.price).slice(0, maxOffers);
      return { query, groups: groupOffers(shown) };
    };
    return yield* buildBrowseSteps(searchBucket, counts, categories);
  }
  return index;
}

const ABORTED = Symbol('aborted');
const isWs = code => code === 32 || code === 10 || code === 13 || code === 9;

/**
 * Streams a price-list JSON file directly without holding the whole file or its `checked` maps in
 * memory: parsing a 63+ MB price list with JSON.parse spiked V8's heap above 215 MB (near Render's
 * 252 MB free-plan cap), whereas streaming each entry straight into SQLite keeps peak heap low
 * however many shops and products are added.
 */
async function streamIndexFile(file, { onEntry, shouldAbort = null }) {
  const stream = createReadStream(file, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const iter = stream[Symbol.asyncIterator]();
  let buf = '';
  let pos = 0;
  const bad = () => { throw new Error(`${file} is not a price list`); };

  async function pull(keepFrom = pos) {
    if (shouldAbort?.()) throw ABORTED;
    if (keepFrom > 0) {
      buf = buf.slice(keepFrom);
      pos -= keepFrom;
    }
    const next = await iter.next();
    if (next.done) return false;
    buf += next.value;
    return true;
  }

  function tryWs() {
    while (pos < buf.length && isWs(buf.charCodeAt(pos))) pos++;
    return pos < buf.length ? buf.charCodeAt(pos) : -1;
  }

  async function ws() {
    for (;;) {
      const c = tryWs();
      if (c !== -1) return c;
      if (!(await pull(pos))) return -1;
    }
  }

  async function skipString() {
    pos++;
    let esc = false;
    for (;;) {
      while (pos < buf.length) {
        const c = buf.charCodeAt(pos++);
        if (esc) { esc = false; continue; }
        if (c === 92) { esc = true; continue; }
        if (c === 34) return;
        if (c < 32) bad();
      }
      if (!(await pull(pos))) bad();
    }
  }

  async function readString() {
    if ((tryWs() !== -1 ? buf.charCodeAt(pos) : await ws()) !== 34) bad();
    if (pos > 16_384) { buf = buf.slice(pos); pos = 0; }
    let start = pos;
    let scan = pos + 1;
    let esc = false;
    for (;;) {
      while (scan < buf.length) {
        const c = buf.charCodeAt(scan++);
        if (esc) { esc = false; continue; }
        if (c === 92) { esc = true; continue; }
        if (c === 34) {
          const raw = buf.slice(start, scan);
          pos = scan;
          try { return JSON.parse(raw); } catch { bad(); }
        }
        if (c < 32) bad();
      }
      if (start > 0) {
        buf = buf.slice(start);
        scan -= start;
        pos = 0;
        start = 0;
      }
      if (buf.length > 2_000_000 || !(await pull(0))) bad();
    }
  }

  async function readPrimitive() {
    if ((tryWs() !== -1 ? buf.charCodeAt(pos) : await ws()) === -1) bad();
    if (pos > 16_384) { buf = buf.slice(pos); pos = 0; }
    for (;;) {
      let end = pos;
      while (end < buf.length) {
        const c = buf.charCodeAt(end);
        if (isWs(c) || c === 44 || c === 125 || c === 93) {
          if (end === pos) bad();
          const raw = buf.slice(pos, end);
          pos = end;
          try { return JSON.parse(raw); } catch { bad(); }
        }
        end++;
      }
      if (buf.length - pos > 128) bad();
      if (!(await pull(pos))) {
        if (buf.length === pos) bad();
        const raw = buf.slice(pos);
        pos = buf.length;
        try { return JSON.parse(raw); } catch { bad(); }
      }
    }
  }

  async function skipValue() {
    const stack = ['VAL'];
    while (stack.length) {
      if (stack.length > 128) bad();
      const state = stack.pop();
      const c = tryWs() !== -1 ? buf.charCodeAt(pos) : await ws();
      if (c === -1) bad();
      if (state === 'VAL') {
        if (c === 34) await skipString();
        else if (c === 123) { pos++; stack.push('OBJ_FIRST'); }
        else if (c === 91) { pos++; stack.push('ARR_FIRST'); }
        else await readPrimitive();
      } else if (state === 'OBJ_FIRST') {
        if (c === 125) { pos++; continue; }
        if (c !== 34) bad();
        await skipString();
        if ((tryWs() !== -1 ? buf.charCodeAt(pos) : await ws()) !== 58) bad();
        pos++;
        stack.push('OBJ_AFTER', 'VAL');
      } else if (state === 'OBJ_AFTER') {
        if (c === 125) { pos++; continue; }
        if (c !== 44) bad();
        pos++;
        if ((tryWs() !== -1 ? buf.charCodeAt(pos) : await ws()) !== 34) bad();
        await skipString();
        if ((tryWs() !== -1 ? buf.charCodeAt(pos) : await ws()) !== 58) bad();
        pos++;
        stack.push('OBJ_AFTER', 'VAL');
      } else if (state === 'ARR_FIRST') {
        if (c === 93) { pos++; continue; }
        stack.push('ARR_AFTER', 'VAL');
      } else if (state === 'ARR_AFTER') {
        if (c === 93) { pos++; continue; }
        if (c !== 44) bad();
        pos++;
        stack.push('ARR_AFTER', 'VAL');
      }
    }
  }

  function tryReadObject() {
    if (tryWs() !== 123) return undefined;
    let scan = pos + 1;
    let depth = 1;
    let inStr = false;
    let esc = false;
    while (scan < buf.length) {
      const c = buf.charCodeAt(scan++);
      if (inStr) {
        if (esc) esc = false;
        else if (c === 92) esc = true;
        else if (c === 34) inStr = false;
        else if (c < 32) bad();
      } else if (c === 34) inStr = true;
      else if (c === 123) depth++;
      else if (c === 125 && --depth === 0) {
        const raw = buf.slice(pos, scan);
        pos = scan;
        try { return JSON.parse(raw); } catch { bad(); }
      }
    }
    return undefined;
  }

  async function readObject() {
    const fast = tryReadObject();
    if (fast !== undefined) return fast;
    if ((tryWs() !== -1 ? buf.charCodeAt(pos) : await ws()) !== 123) bad();
    if (pos > 16_384) { buf = buf.slice(pos); pos = 0; }
    let start = pos;
    let scan = pos + 1;
    let depth = 1;
    let inStr = false;
    let esc = false;
    for (;;) {
      while (scan < buf.length) {
        const c = buf.charCodeAt(scan++);
        if (inStr) {
          if (esc) esc = false;
          else if (c === 92) esc = true;
          else if (c === 34) inStr = false;
          else if (c < 32) bad();
        } else if (c === 34) inStr = true;
        else if (c === 123) depth++;
        else if (c === 125 && --depth === 0) {
          const raw = buf.slice(start, scan);
          pos = scan;
          try { return JSON.parse(raw); } catch { bad(); }
        }
      }
      if (start > 0) {
        buf = buf.slice(start);
        scan -= start;
        pos = 0;
        start = 0;
      }
      if (buf.length > 2_000_000 || !(await pull(0))) bad();
    }
  }

  async function parseShop() {
    if ((tryWs() !== -1 ? buf.charCodeAt(pos) : await ws()) !== 123) bad();
    pos++;
    let c = tryWs() !== -1 ? buf.charCodeAt(pos) : await ws();
    if (c === 125) { pos++; return; }
    for (;;) {
      const field = await readString();
      if ((tryWs() !== -1 ? buf.charCodeAt(pos) : await ws()) !== 58) bad();
      pos++;
      if (field === 'entries') {
        const next = tryWs() !== -1 ? buf.charCodeAt(pos) : await ws();
        if (next === 110) {
          if ((await readPrimitive()) !== null) bad();
        } else {
          if (next !== 91) bad();
          pos++;
          let itemChar = tryWs() !== -1 ? buf.charCodeAt(pos) : await ws();
          if (itemChar === 93) {
            pos++;
          } else {
            for (;;) {
              const entry = tryReadObject() ?? await readObject();
              const pause = onEntry(entry);
              if (pause) await pause;
              itemChar = tryWs();
              if (itemChar === -1) itemChar = await ws();
              if (itemChar === 93) { pos++; break; }
              if (itemChar !== 44) bad();
              pos++;
            }
          }
        }
      } else {
        await skipValue();
      }
      c = tryWs() !== -1 ? buf.charCodeAt(pos) : await ws();
      if (c === 125) { pos++; return; }
      if (c !== 44) bad();
      pos++;
    }
  }

  const shopNames = [];
  let updatedAt = null;
  let hasVersion = false;
  let hasShops = false;

  try {
    if ((await ws()) !== 123) bad();
    pos++;
    let c = tryWs() !== -1 ? buf.charCodeAt(pos) : await ws();
    if (c !== 125) {
      for (;;) {
        const key = await readString();
        if ((tryWs() !== -1 ? buf.charCodeAt(pos) : await ws()) !== 58) bad();
        pos++;
        if (key === 'version') {
          if ((await readPrimitive()) !== 1) bad();
          hasVersion = true;
        } else if (key === 'updatedAt') {
          const valChar = tryWs() !== -1 ? buf.charCodeAt(pos) : await ws();
          if (valChar === 34) updatedAt = await readString();
          else if ((await readPrimitive()) === null) updatedAt = null;
          else bad();
        } else if (key === 'shops') {
          if (hasShops) bad();
          hasShops = true;
          if ((tryWs() !== -1 ? buf.charCodeAt(pos) : await ws()) !== 123) bad();
          pos++;
          let sc = tryWs() !== -1 ? buf.charCodeAt(pos) : await ws();
          if (sc === 125) {
            pos++;
          } else {
            for (;;) {
              shopNames.push(await readString());
              if ((tryWs() !== -1 ? buf.charCodeAt(pos) : await ws()) !== 58) bad();
              pos++;
              await parseShop();
              sc = tryWs() !== -1 ? buf.charCodeAt(pos) : await ws();
              if (sc === 125) { pos++; break; }
              if (sc !== 44) bad();
              pos++;
            }
          }
        } else {
          await skipValue();
        }
        c = tryWs() !== -1 ? buf.charCodeAt(pos) : await ws();
        if (c === 125) break;
        if (c !== 44) bad();
        pos++;
      }
    }
    pos++;
    if (!hasVersion || !hasShops || (await ws()) !== -1) bad();
    return { shopNames, updatedAt };
  } finally {
    stream.destroy();
  }
}

/**
 * Builds a `createPriceIndex` directly from `file` in slices without loading the full JSON into V8
 * heap. A missing file returns an empty index; a damaged one closes its temporary database and
 * throws; an aborted build (`shouldAbort()`) closes its temporary database and resolves to `null`.
 */
export async function loadPriceIndexFromFile(file, { now = Date.now, maxAgeMs = 7 * 24 * 60 * 60 * 1000, maxOffers = 300, shouldAbort = null, databaseFile = '' } = {}) {
  const loadedAt = now();
  const builder = createDatabaseBuilder({ loadedAt, maxAgeMs, databaseFile });
  let sliceAt = performance.now();
  let seen = 0;
  try {
    const meta = await streamIndexFile(file, {
      shouldAbort,
      onEntry: entry => {
        if (shouldAbort?.()) throw ABORTED;
        builder.add(entry);
        if (++seen % 250 === 0 && performance.now() - sliceAt >= 6) {
          return new Promise(resolve => setTimeout(resolve, 3)).then(() => {
            sliceAt = performance.now();
            if (shouldAbort?.()) throw ABORTED;
          });
        }
        return null;
      }
    });
    const finished = await runInSlices((function* () {
      const steps = builder.finish();
      for (;;) {
        if (shouldAbort?.()) throw ABORTED;
        const next = steps.next();
        if (next.done) return next.value;
        yield next.value;
      }
    })());
    return createPriceIndex(null, {
      now,
      maxAgeMs,
      maxOffers,
      prebuilt: { db: finished.db, speller: finished.speller, size: builder.size(), shopNames: meta.shopNames, updatedAt: meta.updatedAt }
    });
  } catch (error) {
    builder.abort();
    if (error === ABORTED) return null;
    if (error.code === 'ENOENT') return createPriceIndex(null, { now, maxAgeMs, maxOffers });
    throw error;
  }
}

/** Where a list's prepared database is kept: beside it, "price-index.json" → "price-index.db". */
export const preparedFileFor = file => `${file.replace(/\.json$/, '')}.db`;

/* What a prepared database was made from: the list (its size and both ends, which hold the time
   it was saved) and this folder's code, whose rules decide what goes in the database. */
async function preparedFrom(file) {
  const hash = createHash('sha256');
  const list = await open(file);
  try {
    const { size } = await list.stat();
    hash.update(`${size}|`);
    const piece = Buffer.alloc(4096);
    for (const at of [0, Math.max(0, size - piece.length)]) {
      const { bytesRead } = await list.read(piece, 0, piece.length, at);
      hash.update(piece.subarray(0, bytesRead));
    }
  } finally {
    await list.close();
  }
  for (const name of (await readdir(import.meta.dirname)).filter(name => name.endsWith('.mjs')).sort()) {
    hash.update(name).update(await readFile(path.join(import.meta.dirname, name)));
  }
  return hash.digest('hex');
}

/**
 * Builds a list's database and home page shelves ahead of time and saves them beside it, for
 * openPreparedIndex. `npm run build` runs it, so a deploy's slow work is done before the new
 * server starts: at start, on Render's 0.15 CPU, it kept every search waiting for minutes.
 */
export async function prepareIndex(file, { now = Date.now, ...options } = {}) {
  const target = preparedFileFor(file);
  const temporary = `${target}.${process.pid}.tmp`;
  const from = await preparedFrom(file);
  await rm(temporary, { force: true });
  let index = null;
  try {
    index = await loadPriceIndexFromFile(file, { now, ...options, databaseFile: temporary });
    const shelvedAt = now();
    const shelves = await index.rebuildShelves();
    const { size, shopNames, updatedAt } = index.describe();
    index.close();
    const db = new DatabaseSync(temporary);
    try {
      db.prepare('INSERT INTO prepared VALUES (?)').run(JSON.stringify({ from, size, shopNames, updatedAt, shelvedAt, shelves }));
    } finally {
      db.close();
    }
    await rename(temporary, target);
    return { file: target, size, shops: shopNames.length };
  } catch (error) {
    index?.close();
    await rm(temporary, { force: true });
    throw error;
  }
}

/* A copy goes when its index closes; a server stopped before that leaves it behind, so each start
   clears the copies of servers no longer running (the number in the folder's name is theirs). */
const COPY_DIR = /^daamkhoj-list-(\d+)-/;
async function clearOldCopies() {
  for (const name of await readdir(tmpdir())) {
    const pid = Number(COPY_DIR.exec(name)?.[1]);
    if (!pid || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') await rm(path.join(tmpdir(), name), { recursive: true, force: true });
    }
  }
}

/**
 * The index prepareIndex saved for this list, or null when there is none or it was made from
 * another list or other code. It is opened as a private copy, because re-checked prices are
 * written to it.
 */
export async function openPreparedIndex(file, { now = Date.now, ...options } = {}) {
  const prepared = preparedFileFor(file);
  if (!await stat(prepared).catch(() => null)) return null;
  const from = await preparedFrom(file);
  await clearOldCopies().catch(() => {});
  const dir = await mkdtemp(path.join(tmpdir(), `daamkhoj-list-${process.pid}-`));
  const discard = () => rm(dir, { recursive: true, force: true }).catch(() => {});
  let db = null;
  try {
    const copy = path.join(dir, 'list.db');
    await copyFile(prepared, copy, constants.COPYFILE_FICLONE);
    db = new DatabaseSync(copy);
    db.exec(PRAGMAS);
    const saved = JSON.parse(db.prepare('SELECT value FROM prepared').get()?.value ?? 'null');
    if (saved?.from !== from) {
      db.close();
      await discard();
      return null;
    }
    const spellings = new Map();
    for (const { word, n } of db.prepare('SELECT word, n FROM spellings ORDER BY id').iterate()) spellings.set(word, n);
    return createPriceIndex(null, { now, ...options, prebuilt: { ...saved, db, speller: createSpeller([], spellings), discard } });
  } catch (error) {
    if (db?.isOpen) db.close();
    await discard();
    throw error;
  }
}

/**
 * Search over the saved list that follows new crawls without a restart. The file is checked at
 * most once per `checkEveryMs`, and a damaged one is skipped: the last good list keeps serving.
 */
export function watchIndexFile(file, { now = Date.now, checkEveryMs = 30_000, log = () => {}, onLoad = () => {}, ...options } = {}) {
  let index = createPriceIndex(null, { now, ...options });
  let loadedVersion = null;
  let checkedAt = -Infinity;
  let refreshing = null;
  let loads = 0;

  function install(loaded, generation) {
    if (!loaded || generation !== loads) {
      loaded?.close();
      return false;
    }
    const previous = index;
    index = loaded;
    log(`price list: ${loaded.size} prices from ${loaded.shops} shops`);
    /* The home page keeps the last list's shelves until the new ones are built. */
    loaded.adoptShelves(previous);
    /* A price re-check that started on the last list may still be reading shop pages. */
    setTimeout(() => previous.close(), 2 * 60 * 1000).unref?.();
    return true;
  }

  async function finishLoad(loaded) {
    try {
      if (!loaded.shelvesReady()) await loaded.rebuildShelves();
    } catch (error) {
      if (index !== loaded) {
        log(`price list not reloaded: ${error.message}`);
        loaded.close();
        return;
      }
    }
    if (index !== loaded) return;
    /* Then whatever should follow a new list, such as finding photos its cards lack. */
    Promise.resolve().then(() => onLoad(loaded)).catch(error => log(`after loading the price list: ${error.message}`));
  }

  async function doRefresh() {
    checkedAt = now();
    const version = await stat(file).then(info => `${info.mtimeMs}:${info.size}`, () => 'none');
    if (version === loadedVersion) return;
    if (version === 'none') {
      loadedVersion = version;
      return;
    }
    /* A list that changes again while this one is built is built too; only the newest may
       take over, or a slower older build would finish last and replace it. */
    const generation = ++loads;
    loadedVersion = version;
    const first = index.size === 0;
    if (first) {
      try {
        /* The database the build made for this list, if there is one: ready in a moment. */
        const prepared = await openPreparedIndex(file, { now, ...options }).catch(error => {
          log(`prepared price list not used: ${error.message}`);
          return null;
        });
        const loaded = prepared
          ?? await loadPriceIndexFromFile(file, { now, ...options, shouldAbort: () => generation !== loads });
        if (!install(loaded, generation)) return;
        setTimeout(() => { void finishLoad(loaded); }, 0).unref?.();
      } catch (error) {
        log(`price list not reloaded: ${error.message}`);
      }
      return;
    }
    /* A newer list streams into SQLite in slices in the background while the last keeps answering,
       so no search waits on it and peak heap stays well under Render's cap; then it takes over. */
    setTimeout(async () => {
      try {
        const loaded = await loadPriceIndexFromFile(file, { now, ...options, shouldAbort: () => generation !== loads });
        if (!install(loaded, generation)) return;
        await finishLoad(loaded);
      } catch (error) {
        log(`price list not reloaded: ${error.message}`);
      }
    }, 0).unref?.();
  }

  function refresh() {
    if (refreshing) return refreshing;
    if (now() - checkedAt < checkEveryMs) return Promise.resolve();
    refreshing = doRefresh().finally(() => { refreshing = null; });
    return refreshing;
  }

  const search = async (rawQuery, options) => {
    await refresh();
    return index.search(rawQuery, options);
  };
  search.browse = async () => {
    await refresh();
    return index.browseSoon();
  };
  /** The list being served, for work that changes it in memory, such as a price re-check. */
  search.index = async () => {
    await refresh();
    return index;
  };
  return search;
}
