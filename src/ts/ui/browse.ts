/* The home page when a price list is available: what to do here, then shelves of popular
   products by category, then the shops the prices come from. Every card, name and photo comes
   from shops' pages, so all of it goes through escapeHtml or safeHttpUrl. */

import { brandCounts, brandOf } from '../core/brand.js';
import { escapeHtml, money, pluralCount } from '../core/format.js';
import { shopLogo } from '../core/links.js';
import { safeHttpUrl } from '../core/live.js';
import { savedItems, savedNow, type SavedItem } from '../core/saved.js';
import type { BrowseCard, BrowseData, BrowseShelf, RenderContext } from '../types.js';
import { priceTag } from './fragments.js';

const stroke = (paths: string, size = 26): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

/* Drawn rather than photographed, so a shelf reads the same whatever the shops publish. */
const ICONS: Record<string, string> = {
  all: stroke('<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>'),
  popular: stroke('<path d="m12 3.5 2.6 5.3 5.9.9-4.2 4.1 1 5.8L12 16.9l-5.3 2.7 1-5.8-4.2-4.1 5.9-.9z"/>'),
  trending: stroke('<path d="M3 17 9.5 10.5l4 4L21 7"/><path d="M15 7h6v6"/>'),
  phones: stroke('<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>'),
  laptops: stroke('<rect x="4.5" y="5" width="15" height="10" rx="1.5"/><path d="M2.5 18.5h19"/>'),
  tablets: stroke('<rect x="4.5" y="2.5" width="15" height="19" rx="2.5"/><circle cx="12" cy="18.3" r=".6" fill="currentColor"/>'),
  audio: stroke('<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3" y="14" width="4.5" height="6.5" rx="1.5"/><rect x="16.5" y="14" width="4.5" height="6.5" rx="1.5"/>'),
  watches: stroke('<rect x="6.5" y="6.5" width="11" height="11" rx="3"/><path d="M9 6.5 9.6 2.5h4.8L15 6.5M9 17.5l.6 4h4.8l.6-4M12 9.5V12l1.5 1.5"/>'),
  accessories: stroke('<path d="M9 2.5v5M15 2.5v5M7 7.5h10v3a5 5 0 0 1-10 0v-3zM12 15.5v6"/>'),
  power: stroke('<path d="M9 2.5v5M15 2.5v5M7 7.5h10v3a5 5 0 0 1-10 0v-3zM12 15.5v6"/>'),
  gaming: stroke('<path d="M7 8.5h10a4 4 0 0 1 4 4v1.5a3 3 0 0 1-5.3 2l-1.2-1.5h-5l-1.2 1.5A3 3 0 0 1 3 14v-1.5a4 4 0 0 1 4-4zM8 11v3M6.5 12.5h3M15.5 12h.01M17.5 13.5h.01"/>'),
  screens: stroke('<rect x="2.5" y="4" width="19" height="12.5" rx="1.5"/><path d="M8.5 20.5h7M12 16.5v4"/>'),
  pc: stroke('<rect x="2.5" y="6.5" width="19" height="11" rx="2"/><path d="M6 10h.01M9 10h.01M12 10h.01M15 10h.01M18 10h.01M7.5 14h9"/>'),
  more: stroke('<circle cx="5.5" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="18.5" cy="12" r="1.3" fill="currentColor"/>')
};
const icon = (id: string, size?: number): string =>
  size ? (ICONS[id] ?? ICONS.all).replace(/width="26" height="26"/, `width="${size}" height="${size}"`) : ICONS[id] ?? ICONS.all;

/* What DaamKhoj promises, in the strip under the search. */
const BENEFITS = [
  { tone: 'violet', title: (shops: number) => `${shops} shops compared`, icon: stroke('<path d="M4 9.5 5.5 4h13L20 9.5M4 9.5h16v10.5H4zM10 20v-5h4v5"/>', 24) },
  { tone: 'amber', title: () => 'Checked twice a day', icon: stroke('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>', 24) },
  { tone: 'blue', title: () => 'Same version only', icon: stroke('<rect x="3.5" y="5" width="7" height="14" rx="1.5"/><rect x="13.5" y="5" width="7" height="14" rx="1.5"/><path d="M7 15.5h.01M17 15.5h.01"/>', 24) },
  { tone: 'red', title: () => 'No commission', icon: stroke('<path d="M3.5 12.2 11.3 4.4a1.5 1.5 0 0 1 1.1-.4H19a1 1 0 0 1 1 1v6.6a1.5 1.5 0 0 1-.4 1.1l-7.8 7.8a1.4 1.4 0 0 1-2 0l-6.3-6.3a1.4 1.4 0 0 1 0-2z"/><path d="m9 9 6 6"/>', 24) },
  { tone: 'green', title: () => "The shop's own price", icon: stroke('<path d="M12 3 4.5 6v5.5c0 4.5 3.2 8.3 7.5 9.5 4.3-1.2 7.5-5 7.5-9.5V6z"/><path d="m8.8 12 2.3 2.3 4.2-4.6"/>', 24) }
];

