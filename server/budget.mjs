/* A price in a search: "phones 20000", "samsung under 30k", "laptop 50,000-70,000",
   "২০ হাজার টাকার মধ্যে ফোন". The search then shows only products in that range.

   A bare number is a price only when it can't be a model number: it comes with a word that says
   money or a limit ("tk", "under", "৳", "20k", "20,000"), or with a kind of product whose names
   don't say what they are ("phones 20000": a phone's listing says "Galaxy A16", not "phone").
   Anything else ("samsung 20000", "power bank 20000") is only a guess, and the search tries the
   words as typed first: a 20000mAh power bank is what "power bank 20000" means. */

/* Words for a kind of product its listings don't name. Each is a shelf in server/browse.mjs. */
const KINDS = new Map([
  ['phone', 'phones'], ['phones', 'phones'], ['mobile', 'phones'], ['mobiles', 'phones'],
  ['smartphone', 'phones'], ['smartphones', 'phones'], ['handset', 'phones'],
  ['laptop', 'laptops'], ['laptops', 'laptops'], ['notebook', 'laptops'], ['notebooks', 'laptops'],
  ['tablet', 'tablets'], ['tablets', 'tablets']
]);
const LABELS = { phones: 'Phones', laptops: 'Laptops', tablets: 'Tablets' };

const UNDER = new Set(['under', 'below', 'bellow', 'within', 'upto', 'up', 'max', 'maximum', 'less', 'budget', 'lower', 'cheaper', '<', '<=',
  'moddhe', 'modhe', 'moddhey', 'vitore', 'niche',
  'মধ্যে', 'মধ্যেই', 'ভিতরে', 'ভেতরে', 'নিচে', 'নীচে', 'কমে', 'কম']);
const OVER = new Set(['over', 'above', 'more', 'min', 'minimum', 'from', 'starting', '>', '>=', 'উপরে', 'ওপরে', 'বেশি']);
const AROUND = new Set(['around', 'about', 'near', 'approx', 'approximately', 'roughly', '~', 'প্রায়']);
const MONEY = new Set(['tk', 'tk.', 'taka', 'bdt', '৳', 'টাকা', 'টাকার', 'টাকায়', 'টাকাতে']);
/* Words that only frame the price ("price range", "er"), dropped once a price is read. */
const FRAME = new Set(['than', 'to', 'up', 'and', 'between', 'price', 'range', 'in', 'er', 'r', 'the', 'of', 'best', 'for', 'at', 'dam', 'দাম', 'এর', '-']);
const THOUSAND = /^(hazar|hajar|thousand|হাজার)$/;
const LAKH = /^(lakh|lac|lakhs|লাখ|লক্ষ)$/;

/* A number as it is written, and whether the writing says it is money: "20k" and "20,000" do. */
function amountOf(word) {
  const match = word.match(/^(৳|tk\.?)?(\d{1,3}(?:,\d{2,3})+|\d+(?:\.\d+)?)(k|tk|taka|bdt|৳|\/-|\/=)?$/);
  if (!match) return null;
  const [, before, digits, unit] = match;
  let value = Number(digits.replace(/,/g, ''));
  /* "4k" and "8k" are screens, "14900k" a processor. */
  if (unit === 'k') {
    if (digits.includes(',') || value < 10 || digits.replace('.', '').length > 4) return null;
    value *= 1000;
  }
  return { value, said: digits.includes(',') || Boolean(unit) || Boolean(before) };
}

const money = value => `৳${Math.round(value).toLocaleString('en-US')}`;

/**
 * The price a search asks for, or null. `words` is the rest of the search, `kind` a shelf id
 * ("phones") when the search names a kind of product its listings don't, `min`/`max` the range in
 * taka, and `sure` false when the number might be part of a product's name instead.
 */
export function readBudget(rawQuery) {
  const text = String(rawQuery ?? '').toLowerCase()
    .replace(/(৳|tk\.?)\s+(?=\d)/g, '$1')
    /* "10000-15000", "10k–20k" and "<20000" written together. */
    .replace(/(\d|k)\s*[-–—]\s*(?=\d)/g, '$1 - ')
    .replace(/([<>]=?|~)(?=\d)/g, '$1 ');
  const words = text.split(/\s+/).filter(Boolean);
  const amounts = [];
  for (let i = 0; i < words.length; i++) {
    const amount = amountOf(words[i]);
    if (!amount) continue;
    const next = words[i + 1];
    /* "20 hazar", "২০ হাজার", "1 lakh". */
    if (next && (THOUSAND.test(next) || LAKH.test(next))) {
      amount.value *= THOUSAND.test(next) ? 1000 : 100_000;
      amount.said = true;
      amount.extra = i + 1;
    }
    const after = words[(amount.extra ?? i) + 1];
    if ((after && MONEY.has(after)) || MONEY.has(words[i - 1])) amount.said = true;
    amounts.push({ ...amount, at: i });
  }
  /* Model numbers and sizes ("15", "256") stay words; a price under ৳1,000 must say it is one. */
  const prices = amounts.filter(amount => amount.value <= 5_000_000 && (amount.value >= 1000 || (amount.said && amount.value >= 100)));
  if (!prices.length || prices.length > 2) return null;

  const used = new Set(prices.flatMap(price => [price.at, price.extra].filter(at => at !== undefined)));
  /* The nearest word on each side that isn't "taka", "er" or the like: "under 20000",
     "less than 20k", "20000 taka er moddhe". */
  const filler = word => FRAME.has(word) || MONEY.has(word);
  const near = (price, set) => {
    let back = price.at - 1;
    while (back >= 0 && filler(words[back]) && !set.has(words[back])) back--;
    let ahead = (price.extra ?? price.at) + 1;
    while (ahead < words.length && filler(words[ahead]) && !set.has(words[ahead])) ahead++;
    return set.has(words[back]) || set.has(words[ahead]);
  };
  let min = 0;
  let max = Infinity;
  let how;
  if (prices.length === 2) {
    /* "10000 - 15000", "10k to 15k", "between 10000 and 15000". */
    const between = words.slice(prices[0].at + 1, prices[1].at).filter((_, i) => !used.has(prices[0].at + 1 + i));
    if (!between.every(word => FRAME.has(word) || MONEY.has(word))) return null;
    [min, max] = prices.map(price => price.value).sort((a, b) => a - b);
    how = 'between';
  } else {
    const [price] = prices;
    if (near(price, UNDER)) { max = price.value; how = 'under'; }
    else if (near(price, OVER)) { min = price.value; how = 'over'; }
    else {
      /* "phones 20000": phones that cost about that much. */
      min = Math.round(price.value * 0.9);
      max = Math.round(price.value * 1.1);
      how = 'around';
    }
  }

  const rest = words.filter((word, i) => !used.has(i) && !UNDER.has(word) && !OVER.has(word) && !AROUND.has(word)
    && !MONEY.has(word) && !FRAME.has(word));
  const kindWord = rest.find(word => KINDS.has(word));
  const kind = kindWord ? KINDS.get(kindWord) : null;
  const left = rest.filter(word => !KINDS.has(word));
  if (!kind && !left.length) return null;
  const sure = how !== 'around' || prices.some(price => price.said) || words.some(word => AROUND.has(word)) || Boolean(kind);
  const label = how === 'between' ? `${money(min)} – ${money(max)}`
    : how === 'under' ? `under ${money(max)}`
      : how === 'over' ? `over ${money(min)}`
        : `around ${money(prices[0].value)}`;
  return { words: left.join(' '), kind, kindLabel: kind ? LABELS[kind] : null, min, max, how, label, sure };
}
