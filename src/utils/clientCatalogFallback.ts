import { CATEGORIES, ProductCategory } from '../data/products';

const SINGLE_WORD_ALIASES: Record<string, string> = {
  salt: 'table salt',
  oil: 'cooking oil',
  atta: 'wheat atta',
  flour: 'wheat flour',
  dal: 'toor dal',
  sugar: 'white sugar',
  tea: 'tea powder',
  coffee: 'instant coffee',
  rice: 'basmati rice',
  milk: 'fresh milk',
  butter: 'salted butter',
  soap: 'bath soap',
};

const UNRELATED_SNACK_RE =
  /\b(cookie|cookies|bagel|bagels|chip|chips|cracker|cake|ice|candy|soda|cereal|ramen|pizza|burger|soup|sandwich|flavou?red|salted)\b/i;

const BANNED_WIKI_TITLE_RE =
  /\b(logo|flag|icon|map|chart|diagram|painting|maggot|disease|virus|list of|company|corporation|history|museum|festival|forbidden|city|town|county|state|river|mountain|lake|person|actor|politician|film|movie|song|album|book|band|team|club|university|building|airport|station|bridge|war|battle|treaty|disambiguation|group|limited|ltd|corp|inc)\b/i;

const CATEGORY_KEYWORDS: Array<{ category: string; keywords: string[] }> = [
  {
    category: 'Spices & Masalas',
    keywords: [
      'salt', 'masala', 'turmeric', 'chilli', 'chili', 'cumin', 'jeera', 'coriander',
      'pepper', 'cardamom', 'clove', 'cinnamon', 'mustard', 'spice', 'haldi', 'sambar',
      'rasam', 'garam', 'hing', 'asafoetida', 'saffron', 'oregano', 'methi', 'fenugreek',
      'uppu', 'namak', 'menasu', 'arisina',
    ],
  },
  {
    category: 'Rice & Grains',
    keywords: [
      'rice', 'sona', 'basmati', 'poha', 'avalakki', 'rava', 'sooji', 'semolina',
      'idli rava', 'ragi', 'jowar', 'bajra', 'millet', 'quinoa', 'akki', 'chawal', 'vermicelli',
    ],
  },
  {
    category: 'Atta & Flour',
    keywords: [
      'atta', 'flour', 'maida', 'besan', 'wheat', 'chakki', 'cornflour', 'rice flour',
      'gram flour', 'aashirvaad', 'hittu', 'aata',
    ],
  },
  {
    category: 'Pulses & Dals',
    keywords: [
      'dal', 'dhal', 'toor', 'moong', 'urad', 'chana', 'masoor', 'rajma', 'kabuli',
      'chickpea', 'lentil', 'peas', 'horse gram', 'hurali', 'bele', 'hesaru', 'togari',
    ],
  },
  {
    category: 'Edible Oils & Ghee',
    keywords: [
      'oil', 'ghee', 'sunflower', 'groundnut', 'coconut oil', 'mustard oil', 'olive oil',
      'rice bran', 'sesame', 'fortune', 'saffola', 'sunpure', 'enne', 'tuppa', 'tel',
    ],
  },
  {
    category: 'Dairy & Eggs',
    keywords: [
      'milk', 'butter', 'cheese', 'curd', 'yogurt', 'dahi', 'paneer', 'cream', 'egg',
      'eggs', 'amul', 'nandini', 'lassi', 'buttermilk', 'haalu', 'benne', 'mosaru', 'motte',
    ],
  },
  {
    category: 'Fresh Fruits',
    keywords: [
      'mango', 'banana', 'apple', 'orange', 'grape', 'grapes', 'papaya', 'pomegranate',
      'watermelon', 'guava', 'pineapple', 'kiwi', 'strawberry', 'lemon', 'lime', 'avocado',
      'chikoo', 'sapota', 'fruit', 'hannu', 'phal', 'mavina', 'bale',
    ],
  },
  {
    category: 'Fresh Vegetables',
    keywords: [
      'tomato', 'onion', 'potato', 'carrot', 'beans', 'brinjal', 'eggplant', 'cabbage',
      'cauliflower', 'spinach', 'coriander leaf', 'mint', 'garlic', 'ginger', 'cucumber',
      'capsicum', 'okra', 'bhindi', 'ladyfinger', 'radish', 'beetroot', 'pumpkin', 'gourd',
      'chilli green', 'vegetable', 'veggie', 'palya', 'sabzi', 'tarakari', 'eerulli', 'alugadde',
    ],
  },
  {
    category: 'Biscuits & Bakery',
    keywords: [
      'biscuit', 'cookie', 'bread', 'rusk', 'cake', 'bun', 'muffin', 'toast', 'parle',
      'britannia', 'good day', 'marie', 'bourbon', 'oreo', 'hide & seek', 'bakery', 'khari',
    ],
  },
  {
    category: 'Snacks & Namkeen',
    keywords: [
      'chips', 'lays', 'kurkure', 'mixture', 'namkeen', 'bhujia', 'sev', 'murukku',
      'popcorn', 'makhana', 'bingo', 'haldiram', 'nachos', 'khakhra', 'papad', 'fryums',
      'noodles', 'maggi', 'pasta', 'macaroni', 'yippee',
    ],
  },
  {
    category: 'Chocolates',
    keywords: [
      'chocolate', 'dairy milk', 'cadbury', 'kitkat', 'munch', 'perk', '5 star', 'snickers',
      'ferrero', 'gems', 'cocoa', 'toffee', 'candy', 'eclairs',
    ],
  },
  {
    category: 'Tea, Coffee & Milk Powder',
    keywords: [
      'tea', 'chai', 'coffee', 'bru', 'nescafe', 'tata tea', 'red label', 'boost',
      'horlicks', 'bournvita', 'complan', 'milk powder', 'green tea', 'taj mahal',
    ],
  },
  {
    category: 'Cold Drinks & Juices',
    keywords: [
      'juice', 'coke', 'pepsi', 'sprite', 'fanta', 'thums up', 'soda', 'cola', 'maaza',
      'frooti', 'slice', 'tropicana', 'real juice', 'energy drink', 'red bull', 'squashes',
      'sharbat', 'mineral water', 'bisleri', 'kinley',
    ],
  },
  {
    category: 'Sauces & Spreads',
    keywords: [
      'ketchup', 'sauce', 'jam', 'honey', 'peanut butter', 'mayonnaise', 'mayo', 'spread',
      'nutella', 'vinegar', 'soy sauce', 'pickle', 'chutney', 'kissan',
    ],
  },
  {
    category: 'Breakfast & Cereals',
    keywords: [
      'oats', 'cornflakes', 'muesli', 'chocos', 'kellogg', 'granola', 'quaker', 'cereal',
      'upma mix', 'dosa mix', 'idli mix', 'mtr',
    ],
  },
  {
    category: 'Dry Fruits & Nuts',
    keywords: [
      'almond', 'badam', 'cashew', 'kaju', 'pistachio', 'pista', 'walnut', 'raisin',
      'kishmish', 'date', 'dates', 'fig', 'anjeer', 'peanut', 'groundnut', 'makhana',
      'dry fruit', 'nut',
    ],
  },
  {
    category: 'Personal Care',
    keywords: [
      'colgate', 'toothpaste', 'brush', 'toothbrush', 'shampoo', 'conditioner', 'face wash',
      'cream', 'lotion', 'moisturizer', 'sunscreen', 'deodorant', 'perfume', 'talc',
      'powder', 'hair oil', 'vaseline', 'nivea', 'dove', 'pepsodent', 'sensodyne', 'razor',
      'shaving', 'soap', 'lux', 'lifebuoy', 'dettol', 'sanitary', 'whisper',
    ],
  },
  {
    category: 'Household & Cleaning',
    keywords: [
      'detergent', 'surf', 'ariel', 'tide', 'rin', 'wheel', 'vim', 'dishwash', 'pril',
      'harpic', 'lizol', 'phenyl', 'floor cleaner', 'glass cleaner', 'colin', 'bleach',
      'mop', 'broom', 'scrubber', 'sponge', 'garbage bag', 'foil', 'tissue', 'napkin',
      'mosquito', 'all out', 'good knight', 'hit', 'odonil', 'room freshener',
    ],
  },
  {
    category: 'Bathroom Essentials',
    keywords: ['bucket', 'mug', 'loofah', 'shower gel', 'body wash', 'handwash', 'toilet paper', 'tissue roll'],
  },
  {
    category: 'Baby Care',
    keywords: ['diaper', 'pampers', 'huggies', 'mamy poko', 'cerelac', 'baby soap', 'baby oil', 'baby powder', 'wipes', 'lactogen'],
  },
  {
    category: 'Pooja & Staples',
    keywords: [
      'agarbatti', 'incense', 'camphor', 'kapoor', 'diya', 'wick', 'cotton wick', 'kumkum',
      'vibhuti', 'sandalwood', 'chandan', 'dhoop', 'sambrani', 'sugar', 'jaggery', 'gud',
      'bella', 'sakkare', 'cheeni',
    ],
  },
  {
    category: 'Frozen & Ice Cream',
    keywords: ['ice cream', 'frozen', 'kwality', 'cornetto', 'kulfi', 'mccain', 'nuggets', 'frozen peas'],
  },
  {
    category: 'Meat & Seafood',
    keywords: ['chicken', 'mutton', 'fish', 'prawns', 'shrimp', 'meat', 'sausage', 'seafood'],
  },
  {
    category: 'Stationery',
    keywords: ['pen', 'pencil', 'eraser', 'sharpener', 'notebook', 'book', 'marker', 'glue', 'tape', 'scissors', 'ruler', 'stapler'],
  },
];

