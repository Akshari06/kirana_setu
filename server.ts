import 'dotenv/config';
import crypto from 'crypto';
import { execFile } from 'child_process';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveServerPort(): number {
  const portFlagIdx = process.argv.indexOf('--port');
  if (portFlagIdx !== -1 && process.argv[portFlagIdx + 1]) {
    const cliPort = Number(process.argv[portFlagIdx + 1]);
    if (Number.isInteger(cliPort) && cliPort > 0 && cliPort < 65536) {
      return cliPort;
    }
  }
  const envPort = Number(process.env.PORT);
  const nginxPort = Number(process.env.NGINX_PORT);
  const defaultAppPort = Number(process.env.DEFAULT_APP_PORT) || 3000;
  // Behind the Cloud Run Nginx proxy (PORT=8080, NGINX_PORT=8080), Express must bind to DEFAULT_APP_PORT (3000)
  if (
    Number.isInteger(envPort) &&
    envPort > 0 &&
    envPort < 65536 &&
    (!Number.isInteger(nginxPort) || envPort !== nginxPort)
  ) {
    return envPort;
  }
  return defaultAppPort;
}

const PORT = resolveServerPort();

process.on('unhandledRejection', (reason) => {
  console.error('[KiranaSetu] Unhandled promise rejection:', reason);
});

process.on('uncaughtException', (err) => {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (
    code === 'EPIPE' ||
    code === 'ECONNRESET' ||
    code === 'ERR_STREAM_WRITE_AFTER_END' ||
    code === 'ERR_STREAM_DESTROYED'
  ) {
    console.warn(`[KiranaSetu] Ignored transient socket error (${code}):`, err.message);
    return;
  }
  console.error('[KiranaSetu] Uncaught exception:', err);
});
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

// Max ~12MB base64 payload (~9MB binary image after client-side normalization)
const MAX_BASE64_LENGTH = 12 * 1024 * 1024;
// Max ~20MB binary PDF (~27MB base64)
const MAX_PDF_BINARY_BYTES = 20 * 1024 * 1024;

const PDF_GROCERY_CATEGORIES = [
  'Rice & Grains',
  'Atta & Flour',
  'Pulses & Dals',
  'Edible Oils & Ghee',
  'Spices & Masalas',
  'Biscuits & Bakery',
  'Snacks & Namkeen',
  'Chocolates',
  'Tea, Coffee & Milk Powder',
  'Sauces & Spreads',
  'Breakfast & Cereals',
  'Dry Fruits & Nuts',
  'Personal Care',
  'Household & Cleaning',
  'Pooja & Staples',
  'Baby Care',
  'Bathroom Essentials',
  'Needs Classification',
  'Needs Review',
] as const;

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function runGeminiOcrWithFallback(
  ai: GoogleGenAI,
  normalizedMime: string,
  cleanBase64: string,
  prompt: string
) {
  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      items: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            rawText: {
              type: Type.STRING,
              description: 'Exact text transcribed from the list line.',
            },
            itemName: {
              type: Type.STRING,
              description:
                'Clean normalized grocery product name without weight/quantity.',
            },
            quantityValue: {
              type: Type.NUMBER,
              description:
                'Numeric quantity written on the list (e.g. 2 for 2 kg, 500 for 500 g, 0.5 for 1/2 kg, 1 if omitted).',
            },
            quantityUnit: {
              type: Type.STRING,
              description:
                'Unit written on the list normalized to kg, g, L, ml, pkt, pcs, or empty string if omitted.',
            },
          },
          required: ['rawText', 'itemName', 'quantityValue', 'quantityUnit'],
        },
      },
    },
    required: ['items'],
  };

  const parts = [
    {
      inlineData: {
        mimeType: normalizedMime,
        data: cleanBase64,
      },
    },
    { text: prompt },
  ];

  // Try primary model gemini-4-hydrogen first, then automatically fall back to gemini-3.5-flash-lite
  // on transient 503 UNAVAILABLE / high-demand spikes.
  const attempts: Array<{ model: string; useThinking: boolean }> = [
    { model: 'gemini-4-hydrogen', useThinking: true },
    { model: 'gemini-3.5-flash-lite', useThinking: false },
    { model: 'gemini-3.5-flash-lite', useThinking: false },
  ];

  let lastErr: unknown = null;
  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    try {
      const response = await ai.models.generateContent({
        model: attempt.model,
        contents: { parts },
        config: {
          ...(attempt.useThinking
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
            : {}),
          responseMimeType: 'application/json',
          responseSchema,
        },
      });
      return response;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      // Do not retry auth/quota errors
      if (
        msg.includes('API_KEY_INVALID') ||
        msg.includes('PERMISSION_DENIED') ||
        msg.includes('RESOURCE_EXHAUSTED')
      ) {
        throw err;
      }
      // Small backoff before fallback attempt
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw lastErr;
}

interface GeminiPdfProductDetection {
  box_2d?: number[];
  productName?: string;
  brandName?: string;
  productType?: string;
  category?: string;
  subcategory?: string;
  packageSize?: string;
  price?: number | null;
  confidence?: number;
  needsReview?: boolean;
  notes?: string;
}

