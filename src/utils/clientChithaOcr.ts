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

/**
 * Enhances a photo of a handwritten or printed grocery list on a white/lined page
 * for higher accuracy with Tesseract.js:
 * - Scales up small photos slightly (or caps huge ones at 1800px).
 * - Converts to grayscale and applies gentle local background flattening + contrast stretch
 *   so ink strokes pop against uneven lighting / notebook paper shadows.
 */
async function enhanceImageForTesseract(dataUrl: string): Promise<string> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return dataUrl;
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
    if (!natW || !natH) return dataUrl;

    const longest = Math.max(natW, natH);
    const scale =
      longest < 1000
        ? Math.min(2, 1200 / longest)
        : Math.min(1, 1800 / longest);

    const w = Math.max(1, Math.round(natW * scale));
    const h = Math.max(1, Math.round(natH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return dataUrl;

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);

    const imgData = ctx.getImageData(0, 0, w, h);
    const d = imgData.data;

    // Sample histogram to compute 5th (ink) and 92nd (paper) luminance percentiles
    const hist = new Uint32Array(256);
    for (let i = 0; i < d.length; i += 4) {
      const lum = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
      hist[lum]++;
    }
    const totalPixels = w * h;
    const lowTarget = totalPixels * 0.04;
    const highTarget = totalPixels * 0.90;

    let low = 0;
    let sum = 0;
    for (let i = 0; i < 256; i++) {
      sum += hist[i];
      if (sum >= lowTarget) {
        low = i;
        break;
      }
    }

    let high = 255;
    sum = 0;
    for (let i = 0; i < 256; i++) {
      sum += hist[i];
      if (sum >= highTarget) {
        high = i;
        break;
      }
    }

    const range = Math.max(24, high - low);
    for (let i = 0; i < d.length; i += 4) {
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      // Stretch contrast and gently lift paper tones toward clean white
      let norm = ((lum - low) / range) * 255;
      if (norm > 215) norm = 255;
      else if (norm < 45) norm = norm * 0.65;
      const val = Math.max(0, Math.min(255, Math.round(norm)));
      d[i] = val;
      d[i + 1] = val;
      d[i + 2] = val;
      d[i + 3] = 255;
    }

    ctx.putImageData(imgData, 0, 0);
    return canvas.toDataURL('image/png');
  } catch {
    return dataUrl;
  }
}