function stripPackSize(raw: string): string {
  return raw
    .replace(
      /\b\d+(\.\d+)?\s*(kg|kgs|g|gm|gms|gram|grams|l|ltr|ltrs|litre|litres|ml|pcs|pc|pack|packs|pkt|pkts|bottle|pouch|jar|tin|box|dozen|dz|unit|units|x\d+)\b/gi,
      ' '
    )
    .replace(
      /\b(pack of \d+|fresh|organic|premium|economy|family|jumbo|super|new|combo|offer|value)\b/gi,
      ' '
    )
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function toTitleCase(s: string): string {
  return s
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ')
    .slice(0, 48);
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 4500): Promise<T | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

type OffHit = {
  product_name?: string;
  image_front_url?: string;
  image_front_small_url?: string;
  brands?: string[] | string;
  countries_tags?: string[];
  code?: string;
};

type WikiResp = {
  query?: {
    pages?: Record<
      string,
      {
        title?: string;
        index?: number;
        thumbnail?: { source?: string; width?: number; height?: number };
      }
    >;
  };
};

async function queryWikiClient(term: string, limit = 5): Promise<Array<{ url: string; name: string }>> {
  const clean = term.trim();
  if (clean.length < 2) return [];
  const exactUrl = `https://en.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(clean)}&redirects=1&prop=pageimages&piprop=thumbnail&pithumbsize=480&format=json&origin=*`;
  const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrlimit=${Math.min(8, Math.max(2, limit))}&gsrsearch=${encodeURIComponent(clean)}&prop=pageimages&piprop=thumbnail&pithumbsize=480&format=json&origin=*`;
  const [exactData, searchData] = await Promise.all([
    fetchJsonWithTimeout<WikiResp>(exactUrl, 4200),
    fetchJsonWithTimeout<WikiResp>(searchUrl, 4200),
  ]);

  const queryLower = clean.toLowerCase();
  const queryWords = queryLower
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3);

  const seen = new Set<string>();
  const out: Array<{ url: string; name: string }> = [];

  const pushPages = (data: WikiResp | null, isExact: boolean) => {
    if (!data?.query?.pages) return;
    const pages = Object.values(data.query.pages).sort(
      (a, b) => (a.index ?? 99) - (b.index ?? 99)
    );
    for (const p of pages) {
      const title = (p.title ?? '').trim();
      const src = (p.thumbnail?.source ?? '').trim();
      if (!src || !title || seen.has(src)) continue;
      if (BANNED_WIKI_TITLE_RE.test(title)) continue;
      if (/\.svg(\.png)?(\?|$)/i.test(src)) continue;
      if (/ketchup/i.test(title) && !/ketchup|sauce/i.test(queryLower)) continue;
      if (!isExact && queryWords.length > 0 && !queryWords.some((w) => title.toLowerCase().includes(w))) {
        continue;
      }
      if (!src.startsWith('https://')) continue;
      seen.add(src);
      out.push({ url: src, name: title });
    }
  };

  pushPages(exactData, true);
  pushPages(searchData, false);
  return out;
}

const clientProductPhotoCache = new Map<string, { url: string | null; matchedName?: string; totalMatches: number; currentIndex: number }>();

/**
 * Pure browser product photo lookup (works on GitHub Pages with ZERO server needed!)
 * Uses CORS-enabled Open Food Facts & Wikipedia APIs and returns globally reachable HTTPS URLs.
 */
export async function findProductImageClient(
  rawQuery: string,
  skip = 0
): Promise<{
  url: string | null;
  matchedName?: string;
  totalMatches: number;
  currentIndex: number;
}> {
  const cleanedQuery = stripPackSize(rawQuery);
  if (cleanedQuery.length < 2) {
    return { url: null, totalMatches: 0, currentIndex: 0 };
  }
  const cacheKey = `${cleanedQuery.toLowerCase()}|${skip}`;
  const cached = clientProductPhotoCache.get(cacheKey);
  if (cached) return cached;

  const queryTokens = tokenize(cleanedQuery);
  const cleanedLower = cleanedQuery.toLowerCase();
  const queryHasSnackWord = UNRELATED_SNACK_RE.test(cleanedLower);
  const strippedWikiQuery = cleanedQuery
    .replace(/\bfresh\b|\borganic\b|\blocal\b|\bindian\b/gi, '')
    .trim();

  const offFetch = async (term: string) => {
    const url = `https://search.openfoodfacts.org/search?q=${encodeURIComponent(term)}&page_size=14&fields=product_name,image_front_url,image_front_small_url,brands,countries_tags,code`;
    const data = await fetchJsonWithTimeout<{ hits?: OffHit[] }>(url, 4500);
    return Array.isArray(data?.hits) ? data.hits : [];
  };

  const [initialHits, wikiCandidates] = await Promise.all([
    offFetch(cleanedQuery),
    queryWikiClient(strippedWikiQuery || cleanedQuery, 5),
  ]);

  const buildScored = (hits: OffHit[], tokens: string[]) => {
    const seen = new Set<string>();
    const out: Array<{ url: string; name: string; score: number }> = [];
    for (const hit of hits) {
      const candidateUrl =
        (typeof hit.image_front_url === 'string' && hit.image_front_url.trim()) ||
        (typeof hit.image_front_small_url === 'string' && hit.image_front_small_url.trim()) ||
        '';
      if (!candidateUrl || seen.has(candidateUrl) || !candidateUrl.startsWith('https://images.openfoodfacts.org')) {
        continue;
      }
      const prodName = (hit.product_name || '').trim();
      const brandStr = Array.isArray(hit.brands)
        ? hit.brands.join(' ')
        : typeof hit.brands === 'string'
          ? hit.brands
          : '';
      const candidateText = `${prodName} ${brandStr}`.toLowerCase();
      const candidateTokens = new Set(tokenize(candidateText));
      let matched = 0;
      let exactWordMatched = 0;
      for (const t of tokens) {
        if (candidateTokens.has(t)) {
          matched += 1;
          exactWordMatched += 1;
        } else if (candidateText.includes(t)) {
          matched += 0.6;
        }
      }
      if (tokens.length > 0 && matched === 0) continue;

      const snackPenalty =
        !queryHasSnackWord && tokens.length === 1 && UNRELATED_SNACK_RE.test(prodName) ? 75 : 0;
      const isIndianBarcode = typeof hit.code === 'string' && hit.code.startsWith('890');
      const isIndiaTag = Array.isArray(hit.countries_tags) && hit.countries_tags.includes('en:india');
      const exactNameBonus = prodName.toLowerCase() === cleanedLower ? 45 : 0;
      const exactRatio = tokens.length > 0 ? matched / tokens.length : 0.5;
      const lengthPenalty = Math.min(25, Math.abs(prodName.length - cleanedQuery.length) * 0.3);
      const score =
        exactRatio * 100 +
        exactWordMatched * 22 +
        exactNameBonus +
        (isIndianBarcode ? 35 : 0) +
        (isIndiaTag ? 22 : 0) -
        lengthPenalty -
        snackPenalty;

      seen.add(candidateUrl);
      out.push({ url: candidateUrl, name: prodName || cleanedQuery, score });
    }
    return out.sort((a, b) => b.score - a.score);
  };

  let scored = buildScored(initialHits, queryTokens);
  let usedAlias = false;
  if (
    queryTokens.length === 1 &&
    SINGLE_WORD_ALIASES[queryTokens[0]] &&
    (scored.length === 0 || scored[0].score < 135)
  ) {
    const alias = SINGLE_WORD_ALIASES[queryTokens[0]];
    const aliasHits = await offFetch(alias);
    const aliasScored = buildScored(aliasHits, tokenize(alias));
    if (aliasScored.length > 0) {
      scored = aliasScored;
      usedAlias = true;
    }
  } else if (scored.length === 0 && queryTokens.length >= 3) {
    const reduced = queryTokens.slice(-2).join(' ');
    const reducedHits = await offFetch(reduced);
    scored = buildScored(reducedHits, queryTokens.slice(-2));
  }

  const preferWikiFirst =
    !usedAlias &&
    queryTokens.length === 1 &&
    wikiCandidates.length > 0 &&
    wikiCandidates[0].name.toLowerCase() === cleanedLower &&
    (scored[0]?.score ?? 0) < 135;

  const merged = preferWikiFirst
    ? [
        ...wikiCandidates.map((w) => ({ url: w.url, name: w.name })),
        ...scored.filter((c) => c.score >= 80).map((c) => ({ url: c.url, name: c.name })),
      ]
    : [
        ...scored.map((c) => ({ url: c.url, name: c.name })),
        ...wikiCandidates.map((w) => ({ url: w.url, name: w.name })),
      ];

  if (merged.length === 0) {
    return { url: null, totalMatches: 0, currentIndex: 0 };
  }
  const idx = skip % merged.length;
  const pick = merged[idx];
  const result = {
    url: pick.url,
    matchedName: pick.name,
    totalMatches: merged.length,
    currentIndex: idx,
  };
  clientProductPhotoCache.set(cacheKey, result);
  return result;
}

