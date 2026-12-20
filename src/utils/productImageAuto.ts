import { CATEGORIES, CategoryMeta, ProductCategory, PRODUCTS } from '../data/products';
import { Language } from '../types';
import { resolveStrictSameProducts } from './productSearch';

/**
 * Checks the bundled KiranaSetu catalogue for an exact or other-name match
 * to reuse its real studio product photo. Returns null if no strict match exists.
 */
export function findMatchingLibraryImage(nameOrQuery: string): string | null {
  const clean = nameOrQuery.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length < 3) return null;
  const matches = resolveStrictSameProducts(PRODUCTS, clean);
  const withImage = matches.find(
    (p) => typeof p.image === 'string' && p.image.startsWith('/assets/products/')
  );
  return withImage?.image ?? null;
}

export function slugifyCategoryName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/&/g, ' and ')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'custom-category'
  );
}

/**
 * Returns the real photographic category image path (never a plain text card)
 * to use as a fallback when no exact product packshot is found locally or online.
 */
export function findCategoryPhotoFallback(
  category: ProductCategory,
  customCategories?: Array<{ nameEn: string; image: string }>
): string {
  const meta = CATEGORIES.find(
    (c) => c.id === category || c.id.toLowerCase() === String(category).toLowerCase()
  );
  if (meta?.image) return meta.image;
  const custom = customCategories?.find(
    (c) => c.nameEn.toLowerCase() === String(category).toLowerCase() && c.image
  );
  if (custom?.image) return custom.image;
  return '/assets/categories/cat_12_pulses_grains.jpg';
}

const CATEGORY_HINDI_LABELS: Record<string, string> = {
  All: 'सभी',
  'Rice & Grains': 'चावल और अनाज',
  'Atta & Flour': 'आटा और बेसन',
  'Pulses & Dals': 'दालें',
  'Edible Oils & Ghee': 'तेल और घी',
  'Spices & Masalas': 'मसाले',
  'Biscuits & Bakery': 'बिस्कुट और बेकरी',
  'Snacks & Namkeen': 'स्नैक्स और नमकीन',
  Chocolates: 'चॉकलेट',
  'Tea, Coffee & Milk Powder': 'चाय, कॉफी और दूध पाउडर',
  'Sauces & Spreads': 'सॉस और स्प्रेड',
  'Breakfast & Cereals': 'नाश्ता और अनाज',
  'Dry Fruits & Nuts': 'सूखे मेवे',
  'Personal Care': 'पर्सनल केयर',
  'Household & Cleaning': 'घर और सफाई',
  'Pooja & Staples': 'पूजा सामग्री',
  'Baby Care': 'बेबी केयर',
  'Bathroom Essentials': 'बाथरूम सामग्री',
  'Cold Drinks & Juices': 'कोल्ड ड्रिंक और जूस',
  'Fresh Fruits': 'ताजे फल',
  'Fresh Vegetables': 'ताजी सब्जियां',
  'Dairy & Eggs': 'डेयरी और अंडे',
  'Frozen & Ice Cream': 'फ्रोजन और आइसक्रीम',
  'Meat & Seafood': 'मीट और सीफूड',
  Stationery: 'स्टेशनरी',
  'Needs Classification': 'वर्गीकरण बाकी',
  'Needs Review': 'समीक्षा आवश्यक',
};

export function getCategoryLabelForLang(meta: CategoryMeta, lang: Language | 'hi'): string {
  if (lang === 'kn') return meta.labelKn || meta.labelEn;
  if (lang === 'hi') return CATEGORY_HINDI_LABELS[String(meta.id)] || meta.labelEn;
  return meta.labelEn;
}

export function getProductDisplayName(
  product: { nameEn: string; nameKn?: string; nameHi?: string },
  lang: Language | 'hi'
): string {
  if (lang === 'kn') return product.nameKn?.trim() || product.nameEn;
  if (lang === 'hi') return product.nameHi?.trim() || product.nameEn;
  return product.nameEn;
}