async function runGeminiPdfPageRecognition(
  ai: GoogleGenAI,
  jpgBase64: string,
  pageNumber: number
): Promise<GeminiPdfProductDetection[]> {
  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      items: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            box_2d: {
              type: Type.ARRAY,
              items: { type: Type.NUMBER },
              description:
                'Tight bounding box [ymin, xmin, ymax, xmax] normalized 0..1000 around ONE individual product package/photo.',
            },
            productName: {
              type: Type.STRING,
              description:
                'Clear customer-facing grocery product name (without inventing unreadable details).',
            },
            brandName: {
              type: Type.STRING,
              description:
                'Exact visible brand name on the package (e.g., Cadbury, Pepsi, Tata, Everest, Maggi). Return empty string "" if brand is not clearly legible — NEVER guess or invent a brand.',
            },
            productType: {
              type: Type.STRING,
              description: 'Short product type (e.g., Biscuit, Cooking Oil, Masala, Noodles, Juice).',
            },
            category: {
              type: Type.STRING,
              description: `Best matching grocery category from: ${PDF_GROCERY_CATEGORIES.join(', ')}.`,
            },
            subcategory: {
              type: Type.STRING,
              description: 'Specific subcategory (e.g., Potato Chips, Mango Juice, Instant Noodles, Whole Wheat Atta).',
            },
            packageSize: {
              type: Type.STRING,
              description:
                'Visible package size or weight/volume if printed (e.g., "500 g", "1 L", "250 ml"), or empty string "" if not clearly visible.',
            },
            price: {
              type: Type.NUMBER,
              nullable: true,
              description:
                'Numeric price/MRP ONLY if explicitly printed on the page for this product; otherwise null. NEVER invent a price.',
            },
            confidence: {
              type: Type.NUMBER,
              description: 'Recognition confidence from 0.0 to 1.0.',
            },
            needsReview: {
              type: Type.BOOLEAN,
              description:
                'True if the product label/brand/variant is partially obscured, blurry, or ambiguous.',
            },
            notes: {
              type: Type.STRING,
              description: 'Brief note if anything needs owner review.',
            },
          },
          required: [
            'box_2d',
            'productName',
            'brandName',
            'productType',
            'category',
            'subcategory',
            'packageSize',
            'confidence',
            'needsReview',
          ],
        },
      },
    },
    required: ['items'],
  };

  const prompt = [
    `You are an AI grocery product catalog vision analyzer inspecting page ${pageNumber} of a Kirana store catalog PDF.`,
    'Identify EVERY individual grocery product photograph or package visible on this page.',
    'If the page shows multiple products (for example 2, 4, or 6 products), return a SEPARATE entry with its own tight [ymin, xmin, ymax, xmax] bounding box (normalized 0..1000) for EACH product.',
    'Keep each bounding box tightly around ONE product so neighboring packages are excluded.',
    'Rules:',
    '1. NEVER invent brand names, package weights, or prices. If a brand is covered or unreadable, set brandName to "" and needsReview to true.',
    '2. Set price to null unless an MRP or selling price is clearly printed for that specific product.',
    `3. Choose category strictly from: ${PDF_GROCERY_CATEGORIES.join(', ')}.`,
    '4. If a product cannot be identified confidently, use "Other Grocery Products" or "Needs Review" and set needsReview to true.',
    '5. Ignore purely decorative background badges/headers that are not grocery products; extract actual product photos.',
  ].join('\n');

  const parts = [
    {
      inlineData: {
        mimeType: 'image/jpeg',
        data: jpgBase64,
      },
    },
    { text: prompt },
  ];

  const attempts: Array<{ model: string; useThinking: boolean }> = [
    { model: 'gemini-4-hydrogen', useThinking: true },
    { model: 'gemini-3.5-flash-lite', useThinking: false },
  ];

  let lastErr: unknown = null;
  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    try {
      const response = await ai.models.generateContent({
        model: attempt.model,
        contents: { parts },
        config: {
          ...(attempt.useThinking
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
            : {}),
          responseMimeType: 'application/json',
          responseSchema,
        },
      });
      const rawJson = (response.text ?? '{"items":[]}')
        .trim()
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/```$/i, '')
        .trim();
      const parsed = JSON.parse(rawJson) as {
        items?: GeminiPdfProductDetection[];
      };
      return Array.isArray(parsed.items) ? parsed.items : [];
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.includes('API_KEY_INVALID') ||
        msg.includes('PERMISSION_DENIED') ||
        msg.includes('RESOURCE_EXHAUSTED')
      ) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 350 * (i + 1)));
    }
  }
  throw lastErr;
}

function normalizeGroceryCategory(rawCat: unknown, confidence: number): string {
  const clean = String(rawCat ?? '').trim();
  const matched = PDF_GROCERY_CATEGORIES.find(
    (c) => c.toLowerCase() === clean.toLowerCase()
  );
  if (confidence < 0.45) {
    return 'Needs Review';
  }
  if (matched) return matched;
  if (confidence < 0.6) return 'Other Grocery Products';
  return clean.length >= 2 && clean.length <= 80
    ? clean
    : 'Other Grocery Products';
}

function sanitizeFilenameSlug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 32) || 'product'
  );
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);

  // Clean CORS & preflight support for /api/* behind Cloud Run / Nginx
  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use('/api/catalog/process-pdf', express.json({ limit: '32mb' }));
  app.use(express.json({ limit: '14mb' }));

  const tmpAssetsRoot = path.join('/tmp', 'kiranasetu-assets');
  async function ensureWritableAssetSubdir(
    subdir: 'payment-proofs' | 'products' | 'categories'
  ): Promise<string> {
    const primaryDir = path.resolve(__dirname, 'public', 'assets', subdir);
    try {
      await fs.promises.mkdir(primaryDir, { recursive: true });
      await fs.promises.access(primaryDir, fs.constants.W_OK);
      return primaryDir;
    } catch {
      const fallbackDir = path.join(tmpAssetsRoot, subdir);
      await fs.promises.mkdir(fallbackDir, { recursive: true });
      return fallbackDir;
    }
  }

  // Serve public/assets and runtime /tmp fallback directly so uploaded payment proofs & catalog assets resolve immediately
  app.use('/assets', express.static(path.resolve(__dirname, 'public', 'assets')));
  app.use('/assets', express.static(tmpAssetsRoot));

  // Load Firebase config from firebase-applet-config.json for server-side ID token & Firestore ownership verification
  let firebaseWebApiKey = '';
  let firebaseProjectId = '';
  let firebaseDatabaseId = '(default)';
  try {
    const fbCfgPath = path.resolve(__dirname, 'firebase-applet-config.json');
    if (fs.existsSync(fbCfgPath)) {
      const parsedCfg = JSON.parse(fs.readFileSync(fbCfgPath, 'utf8')) as {
        apiKey?: string;
        projectId?: string;
        firestoreDatabaseId?: string;
      };
      firebaseWebApiKey = String(parsedCfg.apiKey ?? '').trim();
      firebaseProjectId = String(parsedCfg.projectId ?? '').trim();
      firebaseDatabaseId =
        String(parsedCfg.firestoreDatabaseId ?? '').trim() || '(default)';
    }
  } catch {
    firebaseWebApiKey = '';
    firebaseProjectId = '';
    firebaseDatabaseId = '(default)';
  }

  const REGISTERED_SHOPS_META = [
    {
      shopId: 'malgudi-angadi',
      nameEn: 'Malgudi Angadi',
      nameKn: 'ಮಾಲ್ಗುಡಿ ಅಂಗಡಿ',
      areaEn: 'Gandhi Bazaar, Shivamogga',
      lat: 13.9248,
      lng: 75.5681,
      defaultOpeningTime: '07:00',
      defaultClosingTime: '21:30',
      defaultDeliveryRadiusKm: 3,
    },
    {
      shopId: 'akki-bele-house',
      nameEn: 'Akki & Bele House',
      nameKn: 'ಅಕ್ಕಿ & ಬೇಳೆ ಹೌಸ್',
      areaEn: 'Durgigudi Main Rd, Shivamogga',
      lat: 13.9389,
      lng: 75.5539,
      defaultOpeningTime: '06:30',
      defaultClosingTime: '21:00',
      defaultDeliveryRadiusKm: 3.5,
    },
    {
      shopId: 'sakkare-spice',
      nameEn: 'Sakkare & Spice',
      nameKn: 'ಸಕ್ಕರೆ & ಸ್ಪೈಸ್',
      areaEn: 'Vinoba Nagar, Shivamogga',
      lat: 13.9316,
      lng: 75.5634,
      defaultOpeningTime: '08:00',
      defaultClosingTime: '21:30',
      defaultDeliveryRadiusKm: 2.5,
    },
    {
      shopId: 'chitha-express',
      nameEn: 'Chitha Express Kirana',
      nameKn: 'ಚೀಟಿ ಎಕ್ಸ್‌ಪ್ರೆಸ್ ಕಿರಾಣಿ',
      areaEn: 'Vidyanagar, Shivamogga',
      lat: 13.9347,
      lng: 75.5738,
      defaultOpeningTime: '07:30',
      defaultClosingTime: '22:00',
      defaultDeliveryRadiusKm: 4,
    },
  ] as const;

  const SHOP_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
  const isValidShopSlug = (id: unknown): id is string =>
    typeof id === 'string' &&
    id.length >= 3 &&
    id.length <= 64 &&
    SHOP_SLUG_REGEX.test(id);

  function computeServerDistanceKm(
    lat1: number,
    lng1: number,
    lat2: number,
    lng2: number
  ): number {
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) *
        Math.cos(toRad(lat2)) *
        Math.sin(dLng / 2) *
        Math.sin(dLng / 2);
    return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
  }

  function getIstClock(now: Date = new Date()): { dateStr: string; minutes: number } {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(now);
      const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
      const rawH = Number(get('hour'));
      const h = rawH === 24 ? 0 : rawH;
      const m = Number(get('minute'));
      return {
        dateStr: `${get('year')}-${get('month')}-${get('day')}`,
        minutes: (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0),
      };
    } catch {
      const istMs = now.getTime() + 330 * 60 * 1000;
      const d = new Date(istMs);
      return {
        dateStr: d.toISOString().slice(0, 10),
        minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
      };
    }
  }

  function parseHHMMToMin(hhmm: string): number {
    const [h, m] = hhmm.split(':').map(Number);
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
  }

  function formatMin12h(totalMin: number): string {
    const clamped = ((Math.round(totalMin) % 1440) + 1440) % 1440;
    const h24 = Math.floor(clamped / 60);
    const m = clamped % 60;
    const period = h24 >= 12 ? 'PM' : 'AM';
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    return `${h12}:${String(m).padStart(2, '0')} ${period}`;
  }

  function isShopOpenInIst(
    openingTime: string,
    closingTime: string,
    manualStatus: string,
    now: Date = new Date()
  ): boolean {
    if (manualStatus === 'open') return true;
    if (manualStatus === 'closed') return false;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(openingTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(closingTime)) {
      return true;
    }
    const openMin = parseHHMMToMin(openingTime);
    const closeMin = parseHHMMToMin(closingTime);
    if (openMin === closeMin) return false;
    const { minutes: nowMin } = getIstClock(now);
    if (closeMin > openMin) {
      return nowMin >= openMin && nowMin < closeMin;
    }
    return nowMin >= openMin || nowMin < closeMin;
  }

  function isServerValidSlot(
    dateStr: string,
    slotLabel: string,
    openingTime: string,
    closingTime: string,
    now: Date = new Date()
  ): boolean {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !slotLabel) return false;
    const { dateStr: todayStr, minutes: nowMin } = getIstClock(now);
    if (dateStr < todayStr) return false;
    const [ty, tm, td] = todayStr.split('-').map(Number);
    const maxDate = new Date(Date.UTC(ty, (tm || 1) - 1, (td || 1) + 7))
      .toISOString()
      .slice(0, 10);
    if (dateStr > maxDate) return false;

    const openMin = parseHHMMToMin(openingTime);
    const rawCloseMin = parseHHMMToMin(closingTime);
    if (openMin === rawCloseMin) return false;
    const closeMin = rawCloseMin > openMin ? rawCloseMin : 23 * 60 + 45;

    let cursor = openMin;
    while (cursor < closeMin) {
      const nextEnd = Math.min(closeMin, cursor + 60);
      if (nextEnd - cursor >= 20) {
        const isFutureEnough = dateStr > todayStr || nextEnd > nowMin + 30;
        if (isFutureEnough) {
          const candidate = `${formatMin12h(cursor)} – ${formatMin12h(nextEnd)}`;
          if (candidate === slotLabel) return true;
        }
      }
      cursor = nextEnd;
    }
    return false;
  }

  interface VerifiedFirebaseUser {
    uid: string;
    idToken: string;
  }

  async function verifyFirebaseBearerToken(
    authHeader: string | undefined
  ): Promise<VerifiedFirebaseUser | null> {
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const idToken = authHeader.slice(7).trim();
    if (!idToken || idToken.length > 4096 || !firebaseWebApiKey) return null;
    try {
      const resp = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseWebApiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idToken }),
          signal: AbortSignal.timeout(8000),
        }
      );
      if (!resp.ok) return null;
      const json = (await resp.json()) as {
        users?: Array<{ localId?: string }>;
      };
      const uid = json.users?.[0]?.localId;
      if (typeof uid !== 'string' || uid.length < 6) return null;
      return { uid, idToken };
    } catch {
      return null;
    }
  }

  async function verifyFirebaseIdTokenUid(
    authHeader: string | undefined
  ): Promise<string | null> {
    const verified = await verifyFirebaseBearerToken(authHeader);
    return verified?.uid ?? null;
  }

  interface FirestoreRestValue {
    stringValue?: string;
    booleanValue?: boolean;
    integerValue?: string;
    doubleValue?: number;
    timestampValue?: string;
  }

  function decodeFirestoreFields(
    fields: Record<string, FirestoreRestValue> | undefined
  ): Record<string, string | number | boolean> {
    const out: Record<string, string | number | boolean> = {};
    if (!fields || typeof fields !== 'object') return out;
    for (const [key, val] of Object.entries(fields)) {
      if (!val || typeof val !== 'object') continue;
      if (typeof val.stringValue === 'string') out[key] = val.stringValue;
      else if (typeof val.booleanValue === 'boolean') out[key] = val.booleanValue;
      else if (typeof val.doubleValue === 'number') out[key] = val.doubleValue;
      else if (typeof val.integerValue === 'string') out[key] = Number(val.integerValue);
      else if (typeof val.timestampValue === 'string') out[key] = val.timestampValue;
    }
    return out;
  }

  async function fetchFirestoreDocRest(
    docPath: string,
    idToken?: string
  ): Promise<{
    exists: boolean;
    forbidden?: boolean;
    data: Record<string, string | number | boolean> | null;
    updateTime?: string;
  }> {
    if (!firebaseProjectId) {
      return { exists: false, data: null };
    }
    const cleanPath = docPath
      .split('/')
      .filter(Boolean)
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      firebaseProjectId
    )}/databases/${encodeURIComponent(
      firebaseDatabaseId
    )}/documents/${cleanPath}`;
    const headers: Record<string, string> = {};
    if (idToken) {
      headers.Authorization = `Bearer ${idToken}`;
    }
    try {
      const resp = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (resp.status === 404) {
        return { exists: false, data: null };
      }
      if (resp.status === 401 || resp.status === 403) {
        return { exists: false, forbidden: true, data: null };
      }
      if (!resp.ok) {
        return { exists: false, data: null };
      }
      const json = (await resp.json()) as {
        fields?: Record<string, FirestoreRestValue>;
        updateTime?: string;
      };
      return {
        exists: true,
        data: decodeFirestoreFields(json.fields),
        updateTime: typeof json.updateTime === 'string' ? json.updateTime : undefined,
      };
    } catch {
      return { exists: false, data: null };
    }
  }

  async function findOwnedShopIdByUidRest(
    uid: string,
    idToken: string
  ): Promise<string | null> {
    if (!firebaseProjectId) return null;
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      firebaseProjectId
    )}/databases/${encodeURIComponent(firebaseDatabaseId)}/documents:runQuery`;
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'shops' }],
            where: {
              fieldFilter: {
                field: { fieldPath: 'ownerUid' },
                op: 'EQUAL',
                value: { stringValue: uid },
              },
            },
            limit: 1,
          },
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) return null;
      const rows = (await resp.json()) as Array<{
        document?: {
          name?: string;
          fields?: Record<string, FirestoreRestValue>;
        };
      }>;
      const firstDoc = rows.find((r) => Boolean(r.document?.name))?.document;
      if (!firstDoc?.name) return null;
      const docId = firstDoc.name.split('/').pop() ?? '';
      return isValidShopSlug(docId) ? docId : null;
    } catch {
      return null;
    }
  }

  async function listShopsRest(): Promise<
    Array<{
      shopId: string;
      data: Record<string, string | number | boolean>;
      updateTime?: string;
    }>
  > {
    if (!firebaseProjectId) return [];
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      firebaseProjectId
    )}/databases/${encodeURIComponent(firebaseDatabaseId)}/documents:runQuery`;
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'shops' }],
            limit: 100,
          },
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) return [];
      const rows = (await resp.json()) as Array<{
        document?: {
          name?: string;
          fields?: Record<string, FirestoreRestValue>;
          updateTime?: string;
        };
      }>;
      if (!Array.isArray(rows)) return [];
      return rows
        .map((r) => r.document)
        .filter(
          (
            d
          ): d is {
            name?: string;
            fields?: Record<string, FirestoreRestValue>;
            updateTime?: string;
          } => Boolean(d?.name)
        )
        .map((d) => {
          const shopId = d.name?.split('/').pop() ?? '';
          return {
            shopId,
            data: decodeFirestoreFields(d.fields),
            updateTime: typeof d.updateTime === 'string' ? d.updateTime : undefined,
          };
        })
        .filter((d) => isValidShopSlug(d.shopId));
    } catch {
      return [];
    }
  }

  type OwnerAuthResult =
    | { ok: true; uid: string; shopId: string; idToken: string }
    | { ok: false; status: 401 | 403; error: string };

  async function authorizeShopOwnerRequest(
    authHeader: string | undefined,
    requestedShopIdRaw?: unknown,
    options?: { requireRequestedShopId?: boolean }
  ): Promise<OwnerAuthResult> {
    const verified = await verifyFirebaseBearerToken(authHeader);
    if (!verified) {
      return {
        ok: false,
        status: 401,
        error: 'Authentication required. Please sign in with your Shop Owner account.',
      };
    }

    const requestedShopId =
      typeof requestedShopIdRaw === 'string' && requestedShopIdRaw.trim()
        ? requestedShopIdRaw.trim().toLowerCase()
        : null;

    if (options?.requireRequestedShopId && !requestedShopId) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: A valid registered shop ID is required.',
      };
    }

    if (requestedShopId && !isValidShopSlug(requestedShopId)) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: Invalid or unauthorized shop ID.',
      };
    }

    const userRes = await fetchFirestoreDocRest(
      `users/${verified.uid}`,
      verified.idToken
    );
    if (userRes.forbidden) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: Shop Owner account authorization failed.',
      };
    }

    let boundShopIdRaw: string | null = null;
    if (userRes.exists && userRes.data) {
      if (userRes.data.role !== 'owner') {
        return {
          ok: false,
          status: 403,
          error: 'Forbidden: Only registered Shop Owners can access this resource.',
        };
      }

      boundShopIdRaw =
        typeof userRes.data.shopId === 'string' && userRes.data.shopId.trim()
          ? userRes.data.shopId.trim().toLowerCase()
          : null;

      if (boundShopIdRaw && !isValidShopSlug(boundShopIdRaw)) {
        return {
          ok: false,
          status: 403,
          error: 'Forbidden: Account shop binding is invalid.',
        };
      }

      if (boundShopIdRaw && requestedShopId && requestedShopId !== boundShopIdRaw) {
        return {
          ok: false,
          status: 403,
          error: 'Forbidden: You are only authorized to access and manage your own registered shop.',
        };
      }
    }

    let targetShopId = boundShopIdRaw ?? requestedShopId;
    if (!targetShopId) {
      targetShopId = await findOwnedShopIdByUidRest(
        verified.uid,
        verified.idToken
      );
    }

    if (!targetShopId) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: No registered shop is assigned to this Shop Owner account.',
      };
    }

    if (requestedShopId && requestedShopId !== targetShopId) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: You are not authorized to access another shop.',
      };
    }

    const shopRes = await fetchFirestoreDocRest(
      `shops/${targetShopId}`,
      verified.idToken
    );
    if (
      shopRes.forbidden ||
      !shopRes.exists ||
      !shopRes.data ||
      shopRes.data.ownerUid !== verified.uid
    ) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: Shop ownership verification failed.',
      };
    }

    return {
      ok: true,
      uid: verified.uid,
      shopId: targetShopId,
      idToken: verified.idToken,
    };
  }

  function detectAllowedProofImageExt(buf: Buffer): 'jpg' | 'png' | 'webp' | null {
    if (buf.length < 12) return null;
    // JPEG magic bytes: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'jpg';
    }
    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    if (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return 'png';
    }
    // WEBP magic bytes: RIFF....WEBP
    if (
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return 'webp';
    }
    return null;
  }

  // Authenticated UPI Payment Screenshot Proof Upload (no raw base64 blobs in Firestore)
  const MAX_PROOF_BINARY_BYTES = 4 * 1024 * 1024;
  app.post('/api/payments/upload-proof', async (req, res) => {
    try {
      const uid = await verifyFirebaseIdTokenUid(req.headers.authorization);
      if (!uid) {
        res.status(401).json({ error: 'Authentication required to upload payment proof.' });
        return;
      }

      const { imageBase64, mimeType } = req.body ?? {};
      if (typeof imageBase64 !== 'string' || imageBase64.trim().length < 32) {
        res.status(400).json({ error: 'Valid payment screenshot image is required.' });
        return;
      }

      const allowedProofMimes = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
      if (typeof mimeType === 'string' && !allowedProofMimes.has(mimeType.toLowerCase())) {
        res.status(400).json({ error: 'Only JPG, PNG, or WEBP payment screenshots are accepted.' });
        return;
      }

      const cleanBase64 = imageBase64
        .replace(/^data:image\/(jpeg|jpg|png|webp);base64,/i, '')
        .replace(/\s+/g, '')
        .trim();

      if (cleanBase64.length > 6 * 1024 * 1024 || !/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
        res.status(400).json({ error: 'Invalid or oversized payment screenshot payload.' });
        return;
      }

      const imgBuffer = Buffer.from(cleanBase64, 'base64');
      if (imgBuffer.byteLength < 64 || imgBuffer.byteLength > MAX_PROOF_BINARY_BYTES) {
        res.status(413).json({ error: 'Payment screenshot must be under 4 MB.' });
        return;
      }

      const detectedExt = detectAllowedProofImageExt(imgBuffer);
      if (!detectedExt) {
        res.status(400).json({ error: 'Uploaded file is not a valid JPG, PNG, or WEBP image.' });
        return;
      }

      const proofsDir = await ensureWritableAssetSubdir('payment-proofs');

      const safeFilename = `proof_${Date.now().toString(36)}_${crypto.randomBytes(8).toString('hex')}.${detectedExt}`;
      const destPath = path.resolve(proofsDir, safeFilename);
      if (!destPath.startsWith(proofsDir + path.sep)) {
        res.status(400).json({ error: 'Invalid storage path.' });
        return;
      }

      await fs.promises.writeFile(destPath, imgBuffer);
      res.json({ url: `/assets/payment-proofs/${safeFilename}` });
    } catch (err) {
      console.error('Payment proof upload error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: 'Could not upload payment screenshot right now.' });
    }
  });

  // Authenticated Custom Product Image Upload for Shop Owners (stores compact URL path, no raw base64 in Firestore)
  app.post('/api/catalog/upload-product-image', async (req, res) => {
    try {
      const uid = await verifyFirebaseIdTokenUid(req.headers.authorization);
      if (!uid) {
        res.status(401).json({ error: 'Authentication required to upload a product image.' });
        return;
      }

      const { imageBase64, mimeType } = req.body ?? {};
      if (typeof imageBase64 !== 'string' || imageBase64.trim().length < 32) {
        res.status(400).json({ error: 'Valid product image data is required.' });
        return;
      }

      const allowedMimes = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
      if (typeof mimeType === 'string' && !allowedMimes.has(mimeType.toLowerCase())) {
        res.status(400).json({ error: 'Only JPG, PNG, or WEBP product images are accepted.' });
        return;
      }

      const cleanBase64 = imageBase64
        .replace(/^data:image\/(jpeg|jpg|png|webp);base64,/i, '')
        .replace(/\s+/g, '')
        .trim();

      if (cleanBase64.length > 6 * 1024 * 1024 || !/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
        res.status(400).json({ error: 'Invalid or oversized product image payload.' });
        return;
      }

      const imgBuffer = Buffer.from(cleanBase64, 'base64');
      if (imgBuffer.byteLength < 64 || imgBuffer.byteLength > MAX_PROOF_BINARY_BYTES) {
        res.status(413).json({ error: 'Product image must be under 4 MB.' });
        return;
      }

      const detectedExt = detectAllowedProofImageExt(imgBuffer);
      if (!detectedExt) {
        res.status(400).json({ error: 'Uploaded file is not a valid JPG, PNG, or WEBP image.' });
        return;
      }

      // Verify uploaded photo is a clean, well-framed product image (no hands, background screens, or cluttered mobile shots)
      const aiForUpload = getGeminiClient();
      if (aiForUpload) {
        const quality = await inspectCleanProductPhoto(aiForUpload, imgBuffer, detectedExt);
        if (quality && !quality.ok) {
          res.status(422).json({
            error:
              quality.reason ||
              'Please choose a clean product photo without hands, screens, or cluttered backgrounds so the item is clearly visible.',
          });
          return;
        }
      }

      // Remove background & tightly fit into a 600x600 transparent card canvas so it matches studio catalog cards
      const cutout = await removeBackgroundAndFitToCard(imgBuffer, detectedExt);
      const productsDir = await ensureWritableAssetSubdir('products');
      const finalBytes = cutout.buffer ?? (await fitPlainImageToCard(imgBuffer, detectedExt));
      const finalExt = detectAllowedProofImageExt(finalBytes) ?? 'webp';
      const safeFilename = `custom_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}_nobg.${finalExt}`;
      const destPath = path.resolve(productsDir, safeFilename);
      if (!destPath.startsWith(productsDir + path.sep)) {
        res.status(400).json({ error: 'Invalid storage path.' });
        return;
      }

      await fs.promises.writeFile(destPath, finalBytes);
      res.json({
        url: `/assets/products/${safeFilename}`,
        backgroundRemoved: cutout.ok,
      });
    } catch (err) {
      console.error('Product image upload error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: 'Could not upload product image right now.' });
    }
  });

  const CATALOG_AUTO_CATEGORIES = [
    'Rice & Grains',
    'Atta & Flour',
    'Pulses & Dals',
    'Edible Oils & Ghee',
    'Spices & Masalas',
    'Biscuits & Bakery',
    'Snacks & Namkeen',
    'Chocolates',
    'Tea, Coffee & Milk Powder',
    'Sauces & Spreads',
    'Breakfast & Cereals',
    'Dry Fruits & Nuts',
    'Personal Care',
    'Household & Cleaning',
    'Pooja & Staples',
    'Baby Care',
    'Bathroom Essentials',
    'Cold Drinks & Juices',
  ] as const;

  const BUILT_IN_CATEGORY_IMAGE_MAP: Record<string, string> = {
    'Rice & Grains': '/assets/categories/cat_11_rice_rava_avalakki.jpg',
    'Atta & Flour': '/assets/categories/cat_07_atta_flour.jpg',
    'Pulses & Dals': '/assets/categories/cat_12_pulses_grains.jpg',
    'Edible Oils & Ghee': '/assets/categories/cat_13_edible_oils_ghee.jpg',
    'Spices & Masalas': '/assets/categories/cat_14_spices_masalas.jpg',
    'Biscuits & Bakery': '/assets/categories/cat_05_bakery_biscuits.jpg',
    'Snacks & Namkeen': '/assets/categories/cat_02_snacks_munchies.jpg',
    'Chocolates': '/assets/categories/cat_chocolates.jpg',
    'Tea, Coffee & Milk Powder': '/assets/categories/cat_tea_coffee_milk_powder.jpg',
    'Sauces & Spreads': '/assets/categories/cat_09_sauces_spreads.jpg',
    'Breakfast & Cereals': '/assets/categories/cat_03_breakfast_cereals.jpg',
    'Dry Fruits & Nuts': '/assets/categories/cat_dry_fruits_nuts.jpg',
    'Personal Care': '/assets/categories/cat_personal_care.jpg',
    'Household & Cleaning': '/assets/categories/cat_household_cleaning.jpg',
    'Pooja & Staples': '/assets/categories/cat_pooja_essentials.jpg',
    'Baby Care': '/assets/categories/cat_baby_care.jpg',
    'Bathroom Essentials': '/assets/categories/cat_bathroom_essentials.jpg',
    'Cold Drinks & Juices': '/assets/categories/cat_01_cold_drinks_juices.jpg',
  };

  function slugifyCategoryId(name: string): string {
    return (
      name
        .toLowerCase()
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'custom-category'
    );
  }

  function classifyProductCategoryFallback(nameEn: string): {
    category: string;
    categoryKn: string;
    categoryHi: string;
    categoryImageQuery: string;
    isNewCategory: boolean;
  } {
    const q = nameEn.toLowerCase();
    if (/\b(apple|mango|banana|orange|grape|grapes|papaya|guava|pomegranate|watermelon|pineapple|strawberry|blueberry|kiwi|pear|peach|plum|chiku|sapota|custard apple|sitaphal|mosambi|avocado|dragon fruit|lychee|litchi|fig|melon|coconut water|tender coconut|fruit|fruits)\b/.test(q)) {
      return {
        category: 'Fresh Fruits',
        categoryKn: 'ತಾಜಾ ಹಣ್ಣುಗಳು',
        categoryHi: 'ताजे फल',
        categoryImageQuery: 'Fruit',
        isNewCategory: true,
      };
    }
    if (/\b(tomato|potato|onion|carrot|beetroot|beans|cabbage|cauliflower|brinjal|eggplant|okra|ladyfinger|bhindi|spinach|palak|coriander|mint|pudina|ginger|garlic|chilli|chili|capsicum|cucumber|pumpkin|radish|turnip|peas|broccoli|lettuce|drumstick|gourd|methi|mushroom|lemon|lime|vegetable|vegetables|veg)\b/.test(q)) {
      return {
        category: 'Fresh Vegetables',
        categoryKn: 'ತಾಜಾ ತರಕಾರಿಗಳು',
        categoryHi: 'ताजी सब्जियां',
        categoryImageQuery: 'Vegetable',
        isNewCategory: true,
      };
    }
    if (/\b(milk|curd|dahi|yogurt|paneer|butter|cheese|cream|buttermilk|chaas|lassi|egg|eggs|tofu|dairy)\b/.test(q) && !/milk powder|chocolate|biscuit/.test(q)) {
      return {
        category: 'Dairy & Eggs',
        categoryKn: 'ಡೈರಿ ಮತ್ತು ಮೊಟ್ಟೆಗಳು',
        categoryHi: 'डेयरी और अंडे',
        categoryImageQuery: 'Dairy product',
        isNewCategory: true,
      };
    }
    if (/\b(coke|coca cola|pepsi|sprite|fanta|thums up|limca|maaza|slice|frooti|tropicana|real juice|juice|soda|cold drink|soft drink|energy drink|red bull|sting|nimbooz)\b/.test(q)) {
      return {
        category: 'Cold Drinks & Juices',
        categoryKn: 'ತಂಪು ಪಾನೀಯಗಳು ಮತ್ತು ಜ್ಯೂಸ್',
        categoryHi: 'कोल्ड ड्रिंक और जूस',
        categoryImageQuery: 'Soft drink',
        isNewCategory: false,
      };
    }
    if (/\b(salt|turmeric|haldi|chilli powder|masala|garam masala|pepper|jeera|cumin|coriander powder|mustard|hing|saffron|cardamom|elaichi|clove|cinnamon|spice|pickle|sugar|jaggery|gur)\b/.test(q)) {
      return {
        category: 'Spices & Masalas',
        categoryKn: 'ಮಸಾಲೆ ಪದಾರ್ಥಗಳು',
        categoryHi: 'मसाले',
        categoryImageQuery: 'Indian spices',
        isNewCategory: false,
      };
    }
    if (/\b(rice|basmati|sona masoori|poha|avalakki|rava|sooji|suji|vermicelli|semiya|millet|ragi|jowar|quinoa)\b/.test(q)) {
      return {
        category: 'Rice & Grains',
        categoryKn: 'ಅಕ್ಕಿ, ರವೆ ಮತ್ತು ಧಾನ್ಯಗಳು',
        categoryHi: 'चावल और अनाज',
        categoryImageQuery: 'Rice',
        isNewCategory: false,
      };
    }
    if (/\b(atta|wheat|maida|besan|flour|ragi flour|rice flour)\b/.test(q)) {
      return {
        category: 'Atta & Flour',
        categoryKn: 'ಆಟ್ಟಾ ಮತ್ತು ಹಿಟ್ಟು',
        categoryHi: 'आटा और बेसन',
        categoryImageQuery: 'Flour',
        isNewCategory: false,
      };
    }
    if (/\b(dal|toor|moong|urad|chana|masoor|rajma|kabuli|lentil|pulse|sprout)\b/.test(q)) {
      return {
        category: 'Pulses & Dals',
        categoryKn: 'ಬೇಳೆಕಾಳುಗಳು',
        categoryHi: 'दालें',
        categoryImageQuery: 'Lentil',
        isNewCategory: false,
      };
    }
    if (/\b(oil|sunflower|groundnut|mustard oil|coconut oil|olive oil|ghee|vanaspati)\b/.test(q)) {
      return {
        category: 'Edible Oils & Ghee',
        categoryKn: 'ಅಡುಗೆ ಎಣ್ಣೆ ಮತ್ತು ತುಪ್ಪ',
        categoryHi: 'तेल और घी',
        categoryImageQuery: 'Cooking oil',
        isNewCategory: false,
      };
    }
    if (/\b(biscuit|cookie|rusk|cake|bread|bun|pav|bakery|marie|good day|parle|oreo|bourbon)\b/.test(q)) {
      return {
        category: 'Biscuits & Bakery',
        categoryKn: 'ಬಿಸ್ಕತ್ತು ಮತ್ತು ಬೇಕರಿ',
        categoryHi: 'बिस्कुट और बेकरी',
        categoryImageQuery: 'Biscuit',
        isNewCategory: false,
      };
    }
    if (/\b(tea|coffee|chai|bru|nescafe|red label|taj mahal|milk powder|horlicks|bournvita|complan|boost)\b/.test(q)) {
      return {
        category: 'Tea, Coffee & Milk Powder',
        categoryKn: 'ಚಹಾ, ಕಾಫಿ ಮತ್ತು ಹಾಲಿನ ಪುಡಿ',
        categoryHi: 'चाय, कॉफी और दूध पाउडर',
        categoryImageQuery: 'Tea and coffee',
        isNewCategory: false,
      };
    }
    if (/\b(chocolate|cadbury|dairy milk|kitkat|5 star|snickers|ferrero|candy|toffee|sweet)\b/.test(q)) {
      return {
        category: 'Chocolates',
        categoryKn: 'ಚಾಕೊಲೇಟ್‌ಗಳು',
        categoryHi: 'चॉकलेट',
        categoryImageQuery: 'Chocolate',
        isNewCategory: false,
      };
    }
    if (/\b(chips|lays|kurkure|bingo|bhujia|mixture|namkeen|murukku|popcorn|snack|munchies)\b/.test(q)) {
      return {
        category: 'Snacks & Namkeen',
        categoryKn: 'ಸ್ನ್ಯಾಕ್ಸ್ ಮತ್ತು ನಮ್ಕೀನ್',
        categoryHi: 'स्नैक्स और नमकीन',
        categoryImageQuery: 'Indian snacks',
        isNewCategory: false,
      };
    }
    if (/\b(soap|shampoo|toothpaste|toothbrush|face wash|lotion|cream|deodorant|perfume|oil hair|conditioner|body wash|handwash)\b/.test(q)) {
      return {
        category: 'Personal Care',
        categoryKn: 'ವೈಯಕ್ತಿಕ ಆರೈಕೆ',
        categoryHi: 'पर्सनल केयर',
        categoryImageQuery: 'Personal care products',
        isNewCategory: false,
      };
    }
    if (/\b(detergent|surf|ariel|tide|vim|dishwash|harpic|lizol|phenyl|cleaner|bleach|broom|mop|scrubber|mosquito|all out)\b/.test(q)) {
      return {
        category: 'Household & Cleaning',
        categoryKn: 'ಮನೆ ಮತ್ತು ಸ್ವಚ್ಛತೆ',
        categoryHi: 'घर और सफाई',
        categoryImageQuery: 'Cleaning products',
        isNewCategory: false,
      };
    }
    if (/\b(almond|badam|cashew|kaju|pistachio|pista|raisin|kishmish|walnut|akhrot|date|khajoor|dry fruit|peanut|makhana)\b/.test(q)) {
      return {
        category: 'Dry Fruits & Nuts',
        categoryKn: 'ಒಣ ಹಣ್ಣುಗಳು ಮತ್ತು ಬೀಜಗಳು',
        categoryHi: 'सूखे मेवे',
        categoryImageQuery: 'Dried fruit',
        isNewCategory: false,
      };
    }
    if (/\b(noodle|maggi|yippee|pasta|oats|muesli|cornflakes|poha instant|idli mix|dosa mix|upma|cereal)\b/.test(q)) {
      return {
        category: 'Breakfast & Cereals',
        categoryKn: 'ಬ್ರೇಕ್‌ಫಾಸ್ಟ್ ಮತ್ತು ಸಿರಿಧಾನ್ಯ',
        categoryHi: 'नाश्ता और अनाज',
        categoryImageQuery: 'Breakfast cereal',
        isNewCategory: false,
      };
    }
    if (/\b(ketchup|sauce|jam|honey|mayo|mayonnaise|peanut butter|spread|soy sauce|vinegar|chutney)\b/.test(q)) {
      return {
        category: 'Sauces & Spreads',
        categoryKn: 'ಸಾಸ್ ಮತ್ತು ಸ್ಪ್ರೆಡ್‌ಗಳು',
        categoryHi: 'सॉस और स्प्रेड',
        categoryImageQuery: 'Condiments',
        isNewCategory: false,
      };
    }
    if (/\b(diaper|pampers|huggies|baby|cerelac|wipes|baby oil|baby soap|powder)\b/.test(q)) {
      return {
        category: 'Baby Care',
        categoryKn: 'ಶಿಶು ಆರೈಕೆ',
        categoryHi: 'बेबी केयर',
        categoryImageQuery: 'Baby care',
        isNewCategory: false,
      };
    }
    if (/\b(ice cream|kulfi|cone|frozen|peas frozen|fries|nuggets|paratha frozen)\b/.test(q)) {
      return {
        category: 'Frozen & Ice Cream',
        categoryKn: 'ಫ್ರೋಜನ್ ಮತ್ತು ಐಸ್‌ಕ್ರೀಮ್',
        categoryHi: 'फ्रोजन और आइसक्रीम',
        categoryImageQuery: 'Ice cream',
        isNewCategory: true,
      };
    }
    if (/\b(pen|pencil|notebook|book|eraser|sharpener|glue|tape|marker|paper|stationery)\b/.test(q)) {
      return {
        category: 'Stationery',
        categoryKn: 'ಸ್ಟೇಷನರಿ',
        categoryHi: 'स्टेशनरी',
        categoryImageQuery: 'Stationery',
        isNewCategory: true,
      };
    }
    if (/\b(chicken|mutton|fish|prawn|seafood|meat)\b/.test(q)) {
      return {
        category: 'Meat & Seafood',
        categoryKn: 'ಮಾಂಸ ಮತ್ತು ಮೀನು',
        categoryHi: 'मीट और सीफूड',
        categoryImageQuery: 'Meat',
        isNewCategory: true,
      };
    }
    return {
      category: 'Pooja & Staples',
      categoryKn: 'ಪೂಜಾ ಸಾಮಗ್ರಿಗಳು',
      categoryHi: 'पूजा सामग्री',
      categoryImageQuery: 'Pooja items',
      isNewCategory: false,
    };
  }

  // In-memory caches (avoid redundant Gemini calls & skip already-rejected messy mobile photos)
  const productTranslationCache = new Map<
    string,
    {
      nameEn: string;
      nameKn: string;
      nameHi: string;
      searchQuery: string;
      category: string;
      categoryKn: string;
      categoryHi: string;
      categoryImageQuery: string;
      isNewCategory: boolean;
    }
  >();
  const cleanPhotoVerdictCache = new Map<string, boolean>();
  const productImageSearchCache = new Map<
    string,
    {
      url: string;
      source: 'openfoodfacts' | 'wikipedia';
      matchedName: string;
      totalMatches: number;
      currentIndex: number;
    }
  >();
  const categoryImageSearchCache = new Map<
    string,
    { slug: string; imageUrl: string; matchedTitle?: string; source: string }
  >();
  const offHitsCache = new Map<
    string,
    Array<{
      product_name?: string;
      image_front_url?: string;
      image_front_small_url?: string;
      image_front_thumb_url?: string;
      brands?: string[] | string;
      countries_tags?: string[];
      code?: string;
    }>
  >();
  const wikiCandidatesCache = new Map<string, Array<{ url: string; name: string }>>();

  function setBoundedCache<K, V>(map: Map<K, V>, key: K, value: V, maxSize = 400) {
    if (map.size >= maxSize) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  const modelCooldownUntil = new Map<string, number>();

  function isRateLimitError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return (
      msg.includes('RESOURCE_EXHAUSTED') ||
      msg.includes('too_many_requests') ||
      msg.includes('Rate limit exceeded') ||
      msg.includes('429')
    );
  }

  function isModelCoolingDown(model: string): boolean {
    const until = modelCooldownUntil.get(model);
    if (!until) return false;
    if (Date.now() >= until) {
      modelCooldownUntil.delete(model);
      return false;
    }
    return true;
  }

  function markModelRateLimited(model: string, err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const isDaily = /per day|daily/i.test(msg);
    modelCooldownUntil.set(model, Date.now() + (isDaily ? 60 * 60 * 1000 : 2 * 60 * 1000));
  }

  function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    return Promise.race([
      promise.finally(() => {
        if (timer) clearTimeout(timer);
      }),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  }

  // Batched single-call Gemini Vision selector: inspects up to 3 candidates in parallel inside one fast request
  async function selectBestCleanPhotoIndex(
    ai: GoogleGenAI | null,
    items: Array<{ buffer: Buffer; ext: 'jpg' | 'png' | 'webp'; name?: string }>,
    mode: 'product' | 'category',
    targetName?: string
  ): Promise<{ bestIndex: number; rejectedIndices: number[] }> {
    if (items.length === 0) return { bestIndex: -1, rejectedIndices: [] };
    if (!ai) return { bestIndex: 0, rejectedIndices: [] };

    const safeTarget = (targetName || '').trim().slice(0, 80);
    const criteria =
      mode === 'product'
        ? `Pick the BEST CLEAN online grocery product photo${safeTarget ? ` for "${safeTarget}"` : ''}.

HARD REJECT (put ONLY these indices in rejectedIndices):
- human hands, fingers, arm, face, or person holding or touching the product
- phone, computer, or TV screen visible in the image
- crowded shop aisle/shelf full of distracting unrelated items, messy room/bed/floor, or heavy clutter
- wrong/unrelated product${safeTarget ? ` (does NOT look like "${safeTarget}")` : ''}, logo-only graphic, building, city, map, chart, diagram, drawing, or poster
- camera brand watermark text (like "REDMI", "SHOT ON", "AI QUAD CAMERA") or heavily cropped close-up where the product pack edges are cut off
- completely blurry, pitch dark, sideways, or unreadable product

ACCEPT & RANK for bestIndex:
1st choice: ENTIRE product/package or fresh produce clearly visible inside the frame with background space around all 4 sides, on a plain/white/neutral background (ideal for clean background removal).
2nd choice (only if no full-frame plain-bg shot passes): clear, sharp, uncropped full product on a simple surface with NO human hands, NO screens, NO watermarks, and NO heavy clutter.`
        : `Pick the BEST CLEAN grocery category card photograph${safeTarget ? ` for "${safeTarget}"` : ''}.
Reject any image that has:
- human hands/fingers/selfies holding objects
- phone/computer screens
- brand logos, text watermarks, posters, paintings, drawings, maps, or diagrams
Accept a clean, bright, recognizable photograph showing the grocery category items (fruits, vegetables, dairy, snacks, stationery, etc.).`;

    const inputParts: Array<
      | { type: 'text'; text: string }
      | { type: 'image'; mime_type: string; data: string }
    > = [
      {
        type: 'text',
        text: `${criteria}

You are given ${items.length} candidate image(s), numbered index 0 to ${items.length - 1} in order.
Return JSON: { "bestIndex": number (-1 ONLY if EVERY image violates a HARD REJECT rule), "rejectedIndices": number[] (ONLY indices that violate a HARD REJECT rule) }. Output JSON only.`,
      },
    ];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const mimeType =
        item.ext === 'png'
          ? 'image/png'
          : item.ext === 'webp'
            ? 'image/webp'
            : 'image/jpeg';
      const label = item.name ? `Candidate index ${i} (${item.name.slice(0, 60)}):` : `Candidate index ${i}:`;
      inputParts.push({ type: 'text', text: label });
      inputParts.push({
        type: 'image',
        mime_type: mimeType,
        data: item.buffer.toString('base64'),
      });
    }

    const callPromise = (async () => {
      const candidatesToTry: Array<{ model: string; useMinimalThinking: boolean }> = [
        { model: 'gemini-3.5-flash-lite', useMinimalThinking: false },
        { model: 'gemini-helium', useMinimalThinking: true },
      ];
      for (const attempt of candidatesToTry) {
        if (isModelCoolingDown(attempt.model)) continue;
        try {
          const interaction = await ai.interactions.create({
            model: attempt.model,
            store: false,
            ...(attempt.useMinimalThinking
              ? { generation_config: { thinking_level: 'minimal' } }
              : {}),
            input: inputParts,
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: {
                type: 'object',
                properties: {
                  bestIndex: { type: 'integer' },
                  rejectedIndices: {
                    type: 'array',
                    items: { type: 'integer' },
                  },
                },
                required: ['bestIndex', 'rejectedIndices'],
              },
            },
          });
          const text = interaction.output_text?.trim();
          if (!text) continue;
          const parsed = JSON.parse(text) as {
            bestIndex?: number;
            rejectedIndices?: number[];
          };
          const rawBest = Number.isInteger(parsed.bestIndex) ? Number(parsed.bestIndex) : -1;
          const bestIndex = rawBest >= 0 && rawBest < items.length ? rawBest : -1;
          const rejectedIndices = Array.isArray(parsed.rejectedIndices)
            ? parsed.rejectedIndices.filter(
                (n) => Number.isInteger(n) && n >= 0 && n < items.length && n !== bestIndex
              )
            : [];
          return { bestIndex, rejectedIndices };
        } catch (err) {
          if (isRateLimitError(err)) {
            markModelRateLimited(attempt.model, err);
            continue;
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('API_KEY_INVALID') || msg.includes('PERMISSION_DENIED')) {
            break;
          }
        }
      }
      // On transient/rate-limit Vision API error, do not stall the user — accept first candidate
      return { bestIndex: 0, rejectedIndices: [] };
    })();

    return withTimeout(callPromise, 6500, { bestIndex: 0, rejectedIndices: [] });
  }

  let bgRemoverModulePromise: Promise<typeof import('@imgly/background-removal-node')> | null = null;
  function getBgRemover() {
    if (!bgRemoverModulePromise) {
      bgRemoverModulePromise = import('@imgly/background-removal-node');
    }
    return bgRemoverModulePromise;
  }

  // Fits an image cleanly (centered, trimmed uniform outer margins, transparent canvas) into a 600x600 card WebP
  async function fitPlainImageToCard(imgBuffer: Buffer, _ext: string): Promise<Buffer> {
    const CARD_SIZE = 600;
    const INNER_MAX = 548; // ~91% balanced fill inside every square product card
    try {
      const trimmed = await sharp(imgBuffer)
        .rotate()
        .trim({ threshold: 16 })
        .toBuffer({ resolveWithObject: true })
        .catch(() => sharp(imgBuffer).rotate().toBuffer({ resolveWithObject: true }));
      const resized = await sharp(trimmed.data)
        .resize(INNER_MAX, INNER_MAX, { fit: 'inside', withoutEnlargement: false })
        .toBuffer();
      return await sharp({
        create: {
          width: CARD_SIZE,
          height: CARD_SIZE,
          channels: 4,
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        },
      })
        .composite([{ input: resized, gravity: 'centre' }])
        .webp({ quality: 92, alphaQuality: 100 })
        .toBuffer();
    } catch {
      return imgBuffer;
    }
  }

  // Removes background locally (no paid API) -> trims tightly -> centers on a 600x600 transparent WebP card
  async function removeBackgroundAndFitToCard(
    imgBuffer: Buffer,
    ext: 'jpg' | 'png' | 'webp'
  ): Promise<{ ok: boolean; buffer: Buffer | null; opaqueRatio: number }> {
    const CARD_SIZE = 600;
    const INNER_MAX = 548;
    const mimeType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    try {
      const normalizedPng = await sharp(imgBuffer)
        .rotate()
        .resize(768, 768, { fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer();

      const { removeBackground } = await getBgRemover();
      const cutoutBlob = await removeBackground(
        new Blob([new Uint8Array(normalizedPng)], { type: 'image/png' }),
        {
          model: 'small',
          output: { format: 'image/png' },
        }
      );
      const cutoutPng = Buffer.from(await cutoutBlob.arrayBuffer());
      const raw = await sharp(cutoutPng)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const { width, height } = raw.info;
      const total = Math.max(1, width * height);
      let opaqueCount = 0;
      let minX = width;
      let minY = height;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const a = raw.data[(y * width + x) * 4 + 3];
          if (a > 160) {
            opaqueCount++;
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
          }
        }
      }

      const opaqueRatio = opaqueCount / total;
      const boxW = maxX > minX ? (maxX - minX + 1) / width : 0;
      const boxH = maxY > minY ? (maxY - minY + 1) / height : 0;

      // Guard against broken cutouts where an edge-to-edge white pouch loses its body & only a small logo remains
      if (opaqueRatio < 0.14 || boxW < 0.18 || boxH < 0.18) {
        return { ok: false, buffer: null, opaqueRatio };
      }

      // If almost no background was removed (>96% opaque), check if the input was already a flat edge-to-edge photo
      if (opaqueRatio > 0.96) {
        const fitted = await fitPlainImageToCard(imgBuffer, ext);
        return { ok: true, buffer: fitted, opaqueRatio };
      }

      // If cutout shrunk drastically inside a frame where a huge pack touched the edges, mark suspect so we can prefer a full-frame shot
      if (opaqueRatio < 0.30 && boxW < 0.72 && boxH < 0.72 && mimeType !== 'image/png') {
        const edgeMeta = await sharp(imgBuffer).stats();
        const avgStd =
          edgeMeta.channels.slice(0, 3).reduce((acc, c) => acc + c.stdev, 0) /
          Math.max(1, Math.min(3, edgeMeta.channels.length));
        if (avgStd > 52) {
          return { ok: false, buffer: null, opaqueRatio };
        }
      }

      const trimmed = await sharp(cutoutPng)
        .trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 12 })
        .toBuffer({ resolveWithObject: true });

      const resized = await sharp(trimmed.data)
        .resize(INNER_MAX, INNER_MAX, { fit: 'inside', withoutEnlargement: false })
        .toBuffer();

      const fittedWebp = await sharp({
        create: {
          width: CARD_SIZE,
          height: CARD_SIZE,
          channels: 4,
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        },
      })
        .composite([{ input: resized, gravity: 'centre' }])
        .webp({ quality: 92, alphaQuality: 100 })
        .toBuffer();

      return { ok: true, buffer: fittedWebp, opaqueRatio };
    } catch (err) {
      console.error('Background removal error:', err instanceof Error ? err.message : err);
      return { ok: false, buffer: null, opaqueRatio: 0 };
    }
  }

  async function downloadImageCandidate(
    url: string,
    minBytes = 600,
    timeoutMs = 3800
  ): Promise<{ buffer: Buffer; ext: 'jpg' | 'png' | 'webp' } | null> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'KiranaSetu/1.0' },
      });
      if (!resp.ok) return null;
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.byteLength < minBytes || buf.byteLength > MAX_PROOF_BINARY_BYTES) return null;
      const ext = detectAllowedProofImageExt(buf);
      if (!ext) return null;
      return { buffer: buf, ext };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function inspectCleanProductPhoto(
    ai: GoogleGenAI,
    imgBuffer: Buffer,
    ext: 'jpg' | 'png' | 'webp'
  ): Promise<{ ok: boolean; reason: string } | null> {
    const mimeType =
      ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    const prompt = `Inspect this image for an online grocery store product card.
Evaluate STRICTLY:
1. hasHandsOrPerson: true if ANY human hand, fingers, arm, face, or body part is visible holding or touching the item.
2. hasScreenOrClutter: true if this looks like a mobile snapshot showing a computer/phone/TV screen, messy table, kitchen counter, floor, bed, wall, shop shelf with other distracting items, or strong shadows/glare.
3. itemClearlyVisible: true ONLY if the single main grocery product/package is upright (or properly oriented), in focus, well-lit, and completely/clearly visible so shoppers instantly recognize it.
4. isCleanBackground: true ONLY if the background is clean, plain, white, neutral, or professional studio product photography (not a casual handheld mobile photo).

Return JSON only with a brief plain-English reason if rejected.`;

    const schema = {
      type: 'object',
      properties: {
        hasHandsOrPerson: { type: 'boolean' },
        hasScreenOrClutter: { type: 'boolean' },
        itemClearlyVisible: { type: 'boolean' },
        isCleanBackground: { type: 'boolean' },
        reason: { type: 'string' },
      },
      required: [
        'hasHandsOrPerson',
        'hasScreenOrClutter',
        'itemClearlyVisible',
        'isCleanBackground',
        'reason',
      ],
    };

    try {
      const visionModels: Array<{ model: string; useMinimalThinking: boolean }> = [
        { model: 'gemini-3.5-flash-lite', useMinimalThinking: false },
        { model: 'gemini-helium', useMinimalThinking: true },
      ];
      let text = '';
      for (const attempt of visionModels) {
        if (isModelCoolingDown(attempt.model)) continue;
        try {
          const interaction = await ai.interactions.create({
            model: attempt.model,
            store: false,
            ...(attempt.useMinimalThinking
              ? { generation_config: { thinking_level: 'minimal' } }
              : {}),
            input: [
              {
                type: 'image',
                mime_type: mimeType,
                data: imgBuffer.toString('base64'),
              },
              { type: 'text', text: prompt },
            ],
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema,
            },
          });
          text = interaction.output_text?.trim() || '';
          if (text) break;
        } catch (err) {
          if (isRateLimitError(err)) {
            markModelRateLimited(attempt.model, err);
            continue;
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('API_KEY_INVALID') || msg.includes('PERMISSION_DENIED')) {
            break;
          }
        }
      }
      if (!text) return null;
      const verdict = JSON.parse(text) as {
        hasHandsOrPerson?: boolean;
        hasScreenOrClutter?: boolean;
        itemClearlyVisible?: boolean;
        isCleanBackground?: boolean;
        reason?: string;
      };
      const ok =
        verdict.hasHandsOrPerson === false &&
        verdict.hasScreenOrClutter === false &&
        verdict.itemClearlyVisible === true &&
        verdict.isCleanBackground === true;

      let reason = '';
      if (!ok) {
        if (verdict.hasHandsOrPerson) {
          reason = 'Hands or fingers detected in the photo. Please use a clean product image without hands holding the item.';
        } else if (verdict.hasScreenOrClutter) {
          reason = 'Background screen or cluttered mobile background detected. Please use a clean, plain-background product photo.';
        } else if (!verdict.itemClearlyVisible) {
          reason = 'The product is not clearly visible or properly framed. Please use a sharp front-facing product photo.';
        } else {
          reason =
            (verdict.reason && verdict.reason.trim().slice(0, 140)) ||
            'Please use a clean studio-style product photo on a plain background.';
        }
      }
      return { ok, reason };
    } catch {
      return null;
    }
  }

  function stripPackSizeForPhotoSearch(raw: string): string {
    return raw
      .replace(/\b\d+(\.\d+)?\s*(kg|kgs|g|gm|gms|gram|grams|l|ltr|ltrs|litre|litres|ml|pcs|pc|pack|packs|pkt|pkts|bottle|pouch|jar|tin|box|dozen|dz|unit|units|x\d+)\b/gi, ' ')
      .replace(/\b(pack of \d+|fresh|organic|premium|economy|family|jumbo|super|new|combo|offer|value)\b/gi, ' ')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Authenticated Product Name Auto-Translation (English <-> Kannada <-> Hindi) + Auto-Category Selection
  app.post('/api/catalog/translate-product-name', async (req, res) => {
    try {
      const uid = await verifyFirebaseIdTokenUid(req.headers.authorization);
      if (!uid) {
        res.status(401).json({ error: 'Authentication required to translate product names.' });
        return;
      }

      const rawName = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 120) : '';
      const rawLang = typeof req.body?.sourceLang === 'string' ? req.body.sourceLang.trim().toLowerCase() : 'en';
      const sourceLang: 'en' | 'kn' | 'hi' =
        rawLang === 'kn' || rawLang === 'hi' ? rawLang : 'en';
      const extraExistingCategories: string[] = Array.isArray(req.body?.existingCategories)
        ? req.body.existingCategories
            .filter((c: unknown): c is string => typeof c === 'string' && c.trim().length >= 2 && c.trim().length <= 80)
            .map((c: string) => c.trim())
            .slice(0, 40)
        : [];

      const availableCategoryMap = new Map<string, string>();
      for (const c of CATALOG_AUTO_CATEGORIES) {
        availableCategoryMap.set(c.toLowerCase(), c);
      }
      for (const c of extraExistingCategories) {
        if (c !== 'All' && c !== 'Needs Classification' && c !== 'Needs Review') {
          if (!availableCategoryMap.has(c.toLowerCase())) {
            availableCategoryMap.set(c.toLowerCase(), c);
          }
        }
      }
      const allExistingCategories = Array.from(availableCategoryMap.values());

      if (rawName.length < 2) {
        res.status(400).json({ error: 'Product name must be at least 2 characters.' });
        return;
      }

      const catSig = crypto
        .createHash('sha1')
        .update(allExistingCategories.map((c) => c.toLowerCase()).sort().join('|'))
        .digest('hex')
        .slice(0, 8);
      const cacheKey = `${sourceLang}:${rawName.toLowerCase()}:${catSig}`;
      const cached = productTranslationCache.get(cacheKey);
      if (cached) {
        res.json({ ...cached, translated: true, cached: true });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        const fb = classifyProductCategoryFallback(rawName);
        res.json({
          nameEn: rawName,
          nameKn: rawName,
          nameHi: rawName,
          searchQuery: stripPackSizeForPhotoSearch(rawName) || rawName,
          ...fb,
          translated: false,
        });
        return;
      }

      const prompt = `You are a grocery catalog translator and smart category classifier for KiranaSetu in Bengaluru, India.
Given a single product name entered in "${sourceLang}" (${sourceLang === 'kn' ? 'Kannada' : sourceLang === 'hi' ? 'Hindi' : 'English'}):
"${rawName}"

Return natural, accurate, concise grocery product names in all three languages AND choose the best category:
- nameEn: Clean English grocery product name (keep Indian brand names like Amul, Maggi, Tata, Bru, Parle-G, Aashirvaad, Surf Excel exact; translate generic food items like ತೊಗರಿ ಬೇಳೆ -> Toor Dal, ಮಾವು -> Mango, ಟೊಮೆಟೊ -> Tomato, ಹಾಲು -> Milk).
- nameKn: Natural Kannada script name (use common Bengaluru kirana terms; transliterate brand names naturally into Kannada script).
- nameHi: Natural Hindi Devanagari script name (use common Indian kirana terms; transliterate brand names naturally into Hindi).
- searchQuery: 1-3 simple English words (brand + product type, no weights/pack sizes) ideal for searching a grocery photo database (e.g. "Amul Butter", "Tata Salt", "Mango", "Tomato", "Apple", "Coca Cola").
- category: FIRST check if the product genuinely belongs to one of these EXISTING categories:
${allExistingCategories.map((c) => `  - "${c}"`).join('\n')}
  - IMPORTANT: Do NOT force fresh fruits (apple, mango, banana, orange, grapes, etc.), fresh vegetables (tomato, potato, onion, etc.), dairy & eggs (milk, curd, paneer, eggs), ice cream, meat/seafood, stationery, flowers, or pet supplies into "Pooja & Staples" or any unrelated category!
  - If an EXISTING category is an accurate match (for example Tata Salt -> "Spices & Masalas", Coca Cola -> "Cold Drinks & Juices", Maggi -> "Breakfast & Cereals", Soap -> "Personal Care"), pick that EXACT existing category name and set isNewCategory: false.
  - If NO existing category is a genuinely good match, CREATE a clean, concise, shopper-friendly new category name in English (2-3 words Title Case, e.g. "Fresh Fruits", "Fresh Vegetables", "Dairy & Eggs", "Frozen & Ice Cream", "Meat & Seafood", "Stationery", "Pet Supplies", "Flowers & Plants") and set isNewCategory: true.
- categoryKn: Natural Kannada label for the chosen/new category.
- categoryHi: Natural Hindi label for the chosen/new category.
- categoryImageQuery: 1-3 simple English words representing the category for finding a clean real photograph (e.g. "Fruit", "Vegetable", "Dairy product", "Ice cream", "Stationery").
- isNewCategory: boolean (true ONLY when creating a category not listed in the existing list above).

Keep every name under 80 characters. Output JSON only.`;

      const schema = {
        type: 'object',
        properties: {
          nameEn: { type: 'string' },
          nameKn: { type: 'string' },
          nameHi: { type: 'string' },
          searchQuery: { type: 'string' },
          category: { type: 'string' },
          categoryKn: { type: 'string' },
          categoryHi: { type: 'string' },
          categoryImageQuery: { type: 'string' },
          isNewCategory: { type: 'boolean' },
        },
        required: [
          'nameEn',
          'nameKn',
          'nameHi',
          'searchQuery',
          'category',
          'categoryKn',
          'categoryHi',
          'categoryImageQuery',
          'isNewCategory',
        ],
      };

      const modelsToTry: Array<{ model: string; useMinimalThinking: boolean }> = [
        { model: 'gemini-3.5-flash-lite', useMinimalThinking: false },
        { model: 'gemini-helium', useMinimalThinking: true },
      ];

      type ParsedTranslation = {
        nameEn?: string;
        nameKn?: string;
        nameHi?: string;
        searchQuery?: string;
        category?: string;
        categoryKn?: string;
        categoryHi?: string;
        categoryImageQuery?: string;
        isNewCategory?: boolean;
      };
      let parsed: ParsedTranslation | null = null;
      let lastErr: unknown = null;

      for (const attempt of modelsToTry) {
        if (isModelCoolingDown(attempt.model)) continue;
        try {
          const interaction = await ai.interactions.create({
            model: attempt.model,
            input: prompt,
            store: false,
            ...(attempt.useMinimalThinking
              ? { generation_config: { thinking_level: 'minimal' } }
              : {}),
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema,
            },
          });
          const text = interaction.output_text?.trim();
          if (text) {
            parsed = JSON.parse(text) as ParsedTranslation;
            break;
          }
        } catch (err) {
          lastErr = err;
          if (isRateLimitError(err)) {
            markModelRateLimited(attempt.model, err);
            continue;
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (
            msg.includes('API_KEY_INVALID') ||
            msg.includes('PERMISSION_DENIED')
          ) {
            break;
          }
        }
      }

      if (!parsed) {
        console.warn('Product name translation fallback:', lastErr instanceof Error ? lastErr.message : lastErr);
        const fb = classifyProductCategoryFallback(rawName);
        res.json({
          nameEn: rawName,
          nameKn: rawName,
          nameHi: rawName,
          searchQuery: stripPackSizeForPhotoSearch(rawName) || rawName,
          ...fb,
          translated: false,
        });
        return;
      }

      const nameEn = (sourceLang === 'en' ? rawName : (parsed.nameEn || rawName)).trim().slice(0, 120);
      const rawCategory = (parsed.category || '').trim().slice(0, 60);
      const lowerRawCat = rawCategory.toLowerCase();
      const matchedExisting = availableCategoryMap.get(lowerRawCat);

      let finalCategory = matchedExisting || rawCategory;
      let finalCategoryKn = (parsed.categoryKn || finalCategory).trim().slice(0, 80);
      let finalCategoryHi = (parsed.categoryHi || finalCategory).trim().slice(0, 80);
      let finalImageQuery = (parsed.categoryImageQuery || finalCategory).trim().slice(0, 60);
      let isNewCategory = !matchedExisting && Boolean(rawCategory.length >= 2);

      // Guard against bad/empty/hidden categories returned by the model
      if (
        !finalCategory ||
        finalCategory.length < 2 ||
        finalCategory === 'All' ||
        finalCategory === 'Needs Classification' ||
        finalCategory === 'Needs Review'
      ) {
        const fb = classifyProductCategoryFallback(nameEn);
        finalCategory = availableCategoryMap.get(fb.category.toLowerCase()) || fb.category;
        finalCategoryKn = fb.categoryKn;
        finalCategoryHi = fb.categoryHi;
        finalImageQuery = fb.categoryImageQuery;
        isNewCategory = !availableCategoryMap.has(finalCategory.toLowerCase());
      }

      const result = {
        nameEn,
        nameKn: (sourceLang === 'kn' ? rawName : (parsed.nameKn || nameEn)).trim().slice(0, 120),
        nameHi: (sourceLang === 'hi' ? rawName : (parsed.nameHi || nameEn)).trim().slice(0, 120),
        searchQuery: stripPackSizeForPhotoSearch(parsed.searchQuery || nameEn).slice(0, 80) || nameEn,
        category: finalCategory,
        categoryKn: finalCategoryKn,
        categoryHi: finalCategoryHi,
        categoryImageQuery: finalImageQuery,
        isNewCategory,
      };

      if (productTranslationCache.size > 300) {
        const oldest = productTranslationCache.keys().next().value;
        if (oldest) productTranslationCache.delete(oldest);
      }
      productTranslationCache.set(cacheKey, result);

      res.json({ ...result, translated: true });
    } catch (err) {
      console.error('Translate product name error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: 'Could not translate product name right now.' });
    }
  });

  // Shared helper: query Wikipedia pageimages for clean real photos (ideal for fruits, vegetables, dairy, categories)
  async function queryWikipediaPhotoCandidates(
    term: string,
    limit = 6
  ): Promise<Array<{ url: string; name: string }>> {
    const clean = term.trim();
    if (clean.length < 2) return [];
    const cacheKey = `${clean.toLowerCase()}|${limit}`;
    const cached = wikiCandidatesCache.get(cacheKey);
    if (cached) return cached;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4200);
    const headers = { 'User-Agent': 'KiranaSetu/1.0 (https://kiranasetu.app; catalog image lookup)' };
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
    try {
      const exactUrl = `https://en.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(clean)}&redirects=1&prop=pageimages&piprop=thumbnail&pithumbsize=480&format=json`;
      const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrlimit=${Math.min(8, Math.max(2, limit))}&gsrsearch=${encodeURIComponent(clean)}&prop=pageimages&piprop=thumbnail&pithumbsize=480&format=json`;
      const [exactResp, searchResp] = await Promise.all([
        fetch(exactUrl, { signal: controller.signal, headers }).catch(() => null),
        fetch(searchUrl, { signal: controller.signal, headers }).catch(() => null),
      ]);
      const exactData = exactResp && exactResp.ok ? ((await exactResp.json()) as WikiResp) : null;
      const searchData = searchResp && searchResp.ok ? ((await searchResp.json()) as WikiResp) : null;

      const bannedTitleRe =
        /\b(logo|flag|icon|map|chart|diagram|painting|maggot|disease|virus|list of|company|corporation|history|museum|festival|forbidden|city|town|county|state|river|mountain|lake|person|actor|politician|film|movie|song|album|book|band|team|club|university|building|airport|station|bridge|war|battle|treaty|disambiguation|company|group|limited|ltd|corp|inc)\b/i;
      const queryLower = clean.toLowerCase();
      const queryWords = queryLower
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3);

      const seenUrls = new Set<string>();
      const out: Array<{ url: string; name: string }> = [];

      const pushPages = (data: WikiResp | null, isExact: boolean) => {
        if (!data?.query?.pages) return;
        const pages = Object.values(data.query.pages).sort(
          (a, b) => (a.index ?? 99) - (b.index ?? 99)
        );
        for (const p of pages) {
          const title = (p.title ?? '').trim();
          const src = (p.thumbnail?.source ?? '').trim();
          if (!src || !title || seenUrls.has(src)) continue;
          if (!isExact && bannedTitleRe.test(title)) continue;
          if (/\.svg(\.png)?(\?|$)/i.test(src)) continue;
          if (/ketchup/i.test(title) && !/ketchup|sauce/i.test(queryLower)) continue;
          const titleLower = title.toLowerCase();
          if (!isExact && queryWords.length > 0 && !queryWords.some((w) => titleLower.includes(w))) {
            continue;
          }
          // Even for exact redirect results, block banned non-grocery pages like companies/cities
          if (isExact && bannedTitleRe.test(title)) continue;
          let parsedUrl: URL;
          try {
            parsedUrl = new URL(src);
          } catch {
            continue;
          }
          if (
            parsedUrl.protocol !== 'https:' ||
            (parsedUrl.hostname !== 'upload.wikimedia.org' &&
              parsedUrl.hostname !== 'thumb.wikimedia.org')
          ) {
            continue;
          }
          seenUrls.add(src);
          out.push({ url: src, name: title });
        }
      };

      // Prioritize exact Wikipedia article thumbnail first (fixes Tomato -> Tomato_je.jpg, Sugar, Onion, Potato, Mango, Salt!)
      pushPages(exactData, true);
      pushPages(searchData, false);

      setBoundedCache(wikiCandidatesCache, cacheKey, out, 300);
      return out;
    } catch {
      return [];
    } finally {
      clearTimeout(timeout);
    }
  }

  async function inspectCleanCategoryPhoto(
    ai: GoogleGenAI,
    imgBuffer: Buffer,
    ext: 'jpg' | 'png' | 'webp'
  ): Promise<boolean> {
    const mimeType =
      ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    try {
      if (isModelCoolingDown('gemini-3.5-flash-lite')) return true;
      const interaction = await ai.interactions.create({
        model: 'gemini-3.5-flash-lite',
        store: false,
        input: [
          {
            type: 'image',
            mime_type: mimeType,
            data: imgBuffer.toString('base64'),
          },
          {
            type: 'text',
            text: `Inspect this image for a grocery category card in an online store.
Return ok=true ONLY if it is a clean, bright, recognizable photograph showing the grocery category items (fruits, vegetables, dairy, snacks, stationery, etc.) with NO brand logos, NO text watermarks/posters, NO paintings/drawings/diagrams, NO phone/computer screens, and NO selfies or close-up hands holding objects. Output JSON only.`,
          },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
            },
            required: ['ok'],
          },
        },
      });
      const text = interaction.output_text?.trim();
      if (!text) return true;
      const parsed = JSON.parse(text) as { ok?: boolean };
      return parsed.ok !== false;
    } catch {
      return true;
    }
  }

  // Authenticated Clean Category Photo Lookup & Local Caching (batched parallel download + single-call Vision selection)
  app.post('/api/catalog/find-category-image', async (req, res) => {
    try {
      const uid = await verifyFirebaseIdTokenUid(req.headers.authorization);
      if (!uid) {
        res.status(401).json({ error: 'Authentication required to fetch category photos.' });
        return;
      }

      const categoryName =
        typeof req.body?.categoryName === 'string'
          ? req.body.categoryName.trim().slice(0, 80)
          : '';
      const imageQuery =
        typeof req.body?.imageQuery === 'string' && req.body.imageQuery.trim()
          ? req.body.imageQuery.trim().slice(0, 80)
          : categoryName;

      if (categoryName.length < 2) {
        res.status(400).json({ error: 'Category name is required.' });
        return;
      }

      const lowerCatName = categoryName.toLowerCase();
      const builtInEntry = Object.entries(BUILT_IN_CATEGORY_IMAGE_MAP).find(
        ([k]) => k.toLowerCase() === lowerCatName
      );
      const slug = slugifyCategoryId(categoryName);
      if (builtInEntry) {
        res.json({ slug, imageUrl: builtInEntry[1], source: 'builtin' });
        return;
      }

      const cachedCat = categoryImageSearchCache.get(slug);
      if (cachedCat) {
        res.json(cachedCat);
        return;
      }

      const categoriesDir = await ensureWritableAssetSubdir('categories');
      for (const ext of ['jpg', 'png', 'webp']) {
        const existingPath = path.resolve(categoriesDir, `auto_${slug}.${ext}`);
        if (existingPath.startsWith(categoriesDir + path.sep) && fs.existsSync(existingPath)) {
          const hit = {
            slug,
            imageUrl: `/assets/categories/auto_${slug}.${ext}`,
            source: 'cached',
          };
          setBoundedCache(categoryImageSearchCache, slug, hit, 200);
          res.json(hit);
          return;
        }
      }

      const ai = getGeminiClient();
      const queries = Array.from(
        new Set(
          [
            imageQuery,
            categoryName.replace(/\bfresh\b/gi, '').trim(),
            categoryName.split(/[&,]/)[0]?.trim() || '',
          ].filter((q) => q.length >= 2)
        )
      ).slice(0, 2);

      // Query Wikipedia terms in parallel for fast turnaround
      const candidateLists = await Promise.all(
        queries.map((q) => queryWikipediaPhotoCandidates(q, 5))
      );
      const seenUrls = new Set<string>();
      const wikiCandidates: Array<{ url: string; name: string; hash: string }> = [];
      for (const list of candidateLists) {
        for (const c of list) {
          if (seenUrls.has(c.url)) continue;
          const hash = crypto.createHash('sha1').update(c.url).digest('hex').slice(0, 14);
          if (cleanPhotoVerdictCache.get(`cat:${hash}`) === false) continue;
          seenUrls.add(c.url);
          wikiCandidates.push({ ...c, hash });
        }
      }

      // Download & inspect in parallel batches of 3 (1 Gemini call per batch)
      for (let i = 0; i < Math.min(6, wikiCandidates.length); i += 3) {
        const batch = wikiCandidates.slice(i, i + 3);
        const downloaded = await Promise.all(
          batch.map((c) => downloadImageCandidate(c.url, 1200, 3800))
        );
        const valid: Array<{
          candidate: (typeof batch)[number];
          buffer: Buffer;
          ext: 'jpg' | 'png' | 'webp';
        }> = [];
        for (let j = 0; j < batch.length; j++) {
          const d = downloaded[j];
          if (d) valid.push({ candidate: batch[j], buffer: d.buffer, ext: d.ext });
        }
        if (valid.length === 0) continue;

        const { bestIndex, rejectedIndices } = await selectBestCleanPhotoIndex(
          ai,
          valid.map((v) => ({ buffer: v.buffer, ext: v.ext, name: v.candidate.name })),
          'category',
          categoryName
        );
        for (const rIdx of rejectedIndices) {
          setBoundedCache(cleanPhotoVerdictCache, `cat:${valid[rIdx].candidate.hash}`, false, 600);
        }
        if (bestIndex >= 0 && valid[bestIndex]) {
          const winner = valid[bestIndex];
          setBoundedCache(cleanPhotoVerdictCache, `cat:${winner.candidate.hash}`, true, 600);
          const safeFilename = `auto_${slug}.${winner.ext}`;
          const destPath = path.resolve(categoriesDir, safeFilename);
          if (!destPath.startsWith(categoriesDir + path.sep)) continue;
          await fs.promises.writeFile(destPath, winner.buffer);
          const payload = {
            slug,
            imageUrl: `/assets/categories/${safeFilename}`,
            matchedTitle: winner.candidate.name,
            source: 'wikipedia',
          };
          setBoundedCache(categoryImageSearchCache, slug, payload, 200);
          res.json(payload);
          return;
        }
      }

      res.json({ slug, imageUrl: null, source: 'none' });
    } catch (err) {
      console.error('Find category image error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: 'Could not create category photo right now.' });
    }
  });

  // Authenticated Clean Studio Product Photo Lookup & Local Caching (parallel Open Food Facts + Wikipedia, batched Vision selection)
  app.post('/api/catalog/find-product-image', async (req, res) => {
    try {
      const uid = await verifyFirebaseIdTokenUid(req.headers.authorization);
      if (!uid) {
        res.status(401).json({ error: 'Authentication required to fetch product photos.' });
        return;
      }

      const rawQuery = typeof req.body?.query === 'string' ? req.body.query.trim().slice(0, 120) : '';
      const skip = Number.isFinite(Number(req.body?.skip)) ? Math.max(0, Math.floor(Number(req.body.skip))) : 0;

      const cleanedQuery = stripPackSizeForPhotoSearch(rawQuery);
      if (cleanedQuery.length < 2) {
        res.status(400).json({ error: 'Product name is required to find a photo.' });
        return;
      }

      const resultCacheKey = `${cleanedQuery.toLowerCase()}|${skip}`;
      const cachedResult = productImageSearchCache.get(resultCacheKey);
      if (cachedResult) {
        res.json(cachedResult);
        return;
      }

      const tokenize = (s: string) =>
        s
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s]/gu, ' ')
          .split(/\s+/)
          .filter((t) => t.length >= 2);

      const queryTokens = tokenize(cleanedQuery);

      async function queryOpenFoodFacts(term: string) {
        const key = term.toLowerCase();
        const cachedHits = offHitsCache.get(key);
        if (cachedHits) return cachedHits;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3800);
        try {
          const url = `https://search.openfoodfacts.org/search?q=${encodeURIComponent(term)}&page_size=16&fields=product_name,image_front_url,image_front_small_url,image_front_thumb_url,brands,countries_tags,code`;
          const resp = await fetch(url, {
            signal: controller.signal,
            headers: { 'User-Agent': 'KiranaSetu/1.0 (Grocery Catalog Image Lookup)' },
          });
          if (!resp.ok) return [];
          const data = (await resp.json()) as {
            hits?: Array<{
              product_name?: string;
              image_front_url?: string;
              image_front_small_url?: string;
              image_front_thumb_url?: string;
              brands?: string[] | string;
              countries_tags?: string[];
              code?: string;
            }>;
          };
          const list = Array.isArray(data.hits) ? data.hits : [];
          setBoundedCache(offHitsCache, key, list, 300);
          return list;
        } catch {
          return [];
        } finally {
          clearTimeout(timeout);
        }
      }

      const strippedWikiQuery = cleanedQuery
        .replace(/\bfresh\b|\borganic\b|\blocal\b|\bindian\b/gi, '')
        .trim();

      // Run Open Food Facts & Wikipedia candidate lookups IN PARALLEL (saves a full round-trip on fruits/veggies/loose items!)
      const [initialHits, wikiRawCandidates] = await Promise.all([
        queryOpenFoodFacts(cleanedQuery),
        queryWikipediaPhotoCandidates(strippedWikiQuery || cleanedQuery, 5),
      ]);

      let hits = initialHits;
      const buildScored = (
        rawHits: typeof hits,
        tokens: string[]
      ) => {
        const seen = new Set<string>();
        const cleanedLower = cleanedQuery.toLowerCase();
        const unrelatedSnackRe = /\b(cookie|cookies|bagel|bagels|chip|chips|cracker|cake|ice|candy|soda|cereal|ramen|pizza|burger|soup|sandwich|flavou?red|salted)\b/i;
        const queryHasSnackWord = unrelatedSnackRe.test(cleanedLower);
        const scored: Array<{ url: string; name: string; score: number; hash: string }> = [];
        for (const hit of rawHits) {
          // Prefer sharp 400px front packshot (~20-40KB, crisp for Gemini Vision) over blurry 200px thumbnail
          const candidateUrl =
            (typeof hit.image_front_url === 'string' && hit.image_front_url.trim()) ||
            (typeof hit.image_front_small_url === 'string' && hit.image_front_small_url.trim()) ||
            (typeof hit.image_front_thumb_url === 'string' && hit.image_front_thumb_url.trim()) ||
            '';
          if (!candidateUrl || seen.has(candidateUrl)) continue;
          let parsedUrl: URL;
          try {
            parsedUrl = new URL(candidateUrl);
          } catch {
            continue;
          }
          if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname !== 'images.openfoodfacts.org') {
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

          // Strongly penalize snack/baked hits for raw single-word staples (e.g. "Sugar Sugar Cookies", "Onion Bagel")
          const snackPenalty =
            !queryHasSnackWord && tokens.length === 1 && unrelatedSnackRe.test(prodName) ? 75 : 0;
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

          const hash = crypto.createHash('sha1').update(candidateUrl).digest('hex').slice(0, 14);
          if (cleanPhotoVerdictCache.get(`prod:${hash}`) === false) continue;

          seen.add(candidateUrl);
          scored.push({
            url: candidateUrl,
            name: prodName || cleanedQuery,
            score,
            hash,
          });
        }
        return scored.sort((a, b) => b.score - a.score);
      };

      let candidates = buildScored(hits, queryTokens);

      // If strict multi-word query returned nothing, try core 2 words;
      // for ambiguous 1-word grocery staples (e.g. "salt" where Wikipedia shows a mine rock/city), try a grocery-specific alias.
      if (candidates.length === 0 && queryTokens.length >= 3) {
        const reduced = queryTokens.slice(-2).join(' ');
        hits = await queryOpenFoodFacts(reduced);
        candidates = buildScored(hits, queryTokens.slice(-2));
      } else if (candidates.length === 0 && queryTokens.length === 1) {
        const singleWordAliases: Record<string, string> = {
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
        const alias = singleWordAliases[queryTokens[0]];
        if (alias) {
          hits = await queryOpenFoodFacts(alias);
          candidates = buildScored(hits, tokenize(alias));
        }
      }

      const productsDir = await ensureWritableAssetSubdir('products');
      const ai = getGeminiClient();

      // Helper to inspect a candidate list in fast parallel batches of 3 (1 Vision call per batch)
      const tryCandidateList = async (
        list: Array<{ url: string; name: string; hash: string }>,
        source: 'openfoodfacts' | 'wikipedia'
      ) => {
        if (list.length === 0) return null;
        const startIdx = skip % list.length;
        const ordered: Array<{ candidate: (typeof list)[number]; originalIndex: number }> = [];
        const maxInspect = Math.min(9, list.length);
        for (let offset = 0; offset < maxInspect; offset++) {
          const idx = (startIdx + offset) % list.length;
          ordered.push({ candidate: list[idx], originalIndex: idx });
        }

        // Instant hit if a background-free fitted WebP cutout is already cached locally
        for (const entry of ordered) {
          if (cleanPhotoVerdictCache.get(`prod:${entry.candidate.hash}`) !== true) continue;
          const nobgPath = path.resolve(productsDir, `auto_${entry.candidate.hash}_nobg.webp`);
          if (nobgPath.startsWith(productsDir + path.sep) && fs.existsSync(nobgPath)) {
            return {
              url: `/assets/products/auto_${entry.candidate.hash}_nobg.webp`,
              source,
              matchedName: entry.candidate.name,
              totalMatches: list.length,
              currentIndex: entry.originalIndex,
              backgroundRemoved: true,
            };
          }
        }

        // Keep one fallback candidate only if EVERY cutout fails sanity check (never lose a real product photo)
        let fallbackPlain: {
          entry: (typeof ordered)[number];
          buffer: Buffer;
          ext: 'jpg' | 'png' | 'webp';
        } | null = null;

        // Download & verify in parallel batches of 3, then run local background removal + 600x600 transparent card fit ONLY on the winner
        for (let b = 0; b < ordered.length; b += 3) {
          const batch = ordered.slice(b, b + 3);
          const downloads = await Promise.all(
            batch.map(async (entry) => {
              const fresh = await downloadImageCandidate(entry.candidate.url, 600, 4200);
              return fresh;
            })
          );

          const valid: Array<{
            entry: (typeof batch)[number];
            buffer: Buffer;
            ext: 'jpg' | 'png' | 'webp';
          }> = [];
          for (let j = 0; j < batch.length; j++) {
            const d = downloads[j];
            if (d) valid.push({ entry: batch[j], ...d });
          }
          if (valid.length === 0) continue;

          const { bestIndex, rejectedIndices } = await selectBestCleanPhotoIndex(
            ai,
            valid.map((v) => ({ buffer: v.buffer, ext: v.ext, name: v.entry.candidate.name })),
            'product',
            cleanedQuery
          );
          const rejectedSet = new Set(rejectedIndices);
          for (const rIdx of rejectedIndices) {
            setBoundedCache(cleanPhotoVerdictCache, `prod:${valid[rIdx].entry.candidate.hash}`, false, 600);
          }

          // Try the Vision winner first, then any other non-rejected candidate in the batch if cutout fails sanity check
          const tryOrder: number[] = [];
          if (bestIndex >= 0 && valid[bestIndex]) tryOrder.push(bestIndex);
          for (let idx = 0; idx < valid.length; idx++) {
            if (idx !== bestIndex && !rejectedSet.has(idx)) tryOrder.push(idx);
          }

          for (const candIdx of tryOrder) {
            const winner = valid[candIdx];
            if (!fallbackPlain) fallbackPlain = winner;
            const cutout = await removeBackgroundAndFitToCard(winner.buffer, winner.ext);
            if (cutout.ok && cutout.buffer) {
              setBoundedCache(cleanPhotoVerdictCache, `prod:${winner.entry.candidate.hash}`, true, 600);
              const safeFilename = `auto_${winner.entry.candidate.hash}_nobg.webp`;
              const destPath = path.resolve(productsDir, safeFilename);
              if (!destPath.startsWith(productsDir + path.sep)) continue;
              await fs.promises.writeFile(destPath, cutout.buffer);
              return {
                url: `/assets/products/${safeFilename}`,
                source,
                matchedName: winner.entry.candidate.name,
                totalMatches: list.length,
                currentIndex: winner.entry.originalIndex,
                backgroundRemoved: true,
              };
            }
          }
        }

        // Last-resort fallback if every photo was an extreme close-up: trim & fit into 600x600 transparent card
        if (fallbackPlain) {
          const fittedBytes = await fitPlainImageToCard(fallbackPlain.buffer, fallbackPlain.ext);
          const safeFilename = `auto_${fallbackPlain.entry.candidate.hash}_nobg.webp`;
          const destPath = path.resolve(productsDir, safeFilename);
          if (destPath.startsWith(productsDir + path.sep)) {
            await fs.promises.writeFile(destPath, fittedBytes);
            setBoundedCache(cleanPhotoVerdictCache, `prod:${fallbackPlain.entry.candidate.hash}`, true, 600);
            return {
              url: `/assets/products/${safeFilename}`,
              source,
              matchedName: fallbackPlain.entry.candidate.name,
              totalMatches: list.length,
              currentIndex: fallbackPlain.entry.originalIndex,
              backgroundRemoved: false,
            };
          }
        }
        return null;
      };

      // Filter Wikipedia candidates that aren't cached as rejected
      const wikiPrepared = wikiRawCandidates
        .map((c) => ({
          ...c,
          hash: crypto.createHash('sha1').update(c.url).digest('hex').slice(0, 14),
        }))
        .filter((c) => cleanPhotoVerdictCache.get(`prod:${c.hash}`) !== false);

      // For single-word raw staples/produce (e.g. Tomato, Sugar, Onion, Potato, Mango, Salt),
      // prefer an exact Wikipedia photo when top OFF score is low (e.g. snacks/bagels) or missing.
      const topOffScore = candidates[0]?.score ?? 0;
      const preferWikiFirst =
        queryTokens.length === 1 &&
        wikiPrepared.length > 0 &&
        wikiPrepared[0].name.toLowerCase() === cleanedQuery.toLowerCase() &&
        topOffScore < 135;

      if (preferWikiFirst) {
        const wikiWinner = await tryCandidateList(wikiPrepared, 'wikipedia');
        if (wikiWinner) {
          setBoundedCache(productImageSearchCache, resultCacheKey, wikiWinner, 400);
          res.json(wikiWinner);
          return;
        }
      }

      // Filter out heavily penalized snack mismatches if exact produce/staple failed
      const usableOffCandidates =
        queryTokens.length === 1 && wikiPrepared.length > 0
          ? candidates.filter((c) => c.score >= 80)
          : candidates;

      const offWinner = await tryCandidateList(usableOffCandidates, 'openfoodfacts');
      if (offWinner) {
        setBoundedCache(productImageSearchCache, resultCacheKey, offWinner, 400);
        res.json(offWinner);
        return;
      }

      if (!preferWikiFirst) {
        const wikiWinner = await tryCandidateList(wikiPrepared, 'wikipedia');
        if (wikiWinner) {
          setBoundedCache(productImageSearchCache, resultCacheKey, wikiWinner, 400);
          res.json(wikiWinner);
          return;
        }
      }

      res.json({ url: null, source: 'none', totalMatches: 0, currentIndex: 0 });
    } catch (err) {
      console.error('Find product image error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: 'Could not fetch a product photo right now.' });
    }
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      ocrConfigured: Boolean(
        process.env.GEMINI_API_KEY &&
          process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
      ),
    });
  });

  // Returns ONLY unclaimed registration slot availability (zero owner UIDs, zero inventory, zero PII)
  app.get('/api/owner/available-shops', async (_req, res) => {
    try {
      const slots = await Promise.all(
        REGISTERED_SHOPS_META.map(async (meta) => {
          const shopDoc = await fetchFirestoreDocRest(`shops/${meta.shopId}`);
          const ownerUid =
            typeof shopDoc.data?.ownerUid === 'string'
              ? shopDoc.data.ownerUid.trim()
              : '';
          return {
            shopId: meta.shopId,
            nameEn: meta.nameEn,
            nameKn: meta.nameKn,
            areaEn: meta.areaEn,
            available: !shopDoc.exists || ownerUid === '',
          };
        })
      );
      res.json({ shops: slots.filter((s) => s.available) });
    } catch {
      res.status(500).json({ error: 'Could not check available shops.' });
    }
  });

  // Verifies the authenticated shop owner's single registered shop ID on the server
  app.get('/api/owner/session', async (req, res) => {
    try {
      const authResult = await authorizeShopOwnerRequest(
        req.headers.authorization,
        req.query.shopId
      );
      if (!authResult.ok) {
        res.status(authResult.status).json({ error: authResult.error });
        return;
      }
      res.json({
        authorized: true,
        uid: authResult.uid,
        shopId: authResult.shopId,
      });
    } catch (err) {
      console.error('Owner session verification error:', err);
      res.status(500).json({ error: 'Could not verify shop owner session.' });
    }
  });

  // ── Real-Time Shop Open/Closed & Timings SSE Broadcast (Zero PII) ──
  interface LiveShopStatusEvent {
    shopId: string;
    openingTime: string;
    closingTime: string;
    manualStatus: 'auto' | 'open' | 'closed';
    updatedAtMs: number;
  }

  const LIVE_TIME_HHMM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
  const liveShopStatusCache = new Map<string, LiveShopStatusEvent>();
  const liveShopStatusClients = new Set<express.Response>();

  const parseTimestampMs = (raw: unknown): number => {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  };

  const resolveServerShopTimingsAndStatus = (
    shopId: string,
    shopData: Record<string, string | number | boolean> | null | undefined,
    builtinMeta: { defaultOpeningTime?: string; defaultClosingTime?: string } | undefined,
    docUpdateTime?: string
  ): {
    openingTime: string;
    closingTime: string;
    manualStatus: 'auto' | 'open' | 'closed';
  } => {
    const data = shopData ?? {};
    const firestoreUpdatedAtMs = Math.max(
      parseTimestampMs(data.updatedAt),
      parseTimestampMs(docUpdateTime)
    );
    const cachedLive = liveShopStatusCache.get(shopId);
    let activeCache: LiveShopStatusEvent | undefined = cachedLive;
    if (cachedLive && firestoreUpdatedAtMs > cachedLive.updatedAtMs) {
      // Firestore holds a newer commit than our in-memory SSE cache; evict stale cache.
      liveShopStatusCache.delete(shopId);
      activeCache = undefined;
    }

    const openingTime =
      activeCache?.openingTime ||
      (typeof data.openingTime === 'string' &&
      LIVE_TIME_HHMM_REGEX.test(data.openingTime)
        ? data.openingTime
        : builtinMeta?.defaultOpeningTime ?? '07:30');
    const closingTime =
      activeCache?.closingTime ||
      (typeof data.closingTime === 'string' &&
      LIVE_TIME_HHMM_REGEX.test(data.closingTime)
        ? data.closingTime
        : builtinMeta?.defaultClosingTime ?? '21:30');
    const manualStatus: 'auto' | 'open' | 'closed' =
      activeCache?.manualStatus ||
      (data.manualStatus === 'open' ||
      data.manualStatus === 'closed' ||
      data.manualStatus === 'auto'
        ? data.manualStatus
        : 'auto');

    return { openingTime, closingTime, manualStatus };
  };

  const safeSseWrite = (client: express.Response, chunk: string): boolean => {
    if (client.writableEnded || client.destroyed) {
      liveShopStatusClients.delete(client);
      return false;
    }
    try {
      client.write(chunk);
      return true;
    } catch {
      liveShopStatusClients.delete(client);
      return false;
    }
  };

  app.get('/api/shops/live-status/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const snapshot = Array.from(liveShopStatusCache.values());
    if (!safeSseWrite(res, `event: snapshot\ndata: ${JSON.stringify({ shops: snapshot })}\n\n`)) {
      return;
    }

    liveShopStatusClients.add(res);
    const heartbeat = setInterval(() => {
      if (!safeSseWrite(res, ': heartbeat\n\n')) {
        clearInterval(heartbeat);
      }
    }, 20000);

    const cleanup = () => {
      clearInterval(heartbeat);
      liveShopStatusClients.delete(res);
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  });

  app.post('/api/owner/shops/:shopId/live-status', async (req, res) => {
    try {
      const authResult = await authorizeShopOwnerRequest(
        req.headers.authorization,
        req.params.shopId,
        { requireRequestedShopId: true }
      );
      if (!authResult.ok) {
        res.status(authResult.status).json({ error: authResult.error });
        return;
      }

      const { openingTime, closingTime, manualStatus } = req.body ?? {};
      const openClean = typeof openingTime === 'string' ? openingTime.trim() : '';
      const closeClean = typeof closingTime === 'string' ? closingTime.trim() : '';
      const statusClean =
        manualStatus === 'open' || manualStatus === 'closed' || manualStatus === 'auto'
          ? manualStatus
          : null;

      if (
        !LIVE_TIME_HHMM_REGEX.test(openClean) ||
        !LIVE_TIME_HHMM_REGEX.test(closeClean) ||
        openClean === closeClean ||
        !statusClean
      ) {
        res.status(400).json({ error: 'Valid openingTime, closingTime, and manualStatus are required.' });
        return;
      }

      const eventPayload: LiveShopStatusEvent = {
        shopId: authResult.shopId,
        openingTime: openClean,
        closingTime: closeClean,
        manualStatus: statusClean,
        updatedAtMs: Date.now(),
      };
      liveShopStatusCache.set(authResult.shopId, eventPayload);

      const serialized = `event: shop-status\ndata: ${JSON.stringify(eventPayload)}\n\n`;
      for (const client of Array.from(liveShopStatusClients)) {
        safeSseWrite(client, serialized);
      }

      res.json({ ok: true, event: eventPayload });
    } catch (err) {
      console.error('Live shop status update error:', err);
      res.status(500).json({ error: 'Could not broadcast shop status update.' });
    }
  });

  const computeServerDistanceMeters = (
    lat1: number,
    lng1: number,
    lat2: number,
    lng2: number
  ): number => {
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const R = 6371000;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) *
        Math.cos(toRad(lat2)) *
        Math.sin(dLng / 2) *
        Math.sin(dLng / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  };

  // ── Public Non-PII Registered KiranaSetu Shop Locations (for Registration Map & Discovery) ──
  app.get('/api/shops/registered-locations', async (_req, res) => {
    try {
      const liveDocs = await listShopsRest();
      const now = new Date();
      const seen = new Set<string>();
      const shops: Array<{
        shopId: string;
        nameEn: string;
        nameKn: string;
        areaEn: string;
        addressEn: string;
        lat: number;
        lng: number;
        openingTime: string;
        closingTime: string;
        manualStatus: 'auto' | 'open' | 'closed';
        isOpenNow: boolean;
        accentHex: string;
      }> = [];

      for (const item of liveDocs) {
        seen.add(item.shopId);
        if (
          item.data.approved === false ||
          item.data.verificationStatus === 'rejected' ||
          item.data.removedFromWebsite === true
        ) {
          continue;
        }
        const builtin = REGISTERED_SHOPS_META.find(
          (m) => m.shopId === item.shopId
        );
        const lat =
          typeof item.data.lat === 'number' && Number.isFinite(item.data.lat)
            ? item.data.lat
            : (builtin?.lat ?? 0);
        const lng =
          typeof item.data.lng === 'number' && Number.isFinite(item.data.lng)
            ? item.data.lng
            : (builtin?.lng ?? 0);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
          continue;
        }
        const { openingTime, closingTime, manualStatus } =
          resolveServerShopTimingsAndStatus(
            item.shopId,
            item.data,
            builtin,
            item.updateTime
          );

        shops.push({
          shopId: item.shopId,
          nameEn: String(item.data.nameEn ?? builtin?.nameEn ?? item.shopId),
          nameKn: String(item.data.nameKn ?? builtin?.nameKn ?? item.data.nameEn ?? item.shopId),
          areaEn: String(item.data.areaEn ?? builtin?.areaEn ?? ''),
          addressEn: String(item.data.addressEn ?? item.data.areaEn ?? builtin?.areaEn ?? ''),
          lat: Number(lat.toFixed(6)),
          lng: Number(lng.toFixed(6)),
          openingTime,
          closingTime,
          manualStatus,
          isOpenNow: isShopOpenInIst(openingTime, closingTime, manualStatus, now),
          accentHex:
            typeof item.data.accentHex === 'string' && /^#[0-9a-fA-F]{6}$/.test(item.data.accentHex)
              ? item.data.accentHex
              : '#375CA8',
        });
      }

      for (const meta of REGISTERED_SHOPS_META) {
        if (seen.has(meta.shopId)) continue;
        const { openingTime, closingTime, manualStatus } =
          resolveServerShopTimingsAndStatus(meta.shopId, null, meta);
        shops.push({
          shopId: meta.shopId,
          nameEn: meta.nameEn,
          nameKn: meta.nameKn,
          areaEn: meta.areaEn,
          addressEn: meta.areaEn,
          lat: meta.lat,
          lng: meta.lng,
          openingTime,
          closingTime,
          manualStatus,
          isOpenNow: isShopOpenInIst(openingTime, closingTime, manualStatus, now),
          accentHex: '#375CA8',
        });
      }

      res.json({ shops });
    } catch {
      res.status(500).json({ error: 'Could not load registered shop locations.' });
    }
  });

  // ── Duplicate Shop Registration Validator ──
  const normalizeTextKey = (val: unknown): string =>
    String(val ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();

  const normalizePhoneDigits = (val: unknown): string =>
    String(val ?? '').replace(/\D+/g, '').slice(-10);

  app.post('/api/shops/check-duplicate', async (req, res) => {
    try {
      const {
        shopName,
        areaEn,
        phone,
        lat,
        lng,
        placeId,
        ignoreShopId,
      } = req.body ?? {};

      const cleanName = normalizeTextKey(shopName);
      const cleanArea = normalizeTextKey(areaEn);
      const cleanPhone = normalizePhoneDigits(phone);
      const cleanPlaceId = typeof placeId === 'string' ? placeId.trim() : '';
      const numLat = Number(lat);
      const numLng = Number(lng);
      const hasCoords =
        Number.isFinite(numLat) &&
        Number.isFinite(numLng) &&
        numLat >= -90 &&
        numLat <= 90 &&
        numLng >= -180 &&
        numLng <= 180 &&
        !(numLat === 0 && numLng === 0);

      const liveDocs = await listShopsRest();
      const combinedCandidates: Array<{
        shopId: string;
        nameEn: string;
        areaEn: string;
        phone: string;
        placeId: string;
        lat: number;
        lng: number;
      }> = [];

      const seenIds = new Set<string>();
      for (const item of liveDocs) {
        seenIds.add(item.shopId);
        const builtin = REGISTERED_SHOPS_META.find((m) => m.shopId === item.shopId);
        combinedCandidates.push({
          shopId: item.shopId,
          nameEn: String(item.data.nameEn ?? builtin?.nameEn ?? item.shopId),
          areaEn: String(item.data.areaEn ?? builtin?.areaEn ?? ''),
          phone: String(item.data.phone ?? ''),
          placeId: String(item.data.placeId ?? ''),
          lat:
            typeof item.data.lat === 'number'
              ? item.data.lat
              : (builtin?.lat ?? 0),
          lng:
            typeof item.data.lng === 'number'
              ? item.data.lng
              : (builtin?.lng ?? 0),
        });
      }
      for (const meta of REGISTERED_SHOPS_META) {
        if (!seenIds.has(meta.shopId)) {
          combinedCandidates.push({
            shopId: meta.shopId,
            nameEn: meta.nameEn,
            areaEn: meta.areaEn,
            phone: '',
            placeId: '',
            lat: meta.lat,
            lng: meta.lng,
          });
        }
      }

      for (const existing of combinedCandidates) {
        if (ignoreShopId && existing.shopId === ignoreShopId) continue;

        if (cleanPlaceId && existing.placeId && cleanPlaceId === existing.placeId) {
          res.json({
            duplicate: true,
            matchedShopName: existing.nameEn,
            reason: `This Google Maps location is already registered as "${existing.nameEn}".`,
          });
          return;
        }

        const existingPhone = normalizePhoneDigits(existing.phone);
        if (cleanPhone.length >= 8 && existingPhone && cleanPhone === existingPhone) {
          res.json({
            duplicate: true,
            matchedShopName: existing.nameEn,
            reason: `This contact phone number is already registered with "${existing.nameEn}".`,
          });
          return;
        }

        const existingName = normalizeTextKey(existing.nameEn);
        const existingArea = normalizeTextKey(existing.areaEn);

        if (
          cleanName &&
          existingName &&
          cleanName === existingName &&
          cleanArea &&
          existingArea &&
          (existingArea.includes(cleanArea) || cleanArea.includes(existingArea))
        ) {
          res.json({
            duplicate: true,
            matchedShopName: existing.nameEn,
            reason: `"${existing.nameEn}" is already registered in ${existing.areaEn || 'this area'}.`,
          });
          return;
        }

        if (
          hasCoords &&
          Number.isFinite(existing.lat) &&
          Number.isFinite(existing.lng) &&
          !(existing.lat === 0 && existing.lng === 0)
        ) {
          const distMeters = computeServerDistanceMeters(
            numLat,
            numLng,
            existing.lat,
            existing.lng
          );
          if (distMeters <= 25) {
            res.json({
              duplicate: true,
              matchedShopName: existing.nameEn,
              reason: `Another KiranaSetu shop ("${existing.nameEn}") is already pinned within ${Math.max(1, Math.round(distMeters))}m of this exact location. Move the pin to your exact storefront.`,
            });
            return;
          }
          if (
            distMeters <= 75 &&
            cleanName &&
            existingName &&
            (cleanName.includes(existingName) || existingName.includes(cleanName))
          ) {
            res.json({
              duplicate: true,
              matchedShopName: existing.nameEn,
              reason: `A shop named "${existing.nameEn}" is already registered at these coordinates.`,
            });
            return;
          }
        }
      }

      res.json({ duplicate: false });
    } catch {
      res.status(500).json({ error: 'Could not validate shop uniqueness.' });
    }
  });

  // ── Mandatory Customer Address & Coordinate Validator (Frontend + Backend Enforcement) ──
  app.post('/api/customers/validate-registration', (req, res) => {
    try {
      const { fullName, address, lat, lng } = req.body ?? {};
      const cleanName = typeof fullName === 'string' ? fullName.trim() : '';
      const cleanAddress = typeof address === 'string' ? address.trim() : '';
      const numLat = Number(lat);
      const numLng = Number(lng);

      if (cleanName.length < 2 || cleanName.length > 100) {
        res.status(400).json({
          valid: false,
          code: 'INVALID_NAME',
          error: 'Please enter your full name (at least 2 characters).',
        });
        return;
      }

      if (cleanAddress.length < 8 || cleanAddress.length > 240) {
        res.status(400).json({
          valid: false,
          code: 'ADDRESS_REQUIRED',
          error:
            'A complete delivery address (at least 8 characters) is mandatory for customer registration.',
        });
        return;
      }

      if (
        !Number.isFinite(numLat) ||
        !Number.isFinite(numLng) ||
        numLat < -90 ||
        numLat > 90 ||
        numLng < -180 ||
        numLng > 180 ||
        (Math.abs(numLat) < 0.0001 && Math.abs(numLng) < 0.0001)
      ) {
        res.status(400).json({
          valid: false,
          code: 'COORDINATES_REQUIRED',
          error:
            'Please select and confirm your exact delivery pin on Google Maps before continuing.',
        });
        return;
      }

      res.json({
        valid: true,
        normalizedAddress: cleanAddress,
        lat: Number(numLat.toFixed(6)),
        lng: Number(numLng.toFixed(6)),
      });
    } catch {
      res.status(500).json({ valid: false, error: 'Could not validate customer registration.' });
    }
  });

  // ── Smart Single-Shop Live Basket Revalidation (Before Transfer or Checkout) ──
  const PRODUCT_ID_SAFE_REGEX = /^[a-zA-Z0-9_-]{1,80}$/;

  app.post('/api/basket/revalidate-shop', async (req, res) => {
    try {
      const verified = await verifyFirebaseBearerToken(req.headers.authorization);
      if (!verified) {
        res.status(401).json({ error: 'Authentication required to verify shop inventory.' });
        return;
      }

      const { targetStoreId, items } = req.body ?? {};
      const cleanStoreId = typeof targetStoreId === 'string' ? targetStoreId.trim() : '';
      if (!isValidShopSlug(cleanStoreId)) {
        res.status(400).json({ error: 'Invalid target shop selected.' });
        return;
      }

      if (!Array.isArray(items) || items.length === 0 || items.length > 60) {
        res.status(400).json({ error: 'Basket must contain between 1 and 60 items.' });
        return;
      }

      const normalizedItems: Array<{ productId: string; quantity: number }> = [];
      for (const entry of items) {
        const pid = typeof entry?.productId === 'string' ? entry.productId.trim() : '';
        const qty = Number(entry?.quantity);
        if (!PRODUCT_ID_SAFE_REGEX.test(pid) || !Number.isFinite(qty) || qty <= 0) {
          res.status(400).json({ error: 'Invalid product or quantity in basket.' });
          return;
        }
        normalizedItems.push({ productId: pid, quantity: Math.round(qty) });
      }

      const builtinMeta = REGISTERED_SHOPS_META.find((m) => m.shopId === cleanStoreId);
      const shopRes = await fetchFirestoreDocRest(
        `shops/${cleanStoreId}`,
        verified.idToken
      );

      if (!builtinMeta && (!shopRes.exists || !shopRes.data)) {
        res.status(404).json({ error: 'Selected shop was not found.' });
        return;
      }

      const shopData = shopRes.data ?? {};
      if (shopData.approved === false || shopData.verificationStatus === 'rejected') {
        res.status(403).json({ error: 'Selected shop is not currently accepting orders.' });
        return;
      }

      const { openingTime, closingTime, manualStatus } =
        resolveServerShopTimingsAndStatus(
          cleanStoreId,
          shopData,
          builtinMeta,
          shopRes.updateTime
        );

      const isOpen = isShopOpenInIst(openingTime, closingTime, manualStatus, new Date());
      if (!isOpen) {
        res.status(409).json({
          ok: false,
          isOpen: false,
          code: 'SHOP_CLOSED',
          error: `${String(shopData.nameEn ?? builtinMeta?.nameEn ?? 'This shop')} is currently closed. Please choose an OPEN shop.`,
        });
        return;
      }

      const checkedItems = await Promise.all(
        normalizedItems.map(async (item) => {
          const invRes = await fetchFirestoreDocRest(
            `shops/${cleanStoreId}/inventory/${item.productId}`,
            verified.idToken
          );
          if (!invRes.exists || !invRes.data) {
            return {
              productId: item.productId,
              requestedQty: item.quantity,
              hasLiveDoc: false,
              available: true,
              stockBaseQty: null as number | null,
              price: null as number | null,
              sufficient: true,
            };
          }
          const d = invRes.data;
          const deleted = d.deleted === true;
          const priceUnavailable = d.priceUnavailable === true;
          const livePrice = typeof d.price === 'number' && Number.isFinite(d.price) ? d.price : 0;
          const rawStock =
            typeof d.stockBaseQty === 'number'
              ? d.stockBaseQty
              : typeof d.stockQty === 'number'
                ? d.stockQty
                : 0;
          const isAvail =
            !deleted &&
            !priceUnavailable &&
            livePrice > 0 &&
            d.available !== false &&
            rawStock > 0;
          const sufficient = isAvail && rawStock >= item.quantity;
          return {
            productId: item.productId,
            requestedQty: item.quantity,
            hasLiveDoc: true,
            available: isAvail,
            stockBaseQty: rawStock,
            price: livePrice,
            sufficient,
          };
        })
      );

      const insufficientItems = checkedItems.filter((i) => !i.sufficient);
      if (insufficientItems.length > 0) {
        res.status(409).json({
          ok: false,
          isOpen: true,
          code: 'INSUFFICIENT_STOCK',
          storeId: cleanStoreId,
          items: checkedItems,
          insufficientItems,
          error: `${insufficientItems.length} item${
            insufficientItems.length > 1 ? 's are' : ' is'
          } out of stock or have insufficient quantity at ${String(
            shopData.nameEn ?? builtinMeta?.nameEn ?? 'this shop'
          )}.`,
        });
        return;
      }

      res.json({
        ok: true,
        isOpen: true,
        storeId: cleanStoreId,
        openingTime,
        closingTime,
        manualStatus,
        items: checkedItems,
        insufficientItems: [],
      });
    } catch (err) {
      console.error('Basket revalidation error:', err);
      res.status(500).json({ error: 'Could not verify live stock for the selected shop.' });
    }
  });

  // ── Server-Side Checkout Validation (Closed-Shop Block, Mandatory Address, Live Stock, Radius & Schedule Check) ──
  app.post('/api/orders/validate-checkout', async (req, res) => {
    try {
      const verified = await verifyFirebaseBearerToken(req.headers.authorization);
      if (!verified) {
        res.status(401).json({ error: 'Authentication required to place an order.' });
        return;
      }

      const {
        storeId,
        fulfilmentMode,
        scheduleType,
        scheduledDate,
        scheduledSlot,
        customerLat,
        customerLng,
        customerAddress,
        items,
      } = req.body ?? {};

      const cleanStoreId = typeof storeId === 'string' ? storeId.trim() : '';
      if (!isValidShopSlug(cleanStoreId)) {
        res.status(400).json({ error: 'Invalid shop selected.' });
        return;
      }

      const builtinMeta = REGISTERED_SHOPS_META.find((m) => m.shopId === cleanStoreId);
      const shopRes = await fetchFirestoreDocRest(
        `shops/${cleanStoreId}`,
        verified.idToken
      );

      if (!builtinMeta && (!shopRes.exists || !shopRes.data)) {
        res.status(404).json({ error: 'Selected shop was not found.' });
        return;
      }

      const shopData = shopRes.data ?? {};
      if (shopData.approved === false || shopData.verificationStatus === 'rejected') {
        res.status(403).json({ error: 'This shop is not active for customer orders.' });
        return;
      }

      const { openingTime, closingTime, manualStatus } =
        resolveServerShopTimingsAndStatus(
          cleanStoreId,
          shopData,
          builtinMeta,
          shopRes.updateTime
        );

      const now = new Date();
      const openNow = isShopOpenInIst(openingTime, closingTime, manualStatus, now);
      if (!openNow) {
        res.status(409).json({
          error: `Shop Closed — ${String(
            shopData.nameEn ?? builtinMeta?.nameEn ?? 'This shop'
          )} is currently closed and not accepting orders right now.`,
          code: 'SHOP_CLOSED',
        });
        return;
      }

      if (fulfilmentMode === 'shop-delivery') {
        const cleanAddr = typeof customerAddress === 'string' ? customerAddress.trim() : '';
        if (customerAddress !== undefined && cleanAddr.length < 8) {
          res.status(400).json({
            error: 'A valid delivery address is mandatory for home delivery.',
            code: 'ADDRESS_REQUIRED',
          });
          return;
        }
        const shopLat =
          typeof shopData.lat === 'number' ? shopData.lat : builtinMeta?.lat;
        const shopLng =
          typeof shopData.lng === 'number' ? shopData.lng : builtinMeta?.lng;
        const radiusKm =
          typeof shopData.deliveryRadiusKm === 'number'
            ? shopData.deliveryRadiusKm
            : (builtinMeta?.defaultDeliveryRadiusKm ?? 3);
        const cLat = Number(customerLat);
        const cLng = Number(customerLng);
        if (
          typeof shopLat === 'number' &&
          typeof shopLng === 'number' &&
          Number.isFinite(cLat) &&
          Number.isFinite(cLng)
        ) {
          const distKm = computeServerDistanceKm(cLat, cLng, shopLat, shopLng);
          if (distKm > radiusKm) {
            res.status(400).json({
              error: `Your delivery address (${distKm} km away) is outside this shop's ${radiusKm} km delivery zone. Please switch to Self Pickup.`,
              code: 'OUTSIDE_DELIVERY_RADIUS',
            });
            return;
          }
        }
      }

      if (scheduleType === 'scheduled') {
        const cleanDate = typeof scheduledDate === 'string' ? scheduledDate.trim() : '';
        const cleanSlot = typeof scheduledSlot === 'string' ? scheduledSlot.trim() : '';
        if (!isServerValidSlot(cleanDate, cleanSlot, openingTime, closingTime, now)) {
          res.status(400).json({
            error:
              'Selected schedule date or time slot is outside this shop’s operating hours. Please pick a valid slot.',
            code: 'INVALID_SCHEDULE_SLOT',
          });
          return;
        }
      }

      // Live server-side stock revalidation for every basket item (guards concurrent orders)
      if (Array.isArray(items) && items.length > 0 && items.length <= 60) {
        for (const entry of items) {
          const pid = typeof entry?.productId === 'string' ? entry.productId.trim() : '';
          const qty = Number(entry?.quantity);
          if (!PRODUCT_ID_SAFE_REGEX.test(pid) || !Number.isFinite(qty) || qty <= 0) {
            res.status(400).json({
              error: 'Invalid product or quantity in order basket.',
              code: 'INVALID_ITEM',
            });
            return;
          }
          const invRes = await fetchFirestoreDocRest(
            `shops/${cleanStoreId}/inventory/${pid}`,
            verified.idToken
          );
          if (invRes.exists && invRes.data) {
            const d = invRes.data;
            const rawStock =
              typeof d.stockBaseQty === 'number'
                ? d.stockBaseQty
                : typeof d.stockQty === 'number'
                  ? d.stockQty
                  : 0;
            const livePrice = typeof d.price === 'number' ? d.price : 0;
            if (
              d.deleted === true ||
              d.priceUnavailable === true ||
              livePrice <= 0 ||
              d.available === false ||
              rawStock < Math.round(qty)
            ) {
              res.status(409).json({
                error:
                  'One or more items in your basket just went out of stock or have insufficient quantity. Please review your basket.',
                code: 'INSUFFICIENT_STOCK',
                productId: pid,
                availableStock: rawStock,
              });
              return;
            }
          }
        }
      }

      res.json({
        ok: true,
        storeId: cleanStoreId,
        openingTime,
        closingTime,
        manualStatus,
      });
    } catch (err) {
      console.error('Checkout validation error:', err);
      res.status(500).json({ error: 'Could not validate order checkout.' });
    }
  });

  // Validates shop-level route/URL access on the server; returns 403 Forbidden for any other shop
  app.all('/api/owner/shops/:shopId/*', async (req, res) => {
    try {
      const authResult = await authorizeShopOwnerRequest(
        req.headers.authorization,
        req.params.shopId,
        { requireRequestedShopId: true }
      );
      if (!authResult.ok) {
        res.status(authResult.status).json({ error: authResult.error });
        return;
      }
      if (req.path.endsWith('/access') && req.method === 'GET') {
        res.json({
          authorized: true,
          uid: authResult.uid,
          shopId: authResult.shopId,
        });
        return;
      }
      res.status(404).json({ error: 'Shop owner endpoint not found.' });
    } catch (err) {
      console.error('Owner shop wildcard access check error:', err);
      res.status(500).json({ error: 'Could not verify shop access.' });
    }
  });

  app.get('/api/owner/shops/:shopId', async (req, res) => {
    try {
      const authResult = await authorizeShopOwnerRequest(
        req.headers.authorization,
        req.params.shopId,
        { requireRequestedShopId: true }
      );
      if (!authResult.ok) {
        res.status(authResult.status).json({ error: authResult.error });
        return;
      }
      res.json({
        authorized: true,
        uid: authResult.uid,
        shopId: authResult.shopId,
      });
    } catch (err) {
      console.error('Owner shop access check error:', err);
      res.status(500).json({ error: 'Could not verify shop access.' });
    }
  });

  // ── Free OpenStreetMap Nominatim Geocoding Proxy (Compliant User-Agent + Throttle + Cache) ──
  interface CacheEntry {
    expiresAt: number;
    payload: unknown;
  }

  interface NominatimSearchItem {
    place_id?: number;
    lat?: string;
    lon?: string;
    name?: string;
    display_name?: string;
    addresstype?: string;
    type?: string;
    class?: string;
    importance?: number;
    address?: Record<string, string | undefined>;
    matchType?: 'exact' | 'normalized' | 'broader_area';
  }

  const reverseGeoCache = new Map<string, CacheEntry>();
  const searchGeoCache = new Map<string, CacheEntry>();
  const NOMINATIM_HEADERS = {
    'User-Agent':
      'KiranaSetu/1.0 (https://kiranasetu.local; OpenStreetMap Nominatim Geocoder)',
    Accept: 'application/json',
    'Accept-Language': 'en-IN,en;q=0.9',
  };

  // Strict Nominatim usage-policy rate limiter (>= 1050ms spacing between outbound requests)
  const NOMINATIM_MIN_INTERVAL_MS = 1050;
  let nominatimNextAllowedAt = 0;
  let nominatimQueue: Promise<void> = Promise.resolve();

  function enqueueNominatimFetch(url: string): Promise<Response> {
    const task = nominatimQueue.then(async () => {
      const waitMs = nominatimNextAllowedAt - Date.now();
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      nominatimNextAllowedAt = Date.now() + NOMINATIM_MIN_INTERVAL_MS;
      return fetch(url, {
        headers: NOMINATIM_HEADERS,
        signal: AbortSignal.timeout(9000),
      });
    });

    nominatimQueue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  function sanitizeSearchQuery(raw: unknown): string {
    return String(raw ?? '')
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      // Normalize comma spacing ("virupinakoppa,shivamogga ,Karnataka" -> "virupinakoppa, shivamogga, Karnataka")
      .replace(/\s*,\s*/g, ', ')
      .replace(/\s+/g, ' ')
      // Strip leading/trailing punctuation such as trailing periods ("Karnataka.")
      .replace(/^[\s,.;:!?-]+|[\s,.;:!?-]+$/g, '')
      .trim()
      .slice(0, 160);
  }

  function buildIndianNormalizedVariants(query: string): string[] {
    const variants: string[] = [];
    const seen = new Set<string>([query.toLowerCase()]);

    const addVariant = (candidate: string) => {
      const clean = sanitizeSearchQuery(candidate);
      if (clean.length < 2) return;
      const key = clean.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        variants.push(clean);
      }
    };

    const trimToAreaCity = (text: string): string => {
      const parts = text
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      if (parts.length >= 3) {
        const last = parts[parts.length - 1].toLowerCase();
        const withoutCountry = last === 'india' ? parts.slice(0, -1) : parts;
        if (withoutCountry.length >= 2) {
          return `${withoutCountry[0]}, ${withoutCountry[1]}`;
        }
      }
      return text;
    };

    // 1. Common Indian OSM spelling & compound-suffix splitting
    //    (e.g., Bazaar -> Bazar, Gandhipuram -> Gandhi Puram, vinobhanagar -> vinobha nagar)
    const splitCompound = query
      .replace(/\bbazaar\b/gi, 'Bazar')
      .replace(
        /\b([a-z]{3,})(puram|pura|nagara|nagar|pete|halli|koppa|kere|layout|colony|extension)\b/gi,
        '$1 $2'
      );
    addVariant(splitCompound);
    addVariant(trimToAreaCity(splitCompound));

    // 2. Phonetic Indian transliteration normalization on the locality part
    //    (e.g., "vinobha nagar" -> "vinoba nagar", "vinobhanagar" -> "vinoba nagar")
    const parts = splitCompound
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      const firstPart = parts[0];
      const deAspirated = firstPart
        .replace(/bh/gi, 'b')
        .replace(/dh/gi, 'd')
        .replace(/gh/gi, 'g')
        .replace(/kh/gi, 'k')
        .replace(/th/gi, 't')
        .replace(/ph/gi, 'p')
        .replace(/ee/gi, 'i')
        .replace(/oo/gi, 'u');
      if (deAspirated.toLowerCase() !== firstPart.toLowerCase()) {
        const rejoined = [deAspirated, ...parts.slice(1)].join(', ');
        addVariant(trimToAreaCity(rejoined));
        addVariant(rejoined);
      }

      // 3. Kannada trailing "-a" suffix toggle ("nagar" <-> "nagara", "puram" -> "pura")
      if (/\bnagar\b/i.test(firstPart)) {
        const withNagara = firstPart.replace(/\bnagar\b/gi, 'nagara');
        addVariant(trimToAreaCity([withNagara, ...parts.slice(1)].join(', ')));
      }
    }

    // 4. Trim 3+ part queries like "Area, City, State" -> "Area, City"
    addVariant(trimToAreaCity(query));

    return variants.slice(0, 3);
  }

  function buildBroaderFallbackQuery(query: string): string | null {
    const parts = query
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length < 2) return null;
    const broader = parts.slice(1).join(', ').trim();
    return broader.length >= 2 ? broader : null;
  }

  async function fetchNominatimSearch(
    term: string,
    limit = 8
  ): Promise<NominatimSearchItem[]> {
    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('q', term);
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('dedupe', '1');
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('countrycodes', 'in');

    const upstream = await enqueueNominatimFetch(url.toString());
    if (!upstream.ok) {
      throw new Error(`Nominatim HTTP ${upstream.status}`);
    }
    const text = (await upstream.text()).trim();
    if (!text.startsWith('[')) {
      throw new Error('Non-JSON Nominatim search response');
    }
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as NominatimSearchItem[]) : [];
  }

  interface PhotonFeatureRaw {
    geometry?: { coordinates?: [number, number] };
    properties?: {
      osm_id?: number;
      osm_value?: string;
      osm_key?: string;
      type?: string;
      name?: string;
      street?: string;
      housenumber?: string;
      district?: string;
      locality?: string;
      city?: string;
      county?: string;
      state?: string;
      postcode?: string;
      country?: string;
      countrycode?: string;
    };
  }

  /**
   * Free OpenStreetMap Photon fuzzy geocoder (photon.komoot.io) used when strict
   * Nominatim matching misses Indian spelling/transliteration variants.
   */
  async function fetchPhotonOsmSearch(
    term: string,
    limit = 6
  ): Promise<NominatimSearchItem[]> {
    const url = new URL('https://photon.komoot.io/api/');
    url.searchParams.set('q', term);
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('lang', 'en');

    const res = await fetch(url.toString(), {
      headers: {
        'User-Agent': 'KiranaSetu/1.0',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(6500),
    });
    if (!res.ok) return [];
    const text = (await res.text()).trim();
    if (!text.startsWith('{')) return [];
    const json = JSON.parse(text) as { features?: PhotonFeatureRaw[] };
    const features = Array.isArray(json.features) ? json.features : [];

    const mapped: NominatimSearchItem[] = [];
    for (const feat of features) {
      const coords = feat.geometry?.coordinates;
      const p = feat.properties;
      if (!coords || coords.length < 2 || !p) continue;
      // Restrict to India
      if (
        p.countrycode &&
        p.countrycode.toUpperCase() !== 'IN'
      ) {
        continue;
      }
      const lon = Number(coords[0]);
      const lat = Number(coords[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;

      const displayParts: string[] = [];
      const pushUnique = (v?: string) => {
        const c = (v ?? '').trim();
        if (!c) return;
        if (!displayParts.some((d) => d.toLowerCase() === c.toLowerCase())) {
          displayParts.push(c);
        }
      };
      pushUnique(p.name);
      pushUnique(p.street);
      pushUnique(p.locality);
      pushUnique(p.district);
      pushUnique(p.city);
      pushUnique(p.county);
      pushUnique(p.state);
      pushUnique(p.postcode);
      pushUnique(p.country || 'India');

      const displayName = displayParts.join(', ');
      if (!displayName) continue;

      mapped.push({
        place_id: p.osm_id,
        lat: lat.toFixed(7),
        lon: lon.toFixed(7),
        display_name: displayName,
        name: p.name,
        addresstype: p.type || p.osm_value,
        type: p.osm_value || p.type,
        class: p.osm_key,
        importance: 0.45,
        address: {
          house_number: p.housenumber,
          road: p.street,
          suburb: p.locality || p.district,
          neighbourhood: p.district,
          city: p.city,
          county: p.county,
          state_district: p.county,
          state: p.state,
          postcode: p.postcode,
        },
        matchType: 'normalized',
      });
    }
    return mapped;
  }

  function rankAndDedupeSearchResults(
    items: NominatimSearchItem[],
    originalQuery: string
  ): NominatimSearchItem[] {
    const seenIds = new Set<string>();
    const seenGeo = new Set<string>();
    const deduped: NominatimSearchItem[] = [];

    for (const item of items) {
      const lat = Number(item.lat);
      const lon = Number(item.lon);
      const displayName = String(item.display_name ?? '').trim();
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || !displayName) {
        continue;
      }
      const idKey = item.place_id ? `id:${item.place_id}` : '';
      const geoKey = `${lat.toFixed(4)},${lon.toFixed(4)}:${displayName.toLowerCase()}`;
      if ((idKey && seenIds.has(idKey)) || seenGeo.has(geoKey)) continue;
      if (idKey) seenIds.add(idKey);
      seenGeo.add(geoKey);
      deduped.push(item);
    }

    const tokens = originalQuery
      .toLowerCase()
      .split(/[\s,]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 3 && t !== 'india' && t !== 'karnataka');

    const scoreItem = (item: NominatimSearchItem): number => {
      let score = typeof item.importance === 'number' ? item.importance * 10 : 0;
      const hay = `${item.name ?? ''} ${item.display_name ?? ''}`.toLowerCase();
      const addrCity = `${item.address?.city ?? ''} ${item.address?.town ?? ''} ${item.address?.state_district ?? ''} ${item.address?.county ?? ''}`.toLowerCase();

      for (const tok of tokens) {
        const altTok = tok === 'bazaar' ? 'bazar' : tok;
        const deAspTok = tok.replace(/bh/g, 'b').replace(/dh/g, 'd');
        if (
          hay.includes(tok) ||
          hay.includes(altTok) ||
          hay.includes(deAspTok)
        ) {
          score += 6;
        }
        if (addrCity.includes(tok)) {
          score += 5;
        }
      }

      // Prefer real localities, areas, cities, and streets over unrelated monuments/buildings
      const type = (item.addresstype ?? item.type ?? '').toLowerCase();
      if (
        [
          'suburb',
          'neighbourhood',
          'quarter',
          'city',
          'town',
          'village',
          'hamlet',
          'locality',
          'district',
          'road',
          'street',
          'secondary',
          'primary',
          'residential',
          'commercial',
        ].includes(type)
      ) {
        score += 5;
      } else if (['building', 'historic', 'monument', 'plant', 'generator'].includes(type)) {
        score -= 4;
      }

      if (item.matchType === 'broader_area') {
        score -= 6;
      }

      return score;
    };

    return deduped.sort((a, b) => scoreItem(b) - scoreItem(a)).slice(0, 8);
  }

  app.get('/api/geocode/reverse', async (req, res) => {
    try {
      const lat = Number(req.query.lat);
      const lon = Number(req.query.lon ?? req.query.lng);
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        lat < -90 ||
        lat > 90 ||
        lon < -180 ||
        lon > 180
      ) {
        res.status(400).json({ error: 'Valid latitude and longitude are required.' });
        return;
      }

      const cacheKey = `${lat.toFixed(5)},${lon.toFixed(5)}`;
      const cached = reverseGeoCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        res.json(cached.payload);
        return;
      }

      const url = new URL('https://nominatim.openstreetmap.org/reverse');
      url.searchParams.set('format', 'jsonv2');
      url.searchParams.set('lat', lat.toFixed(6));
      url.searchParams.set('lon', lon.toFixed(6));
      url.searchParams.set('addressdetails', '1');
      url.searchParams.set('zoom', '18');

      const upstream = await enqueueNominatimFetch(url.toString());

      if (!upstream.ok) {
        res.status(502).json({
          error: 'Address lookup service is temporarily busy. You can enter your address manually.',
        });
        return;
      }

      const text = (await upstream.text()).trim();
      if (!text.startsWith('{')) {
        res.status(502).json({
          error: 'Address lookup service is temporarily busy. You can enter your address manually.',
        });
        return;
      }
      const data = JSON.parse(text);
      if (reverseGeoCache.size > 300) {
        reverseGeoCache.clear();
      }
      reverseGeoCache.set(cacheKey, {
        expiresAt: Date.now() + 10 * 60 * 1000,
        payload: data,
      });
      res.json(data);
    } catch {
      res.status(502).json({
        error: 'Could not look up address right now. You can enter your address manually.',
      });
    }
  });

  app.get('/api/geocode/search', async (req, res) => {
    try {
      const q = sanitizeSearchQuery(req.query.q);
      if (q.length < 2) {
        res.json([]);
        return;
      }

      const cacheKey = q.toLowerCase();
      const cached = searchGeoCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        res.json(cached.payload);
        return;
      }

      const combined: NominatimSearchItem[] = [];

      // 1. Primary OpenStreetMap Nominatim search (unbounded across India)
      try {
        const primaryResults = await fetchNominatimSearch(q, 8);
        for (const item of primaryResults) {
          combined.push({ ...item, matchType: 'exact' });
        }
      } catch {
        // Continue to variant / Photon OSM fallbacks
      }

      // 2. Indian spelling, compound-word & phonetic transliteration variants
      //    when exact lookup returns nothing or uses "Bazaar" (indexed as "Bazar" in OSM India)
      const shouldTryVariants =
        combined.length === 0 || /\bbazaar\b/i.test(q);
      if (shouldTryVariants) {
        const variants = buildIndianNormalizedVariants(q);
        for (const variant of variants) {
          try {
            const variantResults = await fetchNominatimSearch(variant, 8);
            for (const item of variantResults) {
              combined.push({ ...item, matchType: 'normalized' });
            }
            if (variantResults.length > 0) {
              break;
            }
          } catch {
            // Try next variant or Photon fallback
          }
        }
      }

      // 3. Free OpenStreetMap Photon fuzzy search when Nominatim has few/no matches
      //    (catches Indian locality spellings like "vinobhanagar" -> "Vinobhanagara")
      if (combined.length === 0) {
        try {
          const photonResults = await fetchPhotonOsmSearch(q, 6);
          for (const item of photonResults) {
            combined.push(item);
          }
        } catch {
          // Proceed to broader fallback if needed
        }
      }

      // 4. Broader city/region fallback ONLY if exact + normalized + Photon all returned zero matches
      if (combined.length === 0) {
        const broader = buildBroaderFallbackQuery(q);
        if (broader) {
          try {
            const broaderResults = await fetchNominatimSearch(broader, 5);
            for (const item of broaderResults) {
              combined.push({ ...item, matchType: 'broader_area' });
            }
          } catch {
            // Return empty list cleanly
          }
        }
      }

      const ranked = rankAndDedupeSearchResults(combined, q);

      if (searchGeoCache.size > 300) {
        searchGeoCache.clear();
      }
      searchGeoCache.set(cacheKey, {
        expiresAt: Date.now() + 15 * 60 * 1000,
        payload: ranked,
      });

      res.json(ranked);
    } catch {
      res.status(502).json({
        error:
          'Location search is temporarily busy. Please try again in a moment or move the map pin manually.',
      });
    }
  });

  // ── Free OpenStreetMap Overpass API Nearby Kirana Discovery Proxy (Cached + Rate-Limited) ──
  const overpassCache = new Map<string, CacheEntry>();
  const OVERPASS_ALLOWLISTED_ENDPOINTS = [
    'https://overpass.openstreetmap.fr/api/interpreter',
    'https://overpass-api.de/api/interpreter',
    'https://lz4.overpass-api.de/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
  ] as const;
  const OVERPASS_MIN_INTERVAL_MS = 2000;
  let overpassNextAllowedAt = 0;
  let overpassQueue: Promise<void> = Promise.resolve();

  function enqueueOverpassRequest<T>(fn: () => Promise<T>): Promise<T> {
    const task = overpassQueue.then(async () => {
      const waitMs = overpassNextAllowedAt - Date.now();
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      overpassNextAllowedAt = Date.now() + OVERPASS_MIN_INTERVAL_MS;
      return fn();
    });
    overpassQueue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  // Strictly relevant retail grocery OSM tags only (no general, kiosk, bakery, fishmonger, marketplace, etc.)
  const SERVER_ALLOWED_OSM_SHOPS = new Set([
    'convenience',
    'grocery',
    'supermarket',
  ]);

  function buildSafeOverpassShopQuery(
    lat: number,
    lng: number,
    radiusMeters: number
  ): string {
    const latDelta = radiusMeters / 111320;
    const cosLat = Math.max(0.15, Math.cos((lat * Math.PI) / 180));
    const lngDelta = radiusMeters / (111320 * cosLat);
    const south = Math.max(-90, lat - latDelta).toFixed(5);
    const north = Math.min(90, lat + latDelta).toFixed(5);
    const west = Math.max(-180, lng - lngDelta).toFixed(5);
    const east = Math.min(180, lng + lngDelta).toFixed(5);

    // Exact tag matches only: shop=convenience, shop=grocery (Kirana), and shop=supermarket (separate filter)
    return `[out:json][timeout:12][bbox:${south},${west},${north},${east}];(node["shop"="convenience"];way["shop"="convenience"];node["shop"="grocery"];way["shop"="grocery"];node["shop"="supermarket"];way["shop"="supermarket"];);out center tags;`;
  }

  app.get('/api/osm/nearby-shops', async (req, res) => {
    try {
      const lat = Number(req.query.lat);
      const lng = Number(req.query.lng ?? req.query.lon);
      const rawRadius = Number(req.query.radius ?? 3000);

      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < -90 ||
        lat > 90 ||
        lng < -180 ||
        lng > 180
      ) {
        res.status(400).json({ error: 'Valid latitude and longitude are required.' });
        return;
      }

      const radiusMeters = Number.isFinite(rawRadius)
        ? Math.max(500, Math.min(5000, Math.round(rawRadius)))
        : 3000;

      const radiusBucket = Math.round(radiusMeters / 250) * 250;
      const cacheKey = `v2:${lat.toFixed(3)},${lng.toFixed(3)},${radiusBucket}`;
      const cached = overpassCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        res.json(cached.payload);
        return;
      }

      const ql = buildSafeOverpassShopQuery(lat, lng, radiusMeters);
      const body = `data=${encodeURIComponent(ql)}`;

      const data = await enqueueOverpassRequest(async () => {
        let lastError = 'Overpass API unavailable';
        const deadline = Date.now() + 18000;
        for (const endpoint of OVERPASS_ALLOWLISTED_ENDPOINTS) {
          const remainingMs = deadline - Date.now();
          if (remainingMs < 1500) break;
          try {
            const upstream = await fetch(endpoint, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
                'User-Agent': 'KiranaSetu/1.0',
                Accept: 'application/json',
              },
              body,
              signal: AbortSignal.timeout(Math.min(11500, remainingMs)),
            });
            if (!upstream.ok) {
              lastError = `Overpass HTTP ${upstream.status}`;
              continue;
            }
            const text = await upstream.text();
            if (!text.trim().startsWith('{')) {
              lastError = 'Non-JSON Overpass response';
              continue;
            }
            const parsed = JSON.parse(text) as {
              elements?: Array<{
                type?: string;
                id?: number;
                tags?: Record<string, string | undefined>;
              }>;
            };
            if (Array.isArray(parsed.elements)) {
              const seenIds = new Set<string>();
              const filtered = parsed.elements.filter((el) => {
                const shopTag = (el.tags?.shop ?? '').trim().toLowerCase();
                if (!SERVER_ALLOWED_OSM_SHOPS.has(shopTag)) return false;
                const elKey =
                  typeof el.type === 'string' && typeof el.id === 'number'
                    ? `${el.type}:${el.id}`
                    : '';
                if (elKey && seenIds.has(elKey)) return false;
                if (elKey) seenIds.add(elKey);
                return true;
              });
              return { elements: filtered.slice(0, 120) };
            }
          } catch (err) {
            lastError =
              err instanceof Error ? err.message : 'Overpass request failed';
          }
        }
        throw new Error(lastError);
      });

      if (overpassCache.size > 200) {
        overpassCache.clear();
      }
      overpassCache.set(cacheKey, {
        expiresAt: Date.now() + 15 * 60 * 1000,
        payload: data,
      });

      res.json(data);
    } catch {
      res.status(502).json({
        error:
          'OpenStreetMap nearby shop discovery is temporarily busy. Please try again in a moment.',
      });
    }
  });

  // ── Grocery List Image OCR (Gemini Vision with Retry + Fallback + Weight Extraction) ──

  app.post('/api/ocr-chitha', async (req, res) => {
    try {
      const { imageBase64, mimeType, catalogHints } = req.body ?? {};

      if (typeof imageBase64 !== 'string' || imageBase64.trim().length < 32) {
        res.status(400).json({ error: 'Valid image data is required.' });
        return;
      }

      if (imageBase64.length > MAX_BASE64_LENGTH) {
        res.status(413).json({
          error:
            'Image is too large even after compression. Please try a smaller or closer photo.',
        });
        return;
      }

      const normalizedMime =
        typeof mimeType === 'string' &&
        ALLOWED_MIME_TYPES.has(mimeType.toLowerCase())
          ? mimeType.toLowerCase() === 'image/jpg'
            ? 'image/jpeg'
            : mimeType.toLowerCase()
          : 'image/jpeg';

      const cleanBase64 = imageBase64
        .replace(/^data:[^;]+;base64,/, '')
        .replace(/\s+/g, '')
        .trim();
      if (!/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
        res.status(400).json({ error: 'Malformed base64 image payload.' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error:
            'AI OCR requires GEMINI_API_KEY to be configured on the server (Settings > Secrets).',
        });
        return;
      }

      const safeHints =
        Array.isArray(catalogHints) && catalogHints.length > 0
          ? catalogHints
              .filter((h): h is string => typeof h === 'string')
              .slice(0, 65)
              .join(', ')
          : '';

      const prompt = [
        'You are an expert South Indian Kirana grocery list (Chitha) OCR reader.',
        'Carefully inspect the image — even if rotated, angled, dimly lit, or handwritten — and transcribe EVERY grocery item visible.',
        'The list may be written in English, Kannada (ಕನ್ನಡ), Hindi (हिन्दी), or a mix of these languages.',
        'For each visible line item, extract:',
        '- rawText: exact text as written (e.g. "Toor Dal – 500 g", "ಅಕ್ಕಿ 2 ಕೆಜಿ")',
        '- itemName: clean grocery product name ONLY (strip numbers and units; e.g. "Toor Dal", "Rice", "Sugar", "Mustard Seeds", "Groundnuts")',
        '- quantityValue: numeric quantity (e.g. 2 for "2 kg", 500 for "500 g", 250 for "250 g" or "¼ kg" or "पाव किलो", 500 for "½ kg" or "ಅರ್ಧ ಕೆಜಿ", 1 if no quantity written)',
        '- quantityUnit: normalized unit ("kg", "g", "L", "ml", "pkt", "pcs", or "" if none written)',
        'Do NOT skip any readable item and do NOT invent items that are not written in the image.',
        safeHints
          ? `Reference Kirana catalogue names for spelling disambiguation (only match if genuinely written): ${safeHints}`
          : '',
      ]
        .filter(Boolean)
        .join('\n');

      const response = await runGeminiOcrWithFallback(
        ai,
        normalizedMime,
        cleanBase64,
        prompt
      );

      const rawJson = (response.text ?? '{"items":[]}')
        .trim()
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/```$/i, '')
        .trim();

      let parsed: {
        items?: Array<{
          rawText?: string;
          itemName?: string;
          quantityValue?: number;
          quantityUnit?: string;
          quantity?: number;
        }>;
      };
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        res.status(502).json({
          error:
            'Could not parse the OCR output from this photo. Please retake the photo with clearer lighting.',
        });
        return;
      }

      const items = Array.isArray(parsed.items)
        ? parsed.items
            .map((entry) => {
              const rawVal = Number(entry.quantityValue ?? entry.quantity ?? 1);
              const quantityValue =
                Number.isFinite(rawVal) && rawVal > 0 ? rawVal : 1;
              const quantityUnit = String(entry.quantityUnit ?? '')
                .trim()
                .slice(0, 16);
              return {
                rawText: String(entry.rawText ?? entry.itemName ?? '').trim(),
                itemName: String(entry.itemName ?? entry.rawText ?? '').trim(),
                quantityValue,
                quantityUnit,
              };
            })
            .filter((entry) => entry.itemName.length > 0)
        : [];

      res.json({ items });
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Unexpected OCR processing error.';
      console.error('OCR processing error:', message);
      const status =
        message.includes('API_KEY_INVALID') ||
        message.includes('PERMISSION_DENIED')
          ? 403
          : message.includes('RESOURCE_EXHAUSTED')
            ? 429
            : message.includes('503') || message.includes('UNAVAILABLE')
              ? 503
              : 500;
      res.status(status).json({
        error:
          status === 403
            ? 'Gemini API key is invalid or unauthorized. Please check Settings > Secrets.'
            : status === 429
              ? 'AI OCR rate limit reached. Please wait a moment and try again.'
              : status === 503
                ? 'AI OCR service is temporarily busy. Please tap retry in a few seconds.'
                : 'Could not read this grocery list image. Please ensure the writing is clearly visible and try again.',
      });
    }
  });

  // ── Automated PDF Product Image Extraction, JPG Splitting & Gemini Vision Recognition ──
  app.post('/api/catalog/process-pdf', async (req, res) => {
    const tmpDir = path.join(
      '/tmp',
      `ks_pdf_${crypto.randomUUID().replace(/[^a-zA-Z0-9-]/g, '')}`
    );

    try {
      const requestedShopId =
        req.body?.shopId ?? req.body?.storeId ?? req.query?.shopId;
      const authResult = await authorizeShopOwnerRequest(
        req.headers.authorization,
        requestedShopId,
        { requireRequestedShopId: true }
      );
      if (!authResult.ok) {
        res.status(authResult.status).json({ error: authResult.error });
        return;
      }

      const { pdfBase64, fileName } = req.body ?? {};
      if (typeof pdfBase64 !== 'string' || pdfBase64.trim().length < 64) {
        res.status(400).json({ error: 'Valid PDF file payload is required.' });
        return;
      }

      const cleanBase64 = pdfBase64
        .replace(/^data:application\/pdf;base64,/i, '')
        .replace(/^data:[^;]+;base64,/i, '')
        .replace(/\s+/g, '')
        .trim();

      if (!/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
        res.status(400).json({ error: 'Malformed base64 PDF payload.' });
        return;
      }

      const pdfBuffer = Buffer.from(cleanBase64, 'base64');
      if (pdfBuffer.byteLength < 64 || pdfBuffer.byteLength > MAX_PDF_BINARY_BYTES) {
        res.status(413).json({
          error: 'PDF exceeds the 20 MB upload limit or is empty.',
        });
        return;
      }

      if (pdfBuffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
        res.status(400).json({ error: 'Uploaded file is not a valid PDF document.' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error:
            'AI product identification requires GEMINI_API_KEY to be configured on the server (Settings > Secrets).',
        });
        return;
      }

      const pdfHash = crypto.createHash('sha256').update(pdfBuffer).digest('hex');
      const pdfHash10 = pdfHash.slice(0, 10);

      await fs.promises.mkdir(tmpDir, { recursive: true });
      const inputPdfPath = path.join(tmpDir, 'input.pdf');
      await fs.promises.writeFile(inputPdfPath, pdfBuffer);

      // Render PDF pages to high-quality JPG images (up to 40 pages per upload)
      const outputPattern = path.join(tmpDir, 'page_%03d.jpg');
      await execFileAsync(
        '/usr/bin/gs',
        [
          '-dNOSAFER',
          '-dBATCH',
          '-dNOPAUSE',
          '-sDEVICE=jpeg',
          '-r150',
          '-dJPEGQ=90',
          '-dFirstPage=1',
          '-dLastPage=40',
          `-sOutputFile=${outputPattern}`,
          inputPdfPath,
        ],
        { timeout: 90000 }
      );

      const dirFiles = await fs.promises.readdir(tmpDir);
      const pageFiles = dirFiles
        .filter((f) => /^page_\d+\.jpg$/i.test(f))
        .sort();

      if (pageFiles.length === 0) {
        res.status(400).json({
          error: 'Could not extract any renderable pages from the uploaded PDF.',
        });
        return;
      }

      const productsOutDir = await ensureWritableAssetSubdir('products');

      interface ExtractedCatalogProduct {
        id: string;
        productName: string;
        brandName: string;
        productType: string;
        category: string;
        subcategory: string;
        packageSize: string;
        price: number | null;
        priceUnavailable: boolean;
        confidence: number;
        needsReview: boolean;
        notes?: string;
        image: string;
        imageFormat: 'jpg';
        sourcePdfHash: string;
        pageNumber: number;
      }

      const extractedProducts: ExtractedCatalogProduct[] = [];

      const processSinglePage = async (pIdx: number): Promise<ExtractedCatalogProduct[]> => {
        const pageNumber = pIdx + 1;
        const pagePath = path.join(tmpDir, pageFiles[pIdx]);

        const { stdout: dimStdout } = await execFileAsync(
          '/usr/bin/identify',
          ['-format', '%w %h', pagePath],
          { timeout: 10000 }
        );
        const [wRaw, hRaw] = dimStdout.trim().split(/\s+/);
        const pageW = Math.max(100, parseInt(wRaw ?? '1000', 10) || 1000);
        const pageH = Math.max(100, parseInt(hRaw ?? '1000', 10) || 1000);

        const pageBuf = await fs.promises.readFile(pagePath);
        const pageBase64 = pageBuf.toString('base64');

        let detections: GeminiPdfProductDetection[] = [];
        try {
          detections = await runGeminiPdfPageRecognition(
            ai,
            pageBase64,
            pageNumber
          );
        } catch (pageErr) {
          console.warn(`PDF page ${pageNumber} Gemini fallback triggered:`, pageErr instanceof Error ? pageErr.message : pageErr);
          detections = [];
        }

        // Fallback entry if page could not be segmented individually
        if (detections.length === 0) {
          detections = [
            {
              box_2d: [40, 40, 960, 960],
              productName: `Catalog Item (Page ${pageNumber})`,
              brandName: '',
              productType: 'Grocery Product',
              category: 'Needs Review',
              subcategory: '',
              packageSize: '',
              price: null,
              confidence: 0.3,
              needsReview: true,
              notes: 'Automatic segmentation fallback; verify product details.',
            },
          ];
        }

        const pageItems: ExtractedCatalogProduct[] = [];
        for (let iIdx = 0; iIdx < detections.length; iIdx++) {
          const det = detections[iIdx];
          const rawName = String(det.productName ?? '').trim();
          if (!rawName) continue;

          const confidence =
            typeof det.confidence === 'number' && Number.isFinite(det.confidence)
              ? Math.max(0, Math.min(1, det.confidence))
              : 0.7;
          const brandName = String(det.brandName ?? '').trim().slice(0, 100);
          const productType = String(det.productType ?? '').trim().slice(0, 80);
          const subcategory = String(det.subcategory ?? '').trim().slice(0, 80);
          const packageSize = String(det.packageSize ?? '').trim().slice(0, 40);
          const category = normalizeGroceryCategory(det.category, confidence);
          const parsedPrice =
            typeof det.price === 'number' &&
            Number.isFinite(det.price) &&
            det.price > 0 &&
            det.price <= 100000
              ? Math.round(det.price * 100) / 100
              : null;
          const needsReview =
            Boolean(det.needsReview) ||
            confidence < 0.55 ||
            category === 'Needs Review';

          // Convert normalized [ymin, xmin, ymax, xmax] -> pixel crop with clean padding
          const box = Array.isArray(det.box_2d) && det.box_2d.length === 4 ? det.box_2d : null;
          let ymin = box ? Number(box[0]) : 40;
          let xmin = box ? Number(box[1]) : 40;
          let ymax = box ? Number(box[2]) : 960;
          let xmax = box ? Number(box[3]) : 960;

          if (
            !Number.isFinite(ymin) ||
            !Number.isFinite(xmin) ||
            !Number.isFinite(ymax) ||
            !Number.isFinite(xmax) ||
            xmax <= xmin + 25 ||
            ymax <= ymin + 25
          ) {
            ymin = 40;
            xmin = 40;
            ymax = 960;
            xmax = 960;
          }

          ymin = Math.max(0, Math.min(970, ymin - 12));
          xmin = Math.max(0, Math.min(970, xmin - 12));
          ymax = Math.max(ymin + 30, Math.min(1000, ymax + 12));
          xmax = Math.max(xmin + 30, Math.min(1000, xmax + 12));

          const cropX = Math.max(0, Math.round((xmin / 1000) * pageW));
          const cropY = Math.max(0, Math.round((ymin / 1000) * pageH));
          const cropW = Math.max(40, Math.min(pageW - cropX, Math.round(((xmax - xmin) / 1000) * pageW)));
          const cropH = Math.max(40, Math.min(pageH - cropY, Math.round(((ymax - ymin) / 1000) * pageH)));

          const slug = sanitizeFilenameSlug(`${brandName}_${rawName}`);
          const fileSlug = `pdf_${pdfHash10}_p${String(pageNumber).padStart(2, '0')}_i${String(iIdx + 1).padStart(2, '0')}_${slug}.jpg`;
          const destPath = path.join(productsOutDir, fileSlug);

          await execFileAsync(
            '/usr/bin/convert',
            [
              pagePath,
              '-crop',
              `${cropW}x${cropH}+${cropX}+${cropY}`,
              '+repage',
              '-resize',
              '440x320>',
              '-background',
              '#FAF7F0',
              '-gravity',
              'center',
              '-extent',
              '480x360',
              '-strip',
              '-quality',
              '90',
              destPath,
            ],
            { timeout: 15000 }
          );

          const cleanSlugId = sanitizeFilenameSlug(rawName)
            .slice(0, 20)
            .replace(/_/g, '-')
            .replace(/^-+|-+$/g, '');
          const productId = `pdf-${pdfHash10}-p${pageNumber}-i${iIdx + 1}${cleanSlugId ? `-${cleanSlugId}` : ''}`
            .slice(0, 78)
            .replace(/-+$/g, '');

          pageItems.push({
            id: productId,
            productName: rawName.slice(0, 120),
            brandName,
            productType,
            category,
            subcategory,
            packageSize,
            price: parsedPrice,
            priceUnavailable: parsedPrice === null,
            confidence,
            needsReview,
            notes: typeof det.notes === 'string' ? det.notes.slice(0, 200) : undefined,
            image: `/assets/products/${fileSlug}`,
            imageFormat: 'jpg',
            sourcePdfHash: pdfHash,
            pageNumber,
          });
        }
        return pageItems;
      };

      const CONCURRENCY = 3;
      for (let start = 0; start < pageFiles.length; start += CONCURRENCY) {
        const batchIndices = Array.from(
          { length: Math.min(CONCURRENCY, pageFiles.length - start) },
          (_, k) => start + k
        );
        const batchResults = await Promise.all(batchIndices.map((idx) => processSinglePage(idx)));
        for (const items of batchResults) {
          extractedProducts.push(...items);
        }
      }

      res.json({
        pdfHash,
        sourceFileName: typeof fileName === 'string' ? fileName.slice(0, 120) : 'catalog.pdf',
        totalPages: pageFiles.length,
        totalExtracted: extractedProducts.length,
        items: extractedProducts,
      });
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'PDF catalog extraction failed.';
      console.error('PDF catalog processing error:', message);
      const status =
        message.includes('API_KEY_INVALID') ||
        message.includes('PERMISSION_DENIED')
          ? 403
          : message.includes('RESOURCE_EXHAUSTED')
            ? 429
            : message.includes('503') || message.includes('UNAVAILABLE')
              ? 503
              : 500;
      res.status(status).json({
        error:
          status === 403
            ? 'Gemini API key is invalid or unauthorized. Please check Settings > Secrets.'
            : status === 429
              ? 'AI rate limit reached while scanning the PDF. Please wait a moment and try again.'
              : status === 503
                ? 'AI vision service is temporarily busy. Please try again in a few seconds.'
                : 'Failed to process PDF product images. Please ensure the file is a valid PDF.',
      });
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  // Ensure unmatched /api/* requests always return JSON 404 instead of SPA index.html
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  const distDir = path.resolve(__dirname, 'dist');
  const distIndexPath = path.join(distDir, 'index.html');
  const hasDistBuild = fs.existsSync(distIndexPath);
  const isProd =
    process.env.NODE_ENV === 'production' ||
    (process.env.NODE_ENV !== 'development' && hasDistBuild);

  const isCloudPreview = Boolean(
    process.env.K_SERVICE || process.env.APPLET_ID || process.env.NGINX_PORT
  );
  const disableHmr =
    process.env.DISABLE_HMR === 'true' ||
    (process.env.DISABLE_HMR !== 'false' && isCloudPreview);

  let viteServerRef: { close: () => Promise<void> } | null = null;

  if (!isProd) {
    const vitePromise = (async () => {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: {
          middlewareMode: true,
          hmr: disableHmr ? false : undefined,
          ws: disableHmr ? false : undefined,
          watch: disableHmr ? null : undefined,
        },
        appType: 'spa',
      });
      viteServerRef = vite;
      return vite;
    })();

    vitePromise.catch((err) => {
      console.error('[KiranaSetu] Failed to initialize Vite middleware:', err);
    });

    app.use((req, res, next) => {
      vitePromise
        .then((vite) => vite.middlewares(req, res, next))
        .catch(next);
    });
  } else {
    app.use(express.static(distDir));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/assets/')) {
        res.status(404).end();
        return;
      }
      if (!fs.existsSync(distIndexPath)) {
        res.status(503).send('Application build is not ready yet. Please try again.');
        return;
      }
      res.sendFile(distIndexPath);
    });
  }

  // Express error boundary: ensure malformed requests or middleware errors never drop connections
  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      console.error(`[KiranaSetu] Express error on ${req.method} ${req.originalUrl}:`, err);
      if (res.headersSent) {
        return;
      }
      const status =
        typeof err === 'object' &&
        err !== null &&
        'status' in err &&
        typeof (err as { status?: unknown }).status === 'number'
          ? (err as { status: number }).status
          : 500;
      if (req.path.startsWith('/api')) {
        res.status(status).json({
          error: status === 413 ? 'Request payload too large.' : 'Internal server error.',
        });
      } else {
        res.status(status).send('Temporary server error. Please reload.');
      }
    }
  );

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`KiranaSetu server running on http://localhost:${PORT}`);
  });

  // Prevent Node's default 5s keepAliveTimeout from racing Nginx/Cloud Run proxy connection reuse
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 300_000;

  const gracefulShutdown = (signal: string) => {
    console.log(`[KiranaSetu] Received ${signal}, shutting down cleanly...`);
    for (const client of Array.from(liveShopStatusClients)) {
      try {
        client.end();
      } catch {
        // Ignore already-closed client
      }
    }
    liveShopStatusClients.clear();
    server.close(() => {
      void viteServerRef?.close().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 4000).unref();
  };

  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('[KiranaSetu] Fatal server startup error:', err);
  process.exit(1);
});