const clientCategoryPhotoCache = new Map<string, string | null>();

export async function findCategoryImageClient(
  categoryName: string,
  imageQuery?: string
): Promise<string | null> {
  const clean = categoryName.trim();
  if (clean.length < 2) return null;
  const key = `${clean.toLowerCase()}|${(imageQuery || '').toLowerCase()}`;
  if (clientCategoryPhotoCache.has(key)) {
    return clientCategoryPhotoCache.get(key) ?? null;
  }
  const hits = await queryWikiClient(imageQuery?.trim() || clean, 4);
  const url = hits[0]?.url ?? null;
  clientCategoryPhotoCache.set(key, url);
  return url;
}

async function translateViaMyMemory(
  text: string,
  fromLang: 'en' | 'kn' | 'hi',
  toLang: 'en' | 'kn' | 'hi'
): Promise<string> {
  if (!text.trim() || fromLang === toLang) return text.trim();
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text.trim())}&langpair=${fromLang}|${toLang}`;
  const data = await fetchJsonWithTimeout<{ responseData?: { translatedText?: string } }>(url, 3600);
  const translated = data?.responseData?.translatedText?.trim();
  if (!translated || /MYMEMORY WARNING/i.test(translated)) return text.trim();
  return translated;
}

function guessCategoryFromText(text: string, existingCustomNames: string[]): {
  category: ProductCategory;
  isNewCategory: boolean;
} {
  const lower = text.toLowerCase();
  for (const rule of CATEGORY_KEYWORDS) {
    if (rule.keywords.some((kw) => lower.includes(kw))) {
      const builtIn = CATEGORIES.find((c) => c.id.toLowerCase() === rule.category.toLowerCase());
      if (builtIn) return { category: builtIn.id, isNewCategory: false };
    }
  }
  for (const customName of existingCustomNames) {
    const words = tokenize(customName);
    if (words.length > 0 && words.some((w) => lower.includes(w))) {
      return { category: customName as ProductCategory, isNewCategory: false };
    }
  }
  // Default to a sensible grocery category if none matched
  return { category: 'Spices & Masalas', isNewCategory: false };
}

export async function autoTranslateAndCategorizeClient(
  rawName: string,
  sourceLang: 'en' | 'kn' | 'hi',
  existingCustomNames: string[]
): Promise<{
  nameEn: string;
  nameKn: string;
  nameHi: string;
  searchQuery: string;
  category: ProductCategory | null;
  categoryKn: string;
  categoryHi: string;
  categoryImageQuery: string;
  isNewCategory: boolean;
  translated: boolean;
}> {
  const clean = rawName.trim();
  const [nameEn, nameKn, nameHi] = await Promise.all([
    sourceLang === 'en' ? Promise.resolve(clean) : translateViaMyMemory(clean, sourceLang, 'en'),
    sourceLang === 'kn' ? Promise.resolve(clean) : translateViaMyMemory(clean, sourceLang, 'kn'),
    sourceLang === 'hi' ? Promise.resolve(clean) : translateViaMyMemory(clean, sourceLang, 'hi'),
  ]);

  const combined = `${clean} ${nameEn}`.trim();
  const guess = guessCategoryFromText(combined, existingCustomNames);
  const builtInMeta = CATEGORIES.find(
    (c) => c.id.toLowerCase() === String(guess.category).toLowerCase()
  );

  return {
    nameEn: (nameEn || clean).slice(0, 120),
    nameKn: (nameKn || clean).slice(0, 120),
    nameHi: (nameHi || clean).slice(0, 120),
    searchQuery: stripPackSize(nameEn || clean) || clean,
    category: guess.category,
    categoryKn: builtInMeta?.labelKn || String(guess.category),
    categoryHi: String(guess.category),
    categoryImageQuery: toTitleCase(String(guess.category || nameEn || clean)),
    isNewCategory: guess.isNewCategory,
    translated: true,
  };
}

const recoveryInFlight = new Map<string, Promise<string | null>>();
const recoveryFailedKeys = new Set<string>();
const RECOVERY_STORAGE_KEY = 'kirana_recovered_img_v1:';

function normalizeRecoveryKey(productName: string): string {
  return productName
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

/**
 * Synchronously returns a previously recovered HTTPS product image URL if cached.
 */
export function getCachedRecoveredProductImage(productName: string): string | null {
  const clean = normalizeRecoveryKey(productName);
  if (clean.length < 2) return null;
  const key = clean.toLowerCase();
  try {
    const cached = localStorage.getItem(RECOVERY_STORAGE_KEY + key);
    if (cached && cached.startsWith('https://')) return cached;
  } catch {
    // Ignore storage errors
  }
  return null;
}

/**
 * Automatically recovers a broken server-generated `/assets/products/auto_*` image URL
 * when viewing the app from a static host (like GitHub Pages) by fetching a real HTTPS photo.
 * Uses an in-memory negative cache so missing items never trigger repeated network loops.
 */
export function recoverMissingProductImage(productName: string): Promise<string | null> {
  const clean = normalizeRecoveryKey(productName);
  if (clean.length < 2) return Promise.resolve(null);
  const key = clean.toLowerCase();

  const cached = getCachedRecoveredProductImage(clean);
  if (cached) return Promise.resolve(cached);

  if (recoveryFailedKeys.has(key)) return Promise.resolve(null);

  const existing = recoveryInFlight.get(key);
  if (existing) return existing;

  const promise = findProductImageClient(clean, 0)
    .then((res) => {
      if (res.url && res.url.startsWith('https://')) {
        try {
          localStorage.setItem(RECOVERY_STORAGE_KEY + key, res.url);
        } catch {
          // Ignore storage quota errors
        }
        return res.url;
      }
      recoveryFailedKeys.add(key);
      return null;
    })
    .catch(() => {
      recoveryFailedKeys.add(key);
      return null;
    })
    .finally(() => {
      recoveryInFlight.delete(key);
    });

  recoveryInFlight.set(key, promise);
  return promise;
}