function normalizeOcrLine(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    // Strip leading bullets, checkboxes, list numbers, OCR stray symbols
    .replace(/^[\s\-–—•*·|~`'"+=()[\]{}:;<>\\/.]+/, '')
    .replace(/^\d{1,2}\s*[.):\-]\s*/, '')
    // Fix common OCR digit/letter confusions around weights & units
    .replace(/\b(\d+)\s*[oO]{2}\s*(g|gm|gms|ml)\b/gi, '$100 $2')
    .replace(/\b(\d+)[oO]\s*(g|gm|gms|ml)\b/gi, '$10 $2')
    .replace(/\b[lI|]\s*(kg|kgs|kilo|l|lt|ltr|litre|liter|pkt|pack|pcs?)\b/gi, '1 $1')
    .replace(/\b(\d+(?:\.\d+)?)\s*k9\b/gi, '$1 kg')
    .replace(/\b(\d+(?:\.\d+)?)\s*1tr\b/gi, '$1 ltr')
    .replace(/\b(\d+(?:\.\d+)?)\s*m1\b/gi, '$1 ml')
    .replace(/\b1\s*\/\s*2\s*(kg|l|ltr)\b/gi, '0.5 $1')
    .replace(/\b1\s*\/\s*4\s*(kg|l|ltr)\b/gi, '0.25 $1')
    .replace(/[_|~`^]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function isReadableGroceryLine(line: string): boolean {
  if (line.length < 2) return false;
  // Require at least 2 letter characters (Latin, Kannada, or Devanagari)
  const letters = line.match(/[A-Za-z\u0C80-\u0CFF\u0900-\u097F]/g);
  if (!letters || letters.length < 2) return false;
  return true;
}

/**
 * Splits raw OCR text into clean grocery items with extracted quantities and units.
 * Optionally snaps strong catalog matches to the clean catalogue product name.
 */
export function parseOcrTextToItems(
  rawText: string,
  catalog: Product[] = []
): ClientOcrItem[] {
  const splitLines = rawText
    .split(/\r?\n|;/)
    .flatMap((line) => {
      // Only split on comma when it looks like a list separator between words (not "1,000 g")
      if (line.includes(',') && !/\d,\d/.test(line)) {
        return line.split(',');
      }
      return [line];
    })
    .map(normalizeOcrLine)
    .filter(isReadableGroceryLine);

  const items: ClientOcrItem[] = [];
  const seenKeys = new Set<string>();

  for (const cleanedLine of splitLines) {
    const parsed = parseLineQuantity(cleanedLine);
    const rawName = (parsed.cleaned || cleanedLine).trim();
    if (!isReadableGroceryLine(rawName)) continue;

    let itemName = rawName;
    if (catalog.length > 0) {
      const matched = matchSingleQueryToProduct(rawName, catalog);
      if (matched) {
        itemName = matched.nameEn;
      }
    }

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

/**
 * Runs 100% client-side OCR in the browser using Tesseract.js (lazy-loaded).
 * Used automatically on static deployments such as GitHub Pages where `/api/ocr-chitha`
 * is unavailable, with zero server dependency or API key required.
 */
export async function runClientChithaOcr({
  dataUrl,
  speechLang = 'en-IN',
  catalog = [],
  onProgress,
}: ClientOcrOptions): Promise<{ items: ClientOcrItem[]; rawText: string }> {
  onProgress?.(5, 'Preparing image for reading...');
  const enhancedDataUrl = await enhanceImageForTesseract(dataUrl);

  onProgress?.(12, 'Loading on-device text reader...');
  const tesseractMod = await import('tesseract.js');
  const createWorker =
    tesseractMod.createWorker ??
    (tesseractMod as unknown as { default?: { createWorker?: typeof tesseractMod.createWorker } })
      .default?.createWorker;

  if (typeof createWorker !== 'function') {
    throw new Error('In-browser text reader failed to initialize.');
  }

  const logger = (m: { status?: string; progress?: number }) => {
    if (!onProgress) return;
    const status = (m.status || '').toLowerCase();
    const pct = typeof m.progress === 'number' ? Math.max(0, Math.min(1, m.progress)) : 0;
    if (status.includes('loading tesseract') || status.includes('initializing')) {
      onProgress(Math.round(12 + pct * 18), 'Loading on-device text reader...');
    } else if (status.includes('loading language')) {
      onProgress(Math.round(30 + pct * 25), 'Loading language pack...');
    } else if (status.includes('recognizing')) {
      onProgress(Math.round(55 + pct * 42), 'Reading grocery list...');
    }
  };

  const preferredLang = getTesseractLanguage(speechLang);
  let worker: Awaited<ReturnType<typeof createWorker>> | null = null;

  try {
    try {
      worker = await createWorker(preferredLang, undefined, { logger });
    } catch {
      // Fallback to English-only model if secondary language traineddata fails to load
      if (preferredLang !== 'eng') {
        worker = await createWorker('eng', undefined, { logger });
      } else {
        throw new Error(
          'Could not load the text reader language pack. Please check your internet connection and retry.'
        );
      }
    }

    const result = await worker.recognize(enhancedDataUrl);
    const rawText = (result?.data?.text || '').trim();
    onProgress?.(98, 'Matching recognized items...');

    let items = parseOcrTextToItems(rawText, catalog);

    // If enhanced high-contrast image yielded nothing, retry once on the original photo
    if (items.length === 0 && enhancedDataUrl !== dataUrl) {
      const retryResult = await worker.recognize(dataUrl);
      const retryText = (retryResult?.data?.text || '').trim();
      if (retryText) {
        items = parseOcrTextToItems(retryText, catalog);
        return { items, rawText: retryText };
      }
    }

    return { items, rawText };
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
