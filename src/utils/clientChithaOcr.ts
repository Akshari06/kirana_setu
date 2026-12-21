import type { Product } from '../data/products';
import type { SpeechLang } from '../types';
import { matchSingleQueryToProduct, parseLineQuantity } from './chithaMatcher';

export interface ClientOcrItem {
  rawText: string;
  itemName: string;
  quantityValue?: number;
  quantityUnit?: string;
}

export interface ClientOcrOptions {
  dataUrl: string;
  speechLang?: SpeechLang;
  catalog?: Product[];
  onProgress?: (percent: number, stage: string) => void;
}

export interface ClientOcrResult {
  items: ClientOcrItem[];
  rawText: string;
  unreadableHandwriting?: boolean;
  avgConfidence?: number;
}

interface RawOcrLine {
  text: string;
  confidence?: number;
}

interface PreparedVariant {
  label: string;
  image: string;
}

/**
 * Generates complementary grayscale variants optimized for paper grocery lists:
 * 1. `lineSuppressed`: gently removes thin horizontal ruled notebook lines and lifts paper shadows
 *    while preserving darker ink strokes (uses soft curve, no harsh clipping).
 * 2. `softGray`: clean shadow-normalized grayscale keeping anti-aliased cursive stroke continuity.
 */
async function buildPreprocessedVariants(dataUrl: string): Promise<PreparedVariant[]> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return [{ label: 'original', image: dataUrl }];
  }

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode image for OCR'));
      el.src = dataUrl;
    });

    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;
    if (!natW || !natH) return [{ label: 'original', image: dataUrl }];

    const longest = Math.max(natW, natH);
    const scale =
      longest < 1100 ? Math.min(2, 1400 / longest) : Math.min(1, 1800 / longest);

    const w = Math.max(1, Math.round(natW * scale));
    const h = Math.max(1, Math.round(natH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return [{ label: 'original', image: dataUrl }];

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);

    const src = ctx.getImageData(0, 0, w, h);
    const d = src.data;

    // Weight red/green slightly higher than blue so blue pen ink stays darker than faint blue notebook lines
    const gray = new Float32Array(w * h);
    const hist = new Uint32Array(256);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      const lum = Math.min(255, Math.max(0, 0.42 * d[i] + 0.44 * d[i + 1] + 0.14 * d[i + 2]));
      gray[p] = lum;
      hist[Math.round(lum)]++;
    }

    // Soft percentiles (2nd ink / 85th paper) so thin cursive strokes don't break apart
    const total = w * h;
    let low = 0;
    let high = 255;
    let acc = 0;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= total * 0.02) {
        low = i;
        break;
      }
    }
    acc = 0;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= total * 0.85) {
        high = i;
        break;
      }
    }
    const range = Math.max(40, high - low);

    // 1. Soft normalized grayscale variant
    const softOut = ctx.createImageData(w, h);
    const softGray = new Float32Array(w * h);
    for (let p = 0, i = 0; p < total; p++, i += 4) {
      let norm = ((gray[p] - low) / range) * 255;
      // Gentle lift near white only — preserve anti-aliased ink edges
      if (norm > 235) norm = 255;
      const val = Math.max(0, Math.min(255, Math.round(norm)));
      softGray[p] = val;
      softOut.data[i] = val;
      softOut.data[i + 1] = val;
      softOut.data[i + 2] = val;
      softOut.data[i + 3] = 255;
    }
    ctx.putImageData(softOut, 0, 0);
    const softUrl = canvas.toDataURL('image/png');

    // 2. Horizontal ruled-line suppressed variant (lifts faint notebook rules)
    const rowMeans = new Float32Array(h);
    for (let y = 0; y < h; y++) {
      const rowOffset = y * w;
      let sum = 0;
      for (let x = 0; x < w; x++) sum += softGray[rowOffset + x];
      rowMeans[y] = sum / w;
    }

    const lineOut = ctx.createImageData(w, h);
    for (let y = 0; y < h; y++) {
      // Compare row mean with neighbors +/- 4px to spot thin horizontal notebook rules
      const yUp = Math.max(0, y - 4);
      const yDn = Math.min(h - 1, y + 4);
      const bgRef = (rowMeans[yUp] + rowMeans[yDn]) * 0.5;
      const rowIsRuledLine = bgRef - rowMeans[y] > 6 && rowMeans[y] > 145;
      const rowOffset = y * w;

      for (let x = 0; x < w; x++) {
        const p = rowOffset + x;
        let val = softGray[p];
        if (rowIsRuledLine && val > 105) {
          // Only lift light/mid-grey horizontal rule pixels, keeping dark ink strokes
          val = Math.min(255, val + (bgRef - rowMeans[y]) * 2.2 + 30);
        } else if (val > 218) {
          val = 255;
        }
        const byte = Math.max(0, Math.min(255, Math.round(val)));
        const idx = p * 4;
        lineOut.data[idx] = byte;
        lineOut.data[idx + 1] = byte;
        lineOut.data[idx + 2] = byte;
        lineOut.data[idx + 3] = 255;
      }
    }
    ctx.putImageData(lineOut, 0, 0);
    const lineSuppressedUrl = canvas.toDataURL('image/png');

    return [
      { label: 'lineSuppressed', image: lineSuppressedUrl },
      { label: 'softGray', image: softUrl },
      { label: 'original', image: dataUrl },
    ];
  } catch {
    return [{ label: 'original', image: dataUrl }];
  }
}