function benefits(data: BrowseData): string {
  return `<ul class="benefits" aria-label="About these prices">${BENEFITS.map(item =>
    `<li class="benefit ${item.tone}">${item.icon}<b>${escapeHtml(item.title(data.shops.length))}</b></li>`).join('')}</ul>`;
}

/* One photo card per category, from its most widely stocked pictured product. */
function categoryTiles(shelves: BrowseShelf[]): string {
  const tiles = shelves.filter(shelf => shelf.cards.length).map(shelf => {
    const face = [...shelf.cards].filter(item => item.image).sort((a, b) => b.shops - a.shops)[0];
    const photo = face?.image ? safeHttpUrl(face.image) : null;
    return `<button class="cat-card" data-act="shelf" data-id="${escapeHtml(shelf.id)}">
      <span class="cc-img">${icon(shelf.id, 44)}${photo
        ? `<img src="${escapeHtml(photo)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}</span>
      <span class="cc-body"><span><b>${escapeHtml(shelf.label)}</b><span class="cc-meta">${pluralCount(shelf.cards.length, 'product')}</span></span>
        <span class="go-btn" aria-hidden="true">${ARROW}</span></span>
    </button>`;
  });
  return `<section class="shelf cat-section" aria-labelledby="cat-h"><div class="shelf-head"><div><h2 id="cat-h">Shop by category</h2>
    <span class="shelf-sub">Compare prices across shops in each category</span></div></div>
    <div class="cat-grid">${tiles.join('')}</div></section>`;
}

const ARROW = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';

/* Consumer-first shelf order on the home page, after Popular and Trending. */
const SHELF_ORDER = ['phones', 'laptops', 'tablets', 'audio', 'watches', 'pc', 'screens', 'gaming', 'power', 'more'];

/* High-demand lines shoppers look up most often, used to populate the Trending shelf. */
const TRENDING_LINES: RegExp[] = [
  /\biphone\s*\d+/i,
  /\bgalaxy\s*(s2\d|a\d+)/i,
  /\b(redmi\s*note|poco)\b/i,
  /\b(macbook|thinkpad|ideapad|vivobook)\b/i,
  /\b(ipad|galaxy\s*tab|honor\s*pad|xiaomi\s*pad)\b/i,
  /\b(airpods|galaxy\s*buds|soundcore|edifier)\b/i,
  /\b(apple\s*watch|galaxy\s*watch|amazfit|huawei\s*(watch|band)|kieslect)\b/i,
  /\b(ryzen\s*[579]|rtx\s*[345]0\d0|corsair|kingston\s*fury)\b/i,
  /\b(jbl\s*(flip|charge|xtreme|go|clip)|marshall)\b/i,
  /\b(anker|baseus|ugreen)\b/i,
  /\b(jisulife|handheld\s*fan)\b/i,
  /\b(ps5|playstation|xbox|osmo|gopro|insta360)\b/i,
  /\b(cudy|tp-link|archer|deco)\b/i
];

function buildFeaturedShelves(shelves: BrowseShelf[]): { popular: BrowseShelf; trending: BrowseShelf; ordered: BrowseShelf[] } {
  const rankOf = (id: string): number => {
    const idx = SHELF_ORDER.indexOf(id);
    return idx >= 0 ? idx : SHELF_ORDER.length;
  };
  const ordered = [...shelves].sort((a, b) => rankOf(a.id) - rankOf(b.id));

  /* Popular across shops: round-robin the most widely stocked pictured products across categories
     so the top row mixes phones, laptops, audio, watches, PC gear and chargers. */
  const byCategory = ordered.map(shelf =>
    [...shelf.cards].sort((a, b) => Number(Boolean(b.image)) - Number(Boolean(a.image)) || b.shops - a.shops || b.versions - a.versions)
  );
  const popularCards: BrowseCard[] = [];
  const seenPopular = new Set<string>();
  const maxDepth = Math.max(0, ...byCategory.map(list => list.length));
  for (let i = 0; i < maxDepth && popularCards.length < 40; i++) {
    for (const list of byCategory) {
      const candidate = list[i];
      if (!candidate || seenPopular.has(candidate.name)) continue;
      if (popularCards.length < 15 && !candidate.image) continue;
      seenPopular.add(candidate.name);
      popularCards.push(candidate);
      if (popularCards.length >= 40) break;
    }
  }
  popularCards.sort((a, b) => b.shops - a.shops || Number(Boolean(b.image)) - Number(Boolean(a.image)));

  /* Trending searches: pick top-compared products from each high-demand line in turn. */
  const allCards = ordered.flatMap(shelf => shelf.cards)
    .sort((a, b) => Number(Boolean(b.image)) - Number(Boolean(a.image)) || b.shops - a.shops || b.versions - a.versions);
  const lineBuckets = TRENDING_LINES.map(pattern => allCards.filter(item => pattern.test(item.name)));
  const trendingCards: BrowseCard[] = [];
  const seenTrending = new Set<string>();
  const maxBucket = Math.max(0, ...lineBuckets.map(bucket => bucket.length));
  for (let i = 0; i < maxBucket && trendingCards.length < 40; i++) {
    for (const bucket of lineBuckets) {
      const candidate = bucket[i];
      if (!candidate || seenTrending.has(candidate.name)) continue;
      seenTrending.add(candidate.name);
      trendingCards.push(candidate);
      if (trendingCards.length >= 40) break;
    }
  }

  return {
    popular: { id: 'popular', label: 'Popular across shops', cards: popularCards },
    trending: { id: 'trending', label: 'Trending searches', cards: trendingCards },
    ordered
  };
}

const HEART = '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20.5s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.6a4.3 4.3 0 0 1 7.5 2.7c0 5.6-7.5 10.2-7.5 10.2z"/></svg>';

/* A saved product: today's lowest price from the price list, and how it moved since saving. */
function savedCard(item: SavedItem): string {
  const photo = item.image ? safeHttpUrl(item.image) : null;
  const today = savedNow(item.key);
  const price = today?.status === 'done' ? today.price : undefined;
  const change = typeof price === 'number' ? price - item.price : 0;
  const badge = price === null
    ? '<span class="pc-badge out">Out of stock</span>'
    : change < 0
      ? `<span class="pc-badge drop">Down ${money(-change)}</span>`
      : change > 0 ? `<span class="pc-badge up">Up ${money(change)}</span>` : '';
  return `<button class="pcard" data-act="openSaved" data-id="${escapeHtml(item.key)}" title="${escapeHtml(`Compare ${item.title}`)}">
    <span class="pc-img">${badge}${HEART}${photo
      ? `<img src="${escapeHtml(photo)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}</span>
    <span class="pc-body">
      <span class="pc-name">${escapeHtml(item.title)}</span>
      ${priceTag(typeof price === 'number' ? price : item.price, 'from')}
      <span class="pc-meta">${change ? `Was ${money(item.price)} when you saved it` : 'Same as when you saved it'}</span>
      <span class="go-btn" aria-hidden="true">${ARROW}</span>
    </span>
  </button>`;
}

/** The shopper's saved products, first on the home page; nothing when none are saved. */
function savedShelf(): string {
  const items = savedItems();
  if (!items.length) return '';
  const drops = items.filter(item => {
    const today = savedNow(item.key);
    return today?.status === 'done' && typeof today.price === 'number' && today.price < item.price;
  }).length;
  return `<section class="shelf saved-shelf" aria-labelledby="shelf-saved">
    <div class="shelf-head">
      <div><h2 id="shelf-saved">Saved</h2><span class="shelf-sub">${drops
        ? `${pluralCount(drops, 'price')} dropped since you saved ${drops === 1 ? 'it' : 'them'}`
        : 'Kept in this browser. Prices from our latest check'}</span></div>
      <button class="link" data-act="clearSaved">Clear</button>
    </div>
    <div class="cards row">${items.map(savedCard).join('')}</div>
  </section>`;
}

function card(item: BrowseCard, shelf: string): string {
  const photo = item.image ? safeHttpUrl(item.image) : null;
  const badge = shelf === 'popular'
    ? `<span class="pc-badge">Popular · ${item.shops} shops</span>`
    : shelf === 'trending'
      ? '<span class="pc-badge trending">Trending</span>'
      : '';
  return `<button class="pcard" data-act="query" data-q="${escapeHtml(item.name)}" title="${escapeHtml(`Compare ${item.name} across ${item.shops} shops`)}">
    <span class="pc-img">${badge}${icon(shelf, 40)}${photo
      ? `<img src="${escapeHtml(photo)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}</span>
    <span class="pc-body">
      <span class="pc-name">${escapeHtml(item.name)}</span>
      ${priceTag(item.from, 'from')}
      <span class="pc-meta">${pluralCount(item.shops, 'shop')}${item.versions > 1 ? `, ${pluralCount(item.versions, 'version')}` : ''}</span>
      <span class="pc-shop"><img src="${escapeHtml(shopLogo(item.shop))}" alt="" loading="lazy" onerror="this.remove()">Lowest at ${escapeHtml(item.shop.replace(/^www\./, ''))}</span>
      <span class="go-btn" aria-hidden="true">${ARROW}</span>
    </span>
  </button>`;
}

function shelfRow(shelf: BrowseShelf): string {
  const shown = shelf.cards.slice(0, 10);
  const sub = shelf.id === 'popular'
    ? '<span class="shelf-sub">Stocked by the most Bangladeshi shops</span>'
    : shelf.id === 'trending'
      ? '<span class="shelf-sub">Most searched phones, laptops &amp; gadgets</span>'
      : '';
  return `<section class="shelf" aria-labelledby="shelf-${escapeHtml(shelf.id)}">
    <div class="shelf-head">
      <div><h2 id="shelf-${escapeHtml(shelf.id)}">${escapeHtml(shelf.label)}</h2>${sub}</div>
      ${shelf.cards.length > shown.length
        ? `<button class="link" data-act="shelf" data-id="${escapeHtml(shelf.id)}">See all ${shelf.cards.length} →</button>` : ''}
    </div>
    <div class="cards row">${shown.map(item => card(item, shelf.id)).join('')}</div>
  </section>`;
}

/* How many brand chips show before the rest fold under "more brands". */
const BRAND_ROW = 16;

/** A row of brand chips for these cards, most products first; the chosen brand is always shown. */
function brandChips(cards: BrowseCard[], chosen: string, label: string): string {
  const brands = brandCounts(cards.map(item => item.name));
  if (brands.length < 2 && !chosen) return '';
  const chip = ({ brand, count }: { brand: string; count: number }): string =>
    `<button class="brand-chip" data-act="brand" data-id="${escapeHtml(brand)}" aria-pressed="${brand === chosen}">${escapeHtml(brand)}<span class="n num">${count}</span></button>`;
  const at = brands.findIndex(item => item.brand === chosen);
  const top = brands.slice(0, BRAND_ROW);
  /* A chosen brand from further down the list moves up into the row, so it stays in sight. */
  if (at >= BRAND_ROW) top.unshift(brands[at]);
  const rest = brands.slice(BRAND_ROW).filter(item => item.brand !== chosen)
    .sort((a, b) => a.brand.localeCompare(b.brand));
  return `<div class="brand-bar" role="group" aria-label="${escapeHtml(label)}">
    <button class="brand-chip" data-act="brand" data-id="" aria-pressed="${!chosen}">All brands</button>
    ${top.map(chip).join('')}
    ${rest.length ? `<details class="brand-more"><summary>${rest.length} more brands</summary><div class="brand-rest">${rest.map(chip).join('')}</div></details>` : ''}
  </div>`;
}

/* The home page's brands, grouped by category: each chip opens that category with only that
   brand's products, so "Xiaomi" under Phones shows Xiaomi phones, not their chargers. */
function brandSection(shelves: BrowseShelf[]): string {
  const rows = shelves
    .map(shelf => ({ shelf, brands: brandCounts(shelf.cards.map(item => item.name)).slice(0, 12) }))
    .filter(row => row.brands.length >= 2);
  if (!rows.length) return '';
  return `<section class="shelf brand-section" aria-labelledby="brand-h"><div class="shelf-head"><div><h2 id="brand-h">Shop by brand</h2>
    <span class="shelf-sub">Pick a category, then a brand</span></div></div>
    <div class="brand-rows">${rows.map(({ shelf, brands }) => `<div class="brand-row">
      <button class="brand-cat" data-act="shelf" data-id="${escapeHtml(shelf.id)}" data-brand="">${icon(shelf.id, 18)}<span>${escapeHtml(shelf.label)}</span></button>
      <div class="brand-bar" role="group" aria-label="${escapeHtml(`Brands in ${shelf.label}`)}">${brands.map(({ brand, count }) =>
        `<button class="brand-chip" data-act="shelf" data-id="${escapeHtml(shelf.id)}" data-brand="${escapeHtml(brand)}">${escapeHtml(brand)}<span class="n num">${count}</span></button>`).join('')}</div>
    </div>`).join('')}</div></section>`;
}

/** The Shops tab: the shops whose prices are in the list, and how many each has. */
export function shopsView(data: BrowseData): string {
  return `<div class="lead"><h2>The ${data.shops.length} shops we read prices from</h2>
    <p>Prices are read from each shop's own product pages twice a day, and the most popular products about every hour. We don't rate shops: check the shop's own site for its warranty and return terms before you pay.</p></div>
    ${shopStrip(data)}`;
}

function shopStrip(data: BrowseData): string {
  return `<section class="shop-strip" aria-labelledby="shop-strip-h">
    <h2 id="shop-strip-h">Prices read from these shops</h2>
    <p>${data.prices.toLocaleString('en-US')} prices, each read from the shop's own page and refreshed at least twice a day.</p>
    <div class="shop-tiles">${data.shops.map(({ shop, prices }) => {
      const host = shop.replace(/^www\./, '');
      return `<a class="shop-tile" href="https://${escapeHtml(host)}" target="_blank" rel="noopener noreferrer nofollow">
        <span class="mono md"><img src="${escapeHtml(shopLogo(host))}" alt="" onerror="this.remove()">${escapeHtml(host.slice(0, 2).toUpperCase())}</span>
        <span><b>${escapeHtml(host)}</b><span class="num">${prices.toLocaleString('en-US')} prices</span></span>
      </a>`;
    }).join('')}</div>
  </section>`;
}

export function browseView(ctx: RenderContext, data: BrowseData): string {
  const { shelf, brand } = ctx.state;
  const { popular, trending, ordered } = buildFeaturedShelves(data.shelves);
  const featured = [popular, trending].filter(item => item.cards.length > 0);
  const allShelves = [...featured, ...ordered];
  /* Every product once, for "All" with a brand chosen: the category shelves never share a card. */
  const everything: BrowseShelf = { id: '', label: 'All products', cards: ordered.flatMap(item => item.cards) };
  const chosen = allShelves.find(item => item.id === shelf) ?? (brand ? everything : undefined);
  const ofBrand = (cards: BrowseCard[]): BrowseCard[] => (brand ? cards.filter(item => brandOf(item.name) === brand) : cards);
  const total = everything.cards.length;
  /* With a brand chosen, the tabs count that brand's products, and categories without any go. */
  const tabs = [
    { id: '', label: 'All', count: ofBrand(everything.cards).length },
    ...allShelves.map(item => ({ id: item.id, label: item.label, count: ofBrand(item.cards).length }))
  ].filter(tab => !brand || tab.count > 0 || tab.id === chosen?.id);
  const shown = chosen ? ofBrand(chosen.cards) : [];
  const heading = chosen ? (brand ? (chosen.id ? `${brand} · ${chosen.label}` : `All ${brand} products`) : chosen.label) : '';

  /* The home page opens with the promises, a card per category and the brands; once one is open,
     a row of category tabs and a row of brand chips narrow the cards. */
  return `${chosen ? `<div class="cat-tabs" role="tablist" aria-label="Categories">${tabs.map(tab =>
      `<button role="tab" class="cat-tab" data-act="shelf" data-id="${escapeHtml(tab.id)}" aria-selected="${tab.id === chosen.id}">
        ${icon(tab.id || 'all', 22)}<span>${escapeHtml(tab.label)}</span><span class="n num">${tab.count}</span></button>`).join('')}</div>
      ${brandChips(chosen.cards, brand, `Brands in ${chosen.label}`)}`
      : `${savedShelf()}${benefits(data)}${categoryTiles(ordered)}${brandSection(ordered)}`}

    ${chosen
      ? `<section class="shelf"><div class="shelf-head"><h2>${escapeHtml(heading)}</h2>
          <button class="link" data-act="shelf" data-id="" data-brand="">All categories</button></div>
          ${shown.length ? '' : `<p class="empty-brand">No ${escapeHtml(brand)} products here yet. <button class="link" data-act="brand" data-id="">Show all brands</button></p>`}
          <div class="cards grid-cards">${shown.slice(0, ctx.state.shelfLimit).map(item => card(item, chosen.id)).join('')}</div>
          ${shown.length > ctx.state.shelfLimit
            ? `<button class="more more-all" data-act="moreCards">Show more (${shown.length - ctx.state.shelfLimit} left)</button>` : ''}</section>`
      : allShelves.map(shelfRow).join('')}

    ${shopStrip(data)}
    <p class="fine-print">Each card's price is the lowest for any version; open it to compare the same version across shops. Lowest found ${money(Math.min(...data.shelves.flatMap(item => item.cards.map(c => c.from))))} across ${pluralCount(total, 'product')}.</p>`;
}