export function getLanguageDisplayMeta(lang: Language | 'hi'): {
  label: string;
  nativeLabel: string;
  placeholder: string;
} {
  if (lang === 'kn') {
    return {
      label: 'Kannada',
      nativeLabel: 'ಕನ್ನಡ',
      placeholder: 'ಉದಾ: ಅಮುಲ್ ಬಟರ್, ತೊಗರಿ ಬೇಳೆ, ಮ್ಯಾಗಿ ನೂಡಲ್ಸ್',
    };
  }
  if (lang === 'hi') {
    return {
      label: 'Hindi',
      nativeLabel: 'हिन्दी',
      placeholder: 'उदा: अमूल बटर, अरहर दाल, मैगी नूडल्स',
    };
  }
  return {
    label: 'English',
    nativeLabel: 'English',
    placeholder: 'e.g. Amul Butter, Toor Dal, Maggi Noodles',
  };
}

/**
 * Fits an uploaded clean product image into a pure-white 640x640 studio card:
 * - Trims excessive uniform near-white outer margins (without ever cropping the item).
 * - Centers the product with balanced padding so it fills the card neatly.
 */
export async function fitProductImageToSquareCard(file: File): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read selected image file.'));
    reader.readAsDataURL(file);
  });

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return dataUrl;
  }

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode selected image.'));
      el.src = dataUrl;
    });

    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) return dataUrl;

    // Sample pixels on a downscaled offscreen canvas to detect uniform near-white borders
    const maxSample = 320;
    const sampleScale = Math.min(1, maxSample / Math.max(srcW, srcH));
    const sw = Math.max(1, Math.round(srcW * sampleScale));
    const sh = Math.max(1, Math.round(srcH * sampleScale));

    const sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = sw;
    sampleCanvas.height = sh;
    const sCtx = sampleCanvas.getContext('2d');
    if (!sCtx) return dataUrl;

    sCtx.fillStyle = '#FFFFFF';
    sCtx.fillRect(0, 0, sw, sh);
    sCtx.drawImage(img, 0, 0, sw, sh);

    const { data } = sCtx.getImageData(0, 0, sw, sh);
    let minX = sw;
    let minY = sh;
    let maxX = -1;
    let maxY = -1;

    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        const i = (y * sw + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const a = data[i + 3];
        const isLightBg = a < 20 || (r >= 242 && g >= 242 && b >= 242);
        if (!isLightBg) {
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }

    let cropX = 0;
    let cropY = 0;
    let cropW = srcW;
    let cropH = srcH;

    if (maxX > minX && maxY > minY) {
      const boxW = (maxX - minX + 1) / sw;
      const boxH = (maxY - minY + 1) / sh;
      // Only trim outer whitespace if a real object fills at least 25% of a dimension
      if (boxW >= 0.25 && boxH >= 0.25 && (boxW < 0.96 || boxH < 0.96)) {
        cropX = Math.max(0, Math.floor((minX / sw) * srcW));
        cropY = Math.max(0, Math.floor((minY / sh) * srcH));
        cropW = Math.min(srcW - cropX, Math.ceil(((maxX - minX + 1) / sw) * srcW));
        cropH = Math.min(srcH - cropY, Math.ceil(((maxY - minY + 1) / sh) * srcH));
      }
    }

    // Only center into square pure-white card if source is non-white-trimmed or extreme aspect ratio
    const size = 640;
    const outCanvas = document.createElement('canvas');
    outCanvas.width = size;
    outCanvas.height = size;
    const oCtx = outCanvas.getContext('2d');
    if (!oCtx) return dataUrl;

    oCtx.fillStyle = '#FFFFFF';
    oCtx.fillRect(0, 0, size, size);

    const padding = Math.round(size * 0.06);
    const avail = size - padding * 2;
    const scale = Math.min(avail / cropW, avail / cropH);
    const drawW = Math.round(cropW * scale);
    const drawH = Math.round(cropH * scale);
    const drawX = Math.round((size - drawW) / 2);
    const drawY = Math.round((size - drawH) / 2);

    oCtx.imageSmoothingEnabled = true;
    oCtx.imageSmoothingQuality = 'high';
    oCtx.drawImage(img, cropX, cropY, cropW, cropH, drawX, drawY, drawW, drawH);

    const outMime = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
    return outCanvas.toDataURL(outMime, outMime === 'image/jpeg' ? 0.92 : undefined);
  } catch {
    return dataUrl;
  }
}