function normalizeOcrLine(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/^[\s\-–—•*·|~`'"+=()[\]{}:;<>\\/.]+/, '')
    .replace(/^\d{1,2}\s*[.):\-]\s*/, '')
    .replace(/\b(\d+)\s*[oO]{2}\s*(g|gm|gms|ml)\b/gi, '$100 $2')
    .replace(/\b(\d+)[oO]\s*(g|gm|gms|ml)\b/gi, '$10 $2')
    .replace(/\b[lI|]\s*(kg|kgs|kilo|l|lt|ltr|litre|liter|pkt|pack|pcs?)\b/gi, '1 $1')
    .replace(/\b(\d+(?:\.\d+)?)\s*k9\b/gi, '$1 kg')
    .replace(/\b(\d+(?:\.\d+)?)\s*[1lI]tr\b/gi, '$1 ltr')
    .replace(/\b(\d+(?:\.\d+)?)\s*m[1lI]\b/gi, '$1 ml')
    .replace(/\b1\s*\/\s*2\s*(kg|l|ltr)\b/gi, '0.5 $1')
    .replace(/\b1\s*\/\s*4\s*(kg|l|ltr)\b/gi, '0.25 $1')
    .replace(/[_|~`^]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function isReadableGroceryLine(line: string): boolean {
  if (line.length < 3) return false;
  const letters = line.match(/[A-Za-z\u0C80-\u0CFF\u0900-\u097F]/g);
  if (!letters || letters.length < 3) return false;
  return true;
}

/**
 * Detects classic OCR noise soup (e.g. `tad / " aq / [1a -`, `// A N G - 4`, `TS . - 3`)
 * so unreadable handwriting is never dumped into the customer's grocery list as fake items.
 */
function isLikelyGarbageLine(line: string): boolean {
  const nonSpace = line.replace(/\s+/g, '');
  if (nonSpace.length < 3) return true;

  // Excessive stray punctuation / bracket / slash characters
  const junkSymbols = (nonSpace.match(/[/\\"'`[\]{}|<>~^*_=+]/g) || []).length;
  if (junkSymbols / nonSpace.length > 0.16) return true;

  // Mostly disconnected single-character tokens (e.g. "A N G - 4", "i / H a c a")
  const tokens = line.split(/\s+/).filter(Boolean);
  const singleCharTokens = tokens.filter((t) => t.replace(/[^A-Za-z0-9]/g, '').length <= 1).length;
  if (tokens.length >= 3 && singleCharTokens / tokens.length >= 0.55) return true;

  // Too many digits/symbols relative to letters
  const letters = (nonSpace.match(/[A-Za-z\u0C80-\u0CFF\u0900-\u097F]/g) || []).length;
  if (letters / nonSpace.length < 0.5) return true;

  // Pure consonant gibberish (Latin-only short token with no vowels, unless known unit/word)
  if (/^[A-Za-z]+$/.test(nonSpace) && nonSpace.length <= 4 && !/[aeiouAEIOU]/.test(nonSpace)) {
    return true;
  }

  return false;
}

function normalizeForFuzzy(text: string): string {
  return text
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/rn/g, 'm')
    .replace(/cl/g, 'd')
    .replace(/vv/g, 'w')
    .replace(/0/g, 'o')
    .replace(/[1|]/g, 'l')
    .replace(/5/g, 's')
    .replace(/9/g, 'g')
    .replace(/[^a-z\u0C80-\u0CFF\u0900-\u097F\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = new Uint16Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n];
}

function tokenSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen < 3) return 0;
  return 1 - editDistance(a, b) / maxLen;
}

function findFuzzyCatalogMatch(query: string, catalog: Product[]): Product | null {
  const exact = matchSingleQueryToProduct(query, catalog);
  if (exact) return exact;

  const qNorm = normalizeForFuzzy(query);
  if (qNorm.length < 4) return null;
  const qTokens = qNorm.split(' ').filter((t) => t.length >= 3);
  if (qTokens.length === 0) return null;

  let bestProduct: Product | null = null;
  let bestScore = 0;

  for (const prod of catalog) {
    const pNorm = normalizeForFuzzy(prod.nameEn);
    if (!pNorm) continue;
    const pTokens = pNorm.split(' ').filter((t) => t.length >= 3);
    if (pTokens.length === 0) continue;

    // Require strong token overlap so unrelated gibberish never snaps to a product
    let matchedWeight = 0;
    let totalStrong = 0;
    for (const qt of qTokens) {
      let bestTok = 0;
      for (const pt of pTokens) {
        const sim = tokenSimilarity(qt, pt);
        if (sim > bestTok) bestTok = sim;
      }
      if (bestTok >= 0.72) {
        matchedWeight += bestTok;
        totalStrong++;
      }
    }

    if (totalStrong === 0) continue;
    const coverage = matchedWeight / qTokens.length;
    const minRequired = qTokens.length === 1 ? 0.78 : 0.68;
    if (coverage >= minRequired && coverage > bestScore) {
      bestScore = coverage;
      bestProduct = prod;
    }
  }

  return bestProduct;
}

/**
 * Splits raw OCR text into clean grocery items with extracted quantities and units.
 * Filters out obvious OCR punctuation/noise soup and snaps strong matches to catalog items.
 */
export function parseOcrTextToItems(
  rawText: string,
  catalog: Product[] = [],
  rawLines?: RawOcrLine[]
): ClientOcrItem[] {
  const scoredLines: RawOcrLine[] =
    rawLines && rawLines.length > 0
      ? rawLines
      : rawText.split(/\r?\n|;/).map((text) => ({ text }));

  const expanded: RawOcrLine[] = [];
  for (const entry of scoredLines) {
    const line = entry.text || '';
    if (line.includes(',') && !/\d,\d/.test(line)) {
      for (const part of line.split(',')) {
        expanded.push({ text: part, confidence: entry.confidence });
      }
    } else {
      expanded.push(entry);
    }
  }

  const items: ClientOcrItem[] = [];
  const seenKeys = new Set<string>();

  for (const entry of expanded) {
    const cleanedLine = normalizeOcrLine(entry.text);
    if (!isReadableGroceryLine(cleanedLine)) continue;

    const parsed = parseLineQuantity(cleanedLine);
    const rawName = (parsed.cleaned || cleanedLine).trim();
    if (!isReadableGroceryLine(rawName)) continue;

    const matched = catalog.length > 0 ? findFuzzyCatalogMatch(rawName, catalog) : null;
    const lineConf = typeof entry.confidence === 'number' ? entry.confidence : undefined;

    if (!matched) {
      if (isLikelyGarbageLine(cleanedLine) || isLikelyGarbageLine(rawName)) {
        continue;
      }
      if (lineConf !== undefined && lineConf < 42) {
        continue;
      }
    }

    const itemName = matched ? matched.nameEn : rawName;
    const dedupeKey = `${itemName.toLowerCase()}|${parsed.qtyValue}|${parsed.qtyUnit.toLowerCase()}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    items.push({
      rawText: cleanedLine,
      itemName,
      quantityValue: parsed.qtyValue,
      quantityUnit: parsed.qtyUnit,
    });
  }

  return items;
}

function getTesseractLanguage(speechLang?: SpeechLang): string {
  if (speechLang === 'kn-IN') return 'kan+eng';
  if (speechLang === 'hi-IN') return 'hin+eng';
  return 'eng';
}

function extractLinesFromPage(page: {
  text?: string;
  confidence?: number;
  blocks?: Array<{
    paragraphs?: Array<{
      lines?: Array<{ text?: string; confidence?: number }>;
    }>;
  }> | null;
}): RawOcrLine[] {
  const lines: RawOcrLine[] = [];
  if (Array.isArray(page.blocks)) {
    for (const block of page.blocks) {
      if (!Array.isArray(block.paragraphs)) continue;
      for (const para of block.paragraphs) {
        if (!Array.isArray(para.lines)) continue;
        for (const line of para.lines) {
          const text = (line.text || '').trim();
          if (text) {
            lines.push({
              text,
              confidence: typeof line.confidence === 'number' ? line.confidence : undefined,
            });
          }
        }
      }
    }
  }
  if (lines.length === 0 && page.text) {
    for (const text of page.text.split(/\r?\n/)) {
      const trimmed = text.trim();
      if (trimmed) lines.push({ text: trimmed, confidence: page.confidence });
    }
  }
  return lines;
}

/**
 * Runs multi-pass client-side OCR in the browser using Tesseract.js (lazy-loaded).
 * Suppresses ruled notebook lines, scores multiple preprocessing passes by catalog matches
 * & confidence, filters OCR noise, and clearly reports unreadable handwriting instead of
 * dumping garbage symbols into the grocery list.
 */
export async function runClientChithaOcr({
  dataUrl,
  speechLang = 'en-IN',
  catalog = [],
  onProgress,
}: ClientOcrOptions): Promise<ClientOcrResult> {
  onProgress?.(5, 'Preparing image for reading...');
  const variants = await buildPreprocessedVariants(dataUrl);

  onProgress?.(14, 'Loading on-device text reader...');
  const tesseractMod = await import('tesseract.js');
  const createWorker =
    tesseractMod.createWorker ??
    (tesseractMod as unknown as { default?: { createWorker?: typeof tesseractMod.createWorker } })
      .default?.createWorker;
  const psmSingleBlock =
    tesseractMod.PSM?.SINGLE_BLOCK ??
    (tesseractMod as unknown as { default?: { PSM?: { SINGLE_BLOCK?: string } } }).default?.PSM
      ?.SINGLE_BLOCK ??
    '6';

  if (typeof createWorker !== 'function') {
    throw new Error('In-browser text reader failed to initialize.');
  }

  let passIndex = 0;
  const logger = (m: { status?: string; progress?: number }) => {
    if (!onProgress) return;
    const status = (m.status || '').toLowerCase();
    const pct = typeof m.progress === 'number' ? Math.max(0, Math.min(1, m.progress)) : 0;
    if (status.includes('loading tesseract') || status.includes('initializing')) {
      onProgress(Math.round(14 + pct * 16), 'Loading on-device text reader...');
    } else if (status.includes('loading language')) {
      onProgress(Math.round(30 + pct * 20), 'Loading language pack...');
    } else if (status.includes('recognizing')) {
      const slice = 45 / Math.max(1, variants.length);
      onProgress(
        Math.round(50 + passIndex * slice + pct * slice),
        'Reading grocery list...'
      );
    }
  };

  const preferredLang = getTesseractLanguage(speechLang);
  let worker: Awaited<ReturnType<typeof createWorker>> | null = null;

  try {
    try {
      worker = await createWorker(preferredLang, undefined, { logger });
    } catch {
      if (preferredLang !== 'eng') {
        worker = await createWorker('eng', undefined, { logger });
      } else {
        throw new Error(
          'Could not load the text reader language pack. Please check your internet connection and retry.'
        );
      }
    }

    try {
      await worker.setParameters({
        tessedit_pageseg_mode: psmSingleBlock as typeof tesseractMod.PSM.SINGLE_BLOCK,
        preserve_interword_spaces: '1',
        user_defined_dpi: '300',
      });
    } catch {
      // Continue with defaults if worker rejects optional parameters
    }

    let best: {
      score: number;
      items: ClientOcrItem[];
      rawText: string;
      matchedCount: number;
      avgConfidence: number;
      totalRawLines: number;
    } | null = null;

    for (let i = 0; i < variants.length; i++) {
      passIndex = i;
      const variant = variants[i];
      const result = await worker.recognize(
        variant.image,
        { rotateAuto: true },
        { text: true, blocks: true }
      );
      const rawText = (result?.data?.text || '').trim();
      const rawLines = extractLinesFromPage(result?.data || {});
      const avgConfidence =
        typeof result?.data?.confidence === 'number' ? result.data.confidence : 0;

      const items = parseOcrTextToItems(rawText, catalog, rawLines);
      const matchedCount =
        catalog.length > 0
          ? items.filter((it) => Boolean(findFuzzyCatalogMatch(it.itemName, catalog))).length
          : 0;
      const droppedCount = Math.max(0, rawLines.length - items.length);

      const score =
        matchedCount * 65 + items.length * 10 + avgConfidence * 0.45 - droppedCount * 12;

      if (!best || score > best.score) {
        best = {
          score,
          items,
          rawText,
          matchedCount,
          avgConfidence,
          totalRawLines: rawLines.length,
        };
      }

      // Early exit when we already got strong, high-confidence matches
      if (matchedCount >= 3 && avgConfidence >= 72) {
        break;
      }
    }

    onProgress?.(98, 'Matching recognized items...');

    if (!best || best.items.length === 0) {
      return {
        items: [],
        rawText: '',
        unreadableHandwriting: (best?.totalRawLines ?? 0) > 0,
        avgConfidence: best?.avgConfidence ?? 0,
      };
    }

    // If zero items matched the catalog AND confidence is poor, flag as unreadable handwriting
    // rather than showing misleading OCR noise as fake grocery items.
    if (catalog.length > 0 && best.matchedCount === 0 && best.avgConfidence < 55) {
      return {
        items: [],
        rawText: '',
        unreadableHandwriting: true,
        avgConfidence: best.avgConfidence,
      };
    }

    return {
      items: best.items,
      rawText: best.rawText,
      avgConfidence: best.avgConfidence,
    };
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        // Ignore termination cleanup errors
      }
    }
  }
}
