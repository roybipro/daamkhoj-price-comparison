/* Shops whose sitemaps the price list is built from. Each was checked by hand on 2026-11-21:
   its robots.txt allows product pages, and a sample of 25 pages gave one clear taka price for
   at least half of them. Add a shop here only after the same check.

   `kind: 'shopify'` reads Shopify's per-product JSON, which prices each version separately,
   where the page itself would show several prices at once. Shopify's JSON states no currency;
   these shops sell only in taka, which is why they are listed by hand rather than discovered. */

/* A page directly under the site's root, such as /hp-250-g9-laptop. */
const ONE_LEVEL = /^https?:\/\/[^/]+\/[^/?#]+\/?$/;

export const INDEX_SHOPS = [
  { shop: 'applegadgetsbd.com', sitemap: 'https://www.applegadgetsbd.com/product/sitemap.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'sumashtech.com', sitemap: 'https://www.sumashtech.com/__sitemap__/product.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'dazzle.com.bd', sitemap: 'https://dazzle.com.bd/products/sitemap.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'istockbd.com', sitemap: 'https://istockbd.com/sitemap.xml', product: /\/products\/[^/]+\/?$/, kind: 'shopify' },

  /* Added 2026-11-23 after the same check on 12 pages each (priced of 12): Trust Tech 12,
     Star Tech 11, Binary Logic 11, Gadget & Gear 11, Techland 10, Global Brand 8, Gadget
     Breeze 8. Ryans (4) and Computer Source (1) did not pass. Shops whose product pages sit one
     level deep also list category pages there; those read as "no price" and cost one request. */
  { shop: 'startech.com.bd', sitemap: 'https://www.startech.com.bd/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'techlandbd.com', sitemap: 'https://www.techlandbd.com/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'trusttechbd.com', sitemap: 'https://trusttechbd.com/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'binarylogic.com.bd', sitemap: 'https://www.binarylogic.com.bd/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'globalbrand.com.bd', sitemap: 'https://www.globalbrand.com.bd/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'gadgetandgear.com', sitemap: 'https://gadgetandgear.com/sitemap.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'gadgetbreeze.com.bd', sitemap: 'https://gadgetbreeze.com.bd/sitemap_index.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },

  /* Added 2026-11-23 after the same check (priced of the first 12 pages, then of 20 read with
     their names and prices looked over): PC House 12 and 20/20, Ultra Tech 12 and 19/20, Smart
     12 and 20/20, Gadget Mart 12 and 20/20, Ryans 10/12 and 32/40, Transcom Digital 10 and
     15/20, KRY 9 and 13/20, Diamu 9 and 16/20, UCC 8 and 10/20, Vertech 8 and 15/20. Ultra Tech
     puts a placeholder price on some out-of-stock items (an Asus TUF monitor at 5,000 taka in
     its own product data); they are marked out of stock, and a price far below other shops'
     is dropped. Mobile Dokan BD passed 12/12 but is a price guide with no cart, so it is not
     here; Skyland, Potaka IT, BD Stall, Pentanik, Walton, Best Electronics and TechShop BD gave
     no readable price, and Pickaboo and BDShop's sitemaps list no product pages. */
  { shop: 'ryans.com', sitemap: 'https://www.ryans.com/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'pchouse.com.bd', sitemap: 'https://www.pchouse.com.bd/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'ultratech.com.bd', sitemap: 'https://www.ultratech.com.bd/index.php?route=feed/sitemaps', product: ONE_LEVEL, kind: 'page' },
  { shop: 'smartbd.com', sitemap: 'https://smartbd.com/sitemap_index.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'ucc.com.bd', sitemap: 'https://www.ucc.com.bd/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'vertech.com.bd', sitemap: 'https://www.vertech.com.bd/sitemap.xml', product: /\/products\/[^/]+\/?$/, kind: 'page' },
  { shop: 'kryinternational.com', sitemap: 'https://kryinternational.com/sitemap.xml', product: /\/products\/[^/]+\/?$/, kind: 'page' },
  { shop: 'diamu.com.bd', sitemap: 'https://diamu.com.bd/sitemap_index.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'gadgetmart.com.bd', sitemap: 'https://gadgetmart.com.bd/sitemap_index.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'transcomdigital.com', sitemap: 'https://transcomdigital.com/sitemap.xml', product: ONE_LEVEL, kind: 'page' },

  /* Added 2026-11-23, found by the live web search (they priced "Baseus Bowie MA10"), after the
     same check: T-Tech 12/12 and 20/20 (earphones and gadgets; many out of stock, shown as such),
     Shopz 12/12 and 20/20 (gadgets and lifestyle: fans, bags, umbrellas). Both have a cart. */
  { shop: 't-tech.com.bd', sitemap: 'https://t-tech.com.bd/sitemap_index.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'shopz.com.bd', sitemap: 'https://www.shopz.com.bd/sitemap.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  /* Gadgetz: 11/12 and 19/20 priced, with a cart; small (295 product pages: chargers, hubs, mice). */
  { shop: 'gadgetz.com.bd', sitemap: 'https://gadgetz.com.bd/sitemap_index.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },

  /* Added 2026-11-24 after the same 12-page check (priced of 12, all with photos and a cart):
     Motion View 12/12 (788 pages: smartwatches, earbuds, gadgets), Custom Mac BD 11/12 (949 pages:
     Apple, phones, consoles), Universal Computer BD 11/12 (1,465 pages: laptops, SSDs, adapters),
     Sell Tech BD 10/12 (6,522 pages: PC components, monitors, laptops), MC Solution BD 9/12
     (2,179 pages: laptops, MacBooks, monitors), Vibe Gaming 9/12 (5,096 pages: gaming mice,
     keyboards, headsets, GPUs). */
  { shop: 'motionview.com.bd', sitemap: 'https://www.motionview.com.bd/sitemap.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'custommacbd.com', sitemap: 'https://www.custommacbd.com/sitemap.xml', product: /\/products\/[^/]+\/?$/, kind: 'page' },
  { shop: 'mcsolution.com.bd', sitemap: 'https://www.mcsolution.com.bd/sitemap_index.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'vibegaming.com.bd', sitemap: 'https://www.vibegaming.com.bd/sitemap_index.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'universal.com.bd', sitemap: 'https://www.universal.com.bd/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'selltech.com.bd', sitemap: 'https://www.selltech.com.bd/sitemap.xml', product: ONE_LEVEL, kind: 'page' },

  /* Drone shops, added 2026-11-27 after the same 12-page check (priced of 12, with a cart):
     Drone Fly BD 12/12 (317 pages: DJI and hobby drones, gimbals, mics), Tech Mart 12/12 (506
     pages: DJI, phones, audio), Canvas IT 12/12 (2,675 pages: DJI drones, PC parts). Creatus
     (1/12), Computer Vision (0/12) and BDTronics (0/12) gave no readable price; Robotics BD
     priced 12/12 but adds "Robotics Bangladesh" to every name and is mostly Arduino parts;
     Unique & Smart has no sitemap. */
  { shop: 'droneflybd.com', sitemap: 'https://droneflybd.com/sitemap.xml', product: /\/products\/[^/]+\/?$/, kind: 'page' },
  { shop: 'techmart.com.bd', sitemap: 'https://www.techmart.com.bd/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'canvasit.com.bd', sitemap: 'https://canvasit.com.bd/sitemap.xml', product: ONE_LEVEL, kind: 'page' },

  /* Camera shops, added 2026-11-27 after the same 12-page check (priced of 12, with a cart):
     Drone Place BD 12/12 (264 pages: Sony and Canon cameras, DJI and hobby drones), Camera
     Source BD 12/12 (1,782 pages: DSLRs, lenses, flashes; most marked out of stock on its own
     pages, shown as such), Tech Valley 12/12 (1,792 pages: cameras, CCTV, PC parts), Computer
     Village 11/12 (13,758 pages: PC parts, monitors, cameras). Left out: The Camera House (11/12,
     but every name ends "- The Camera House"; add once names drop the site's own name), Unix
     Network ("Buy ... in Jashore" names), Digital Shop BD (0/12), Eerna (its sitemap gave 3
     pages), PQS (empty sitemap), Camera Price BD (a price guide). */
  { shop: 'droneplacebd.com', sitemap: 'https://droneplacebd.com/sitemap_index.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'camerasourcebd.com', sitemap: 'https://camerasourcebd.com/sitemap_index.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'techvalley.bd', sitemap: 'https://www.techvalley.bd/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'computervillage.com.bd', sitemap: 'https://www.computervillage.com.bd/sitemap.xml', product: ONE_LEVEL, kind: 'page' },

  /* Added 2026-12-12 after a 15-page check (priced of 15, all with photos and a cart; trailing
     og:site_name suffixes like "- The Camera House" are stripped in page-price.mjs): The Camera
     House 15/15 (906 pages: cameras, lenses, gimbals, flashes), Penguin BD 15/15 (3,711 pages:
     earbuds, keyboards, mice, Anker/Ugreen gadgets), Geary BD 15/15 (9,326 pages: earphones,
     chargers, smartwatches, accessories), Speed Tech 15/15 (4,329 pages: PC components, CPUs,
     headsets, webcams), Tech Studio 15/15 (1,211 pages: earbuds, smartwatches, storage), Gadget
     Monkey BD 15/15 (1,608 pages: IEMs, phones, smart home), Rio International 10/15 (958 pages:
     phones, MacBooks, watches, audio; 5 old sitemap links 404'd). Left out: Executive Machines
     (0/15), IT Palace (0/15), ZAH Computers (1 lander page), Gadget Nova (10 non-tech items). */
  { shop: 'camerahousebd.com', sitemap: 'https://camerahousebd.com/sitemap_index.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'penguin.com.bd', sitemap: 'https://penguin.com.bd/sitemap_index.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'gearybd.com', sitemap: 'https://gearybd.com/sitemap.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'speedtech.com.bd', sitemap: 'https://www.speedtech.com.bd/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'techstudio.com.bd', sitemap: 'https://techstudio.com.bd/sitemap.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'gadgetmonkeybd.com', sitemap: 'https://gadgetmonkeybd.com/sitemap.xml', product: /\/p\/[^/]+\/?$/, kind: 'page' },
  { shop: 'riointernational.com.bd', sitemap: 'https://riointernational.com.bd/sitemap.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },

  /* Added 2026-12-12 (batch 2) after the same 15-page check (priced of 15, with photos and a cart):
     Sony-Rangs 15/15 (747 pages: Sony Alpha cameras, lenses, audio, TVs), City Computer 15/15
     (1,205 pages: Intel/AMD CPUs, motherboards, DDR5 RAM), Tech Den BD 15/15 (3,462 pages:
     smartwatches, earbuds, accessories), Brand Bazaar BD 15/15 (1,722 pages: 4K Mini-LED and
     Google TVs, appliances), Minister BD 14/15 (267 pages: Smart LED TVs, ACs, appliances),
     Brothers Electronics 13/15 (645 pages: TVs, ACs, appliances), Gadstyle 9/15 (9,431 pages:
     earphones, Wi-Fi repeaters, chargers, smart gadgets). Left out: Gadget Studio BD (429 rate
     limit across 50 sitemaps), Salextra (general/medical goods), Dolphin (0/15), Butterfly (4/15),
     Multimedia Kingdom (sitemap HTTP 500). */
  { shop: 'shop.rangs.com.bd', sitemap: 'https://shop.rangs.com.bd/sitemap.xml', product: /\/products\/[^/]+\/?$/, kind: 'page' },
  { shop: 'citycomputer.com.bd', sitemap: 'https://www.citycomputer.com.bd/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'techdenbd.com', sitemap: 'https://techdenbd.com/sitemap.xml', product: /\/product\/[^/]+\/?$/, kind: 'page' },
  { shop: 'brandbazaarbd.com', sitemap: 'https://brandbazaarbd.com/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'ministerbd.com', sitemap: 'https://ministerbd.com/sitemap.xml', product: /\/minister-[^/]+\.html$/, kind: 'page' },
  { shop: 'brothers.com.bd', sitemap: 'https://www.brothers.com.bd/sitemap.xml', product: ONE_LEVEL, kind: 'page' },
  { shop: 'gadstyle.com', sitemap: 'https://www.gadstyle.com/sitemap_index.xml', product: /\/item\/\d+\/[^/]+\/?$/, kind: 'page' }
];
