/* The brand of a home-page card, read from its name, so the shelves can be filtered by brand.
   Names start with the brand nearly always ("Samsung Galaxy A16", "ASUS ROG Strix B850"), and the
   few that start with a product line instead ("iPhone 17", "Galaxy S24", "Redmi Note 14") are
   told apart below. Redmi and Poco are shown as brands of their own, the way shoppers ask for them. */

/* A product line that names its brand, checked at the start of the name. */
const LINES: [RegExp, string][] = [
  [/^(iphone|ipad|macbook|imac|airpods|airtag|apple)\b/, 'Apple'],
  [/^(galaxy|samsung)\b/, 'Samsung'],
  [/^(xiaomi |mi )?redmi\b/, 'Redmi'],
  [/^(xiaomi )?poco\b/, 'Poco'],
  [/^(xiaomi|mi|airdots)\b/, 'Xiaomi'],
  [/^(pixel|google)\b/, 'Google'],
  [/^(playstation|ps5|ps4)\b/, 'Sony'],
  [/^(xbox|surface)\b/, 'Microsoft'],
  [/^(rog|tuf)\b/, 'ASUS'],
  [/^(thinkpad|ideapad|legion|loq)\b/, 'Lenovo'],
  [/^soundcore\b/, 'Anker'],
  [/^cooler master\b/, 'Cooler Master'],
  [/^western digital\b/, 'WD'],
  [/^(tp-link|tp link|tplink)\b/, 'TP-Link'],
  [/^(g\.skill|g-skill|gskill)\b/, 'G.Skill'],
  /* Two-word brands, and "F&D", whose "&" the cleaning below turns into a space. */
  [/^f d\b/, 'F&D'],
  [/^pc power\b/, 'PC Power'],
  [/^lian li\b/, 'Lian Li'],
  [/^be quiet\b/, 'be quiet!'],
  [/^1st player\b/, '1st Player'],
  [/^super flower\b/, 'Super Flower'],
  [/^(team|teamgroup)\b/, 'TeamGroup']
];

/* Words that come before the brand in some shops' names. */
const LEADING = /^(((brand )?new|original|official|genuine|the|buy)\s+)+/;

/* Brands the shops write in capitals or with odd casing; the rest get a capital first letter. */
const SPELLING: Record<string, string> = {
  asus: 'ASUS', hp: 'HP', msi: 'MSI', jbl: 'JBL', amd: 'AMD', ugreen: 'UGREEN', lg: 'LG', aoc: 'AOC',
  qcy: 'QCY', zte: 'ZTE', tcl: 'TCL', dji: 'DJI', wd: 'WD', nzxt: 'NZXT', oneplus: 'OnePlus', realme: 'realme',
  iqoo: 'iQOO', hoco: 'HOCO', wiwu: 'WiWU', adata: 'ADATA', xpg: 'XPG', asrock: 'ASRock', gigabyte: 'GIGABYTE',
  benq: 'BenQ', viewsonic: 'ViewSonic', deepcool: 'DeepCool', qkz: 'QKZ', kz: 'KZ', remax: 'REMAX',
  ldnio: 'LDNIO', orico: 'ORICO', ezviz: 'EZVIZ', insta360: 'Insta360', gopro: 'GoPro', hikvision: 'HIKVISION',
  oraimo: 'oraimo', iphone: 'Apple', vivo: 'vivo', oppo: 'OPPO', cmf: 'CMF', ttec: 'TTEC', zkteco: 'ZKTeco'
};

/** The brand a product's name starts with, as shoppers know it: "Apple", "Samsung", "Redmi". */
export function brandOf(name: string): string {
  const plain = name.toLowerCase().replace(/[^a-z0-9.+\-\s]/g, ' ').replace(/\s+/g, ' ').trim().replace(LEADING, '');
  for (const [line, brand] of LINES) if (line.test(plain)) return brand;
  const word = plain.split(' ')[0] ?? '';
  if (!word || /^\d/.test(word)) return '';
  /* "value-top" → "Value-Top", "t-wolf" → "T-Wolf". */
  return SPELLING[word] ?? word.split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join('-');
}

/** The brands among these names, most products first; only brands with at least `min` products. */
export function brandCounts(names: string[], min = 2): { brand: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const name of names) {
    const brand = brandOf(name);
    if (brand) counts.set(brand, (counts.get(brand) ?? 0) + 1);
  }
  return [...counts].filter(([, count]) => count >= min)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([brand, count]) => ({ brand, count }));
}
