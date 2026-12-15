/* Whether a product belongs in a PC build: a part that goes inside one, or the monitor, keyboard,
   mouse or UPS bought with it. Read from the shops' own names, so only these get "Add to build":
   a phone, a watch or a whole laptop has no place in one. */

/* Things that are never part of a build, even when their names list a part's words
   ("iPhone 17 256GB", "Laptop 16GB RAM 512GB SSD"). */
const DEVICE = /\b(iphone|ipad|galaxy (?:[asmzf]\d+|note|tab|watch|buds|fold|flip)|smart ?phone|phones?|mobile|redmi|poco|oneplus|vivo|oppo|realme|infinix|tecno|itel|honor|tablet|smart ?watch|watch|earbuds?|airpods|headphones?|headset|speakers?|soundbar|laptops?|notebook|macbook|chromebook|vivobook|zenbook|ideapad|thinkpad|thinkbook|imac|mac mini|mac studio|playstation|ps[45]|xbox|console|handheld|television|tv|projector|camera|dash ?cam|drone|printer|scanner|photocopier|router|server|midi|piano|synth(?:esizer)?|controller|android|nas(?! (?:hdd|hard|internal|drive)))\b|\b(?:tab|pad) (?:\d|[a-z]\d)|\b(?:tab|pad)$/;
/* A whole computer that doesn't say so: a laptop's line or chip, or memory and storage together. */
const SYSTEM = /\b(aspire|inspiron|vostro|latitude|pavilion|victus|omen|elitebook|probook|zephyrus|envy|loq|tuf (?:gaming )?[af]1\d|legion \d|galaxy book|surface (?:pro|go))\b|\b(?:ryzen [3579]|i[3579])[ -]\d{4,5}(?:u|h|hs|hx|g[147])\b|\b\d+ ?gb (?:ddr\d )?ram\b.*\b\d+ ?(?:gb|tb) (?:nvme |m\.2 )?(?:ssd|hdd)\b|\b(?:core|ryzen|celeron|pentium)\b.*\b\d+ ?(?:gb|tb) (?:nvme |m\.2 )?(?:ssd|hdd)\b/;
/* Xiaomi's and Samsung's monitors carry their phones' names. */
const SCREEN = /\bmonitor\b(?!.*\b(?:headphones?|headset|speakers?|earphones?|arms?|stand|mount|holder|light|lamp|bar|desk|table|cable|cleaner|bracket|studio)\b)/;
/* Whole computers, and things sold for a part rather than as one. */
const NOT_ONE_PART = /\b(desktop (?:pc|computer)|brand pc|gaming pc|mini pc|full pc|pc build|all in one|aio pc|nuc|workstation(?!.*\b(?:motherboard|graphics|tower))|barebone|thinkcentre|ideacentre|optiplex|prodesk|elitedesk|enclosure|external|portable|converter|adapters?|hub|docking|dock|charger|power ?bank|cable(?!.*\b(?:keyboard|mouse|power supply))|sticker|skin|bag|backpack|desk|table|chair|arm|stand|(?<!gasket )mount|bracket|holder|mouse ?(?:pad|mat)|gaming keypad|keycaps?|switch puller|cleaner|cleaning|remover|sodimm|so-dimm|memory card|micro ?sd|sd card|pen ?drive|flash drive|mini ups|ups battery|toy|kids|food|blender)\b/;

const PART = new RegExp([
  /* Said outright. */
  'processor', 'cpu', 'motherboard', 'mainboard', 'graphics? card', 'gpu', 'desktop ram', '\\d{4} ?mhz .*ram', 'ddr[345]', 'ssd', 'nvme', 'hdd', 'hard (?:disk|drive)',
  'power supply', 'psu', '80 ?\\+', '80 ?plus', 'casing', 'mid[ -]tower', 'full[ -]tower', 'pc case', 'computer case', 'chassis',
  'cpu cooler', 'air cooler', 'liquid cooler', 'water cooler', 'liquid cooling', 'aio', 'case fan', 'casing fan', 'cooling fan', 'cooler fan', 'argb fan', 'rgb fan', 'thermal paste',
  'monitor', 'keyboard', 'mouse', 'ups',
  /* Or only by model: "Ryzen 5 7600", "RTX 5070", "B650M". */
  'ryzen [3579] \\d{4}[a-z0-9]*', '(?:core )?i[3579][ -]\\d{4,5}[a-z]*', 'core ultra [3579] \\d{3}[a-z]*',
  '(?:rtx|gtx|rx) ?\\d{3,4}', 'arc [ab]\\d{3}', '[abhxz]\\d{3}e?m?[ -](?:[a-z0-9-]+ )*(?:wifi|ddr[45]|atx|matx)'
].map(word => `(?:^|[^a-z0-9])(?:${word})(?![a-z0-9])`).join('|'));

/** Whether a listing's name is a PC part's. Only its headline counts: what follows "with"
    or "+" is what comes along ("Casing with 4 Fans", "Tablet with Keyboard"). */
function namesPart(name: string): boolean {
  const full = name.toLowerCase().replace(/[™®©]/g, '').replace(/\s+/g, ' ');
  const headline = full.split(/\swith\s|\s\+\s/)[0] ?? full;
  if (SYSTEM.test(full)) return false;
  if (SCREEN.test(full) && !/\b(studio|thinkcentre|imac|all in one|arms?|mount|stand|holder|desk|table)\b.*\bmonitor\b/.test(full)) return true;
  return !NOT_ONE_PART.test(headline) && !DEVICE.test(headline) && PART.test(headline);
}

/** Whether most of the shops' names for a product say it is a PC part. */
export function isBuildPart(names: string[]): boolean {
  return names.filter(namesPart).length * 2 > names.length;
}
