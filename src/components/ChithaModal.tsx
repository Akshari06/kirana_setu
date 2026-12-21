import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  apiUrl,
  isStaticApiResponseUnavailable,
  markServerApiUnavailable,
  shouldSkipServerApi,
} from '../utils/assetUrl';
import {
  AlertCircle,
  Camera,
  CheckCircle2,
  FileText,
  Loader2,
  Mic,
  MicOff,
  Minus,
  Plus,
  RefreshCw,
  Sparkles,
  Store,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { Product, StockMatrix } from '../data/products';
import { ProductImage } from './ProductImage';
import { STORES, StoreId, StoreInfo } from '../data/stores';
import {
  buildReviewedItemsFromLines,
  ChithaInputEntry,
  evaluateReviewedItems,
  findSameProductVariants,
  findShopsWithAskedProduct,
  matchSingleQueryToProduct,
  parseLineQuantity,
  ReviewedListItem,
  SAMPLE_CHITHAS,
  splitSpokenOrTypedList,
  StockQtyResolver,
  UnitConfigResolver,
} from '../utils/chithaMatcher';
import { preprocessImageForOcr } from '../utils/imagePreprocess';
import {
  computeLinePrice,
  formatBaseQty,
  formatPricePerUnit,
  parseRequestedQuantityToBaseQty,
} from '../utils/unitMath';
import { useVoiceRecognition } from '../hooks/useVoiceRecognition';
import { runClientChithaOcr } from '../utils/clientChithaOcr';
import {
  Language,
  ShopInventoryRecord,
  ShopOwnershipDoc,
  SpeechLang,
} from '../types';
import { evaluateLiveShopStatus } from '../utils/shopHours';

interface ChithaModalProps {
  isOpen: boolean;
  onClose: () => void;
  lang: Language;
  activeStore: StoreInfo;
  catalog: Product[];
  stockMatrix: StockMatrix;
  getStockQty: StockQtyResolver;
  getUnitConfig: UnitConfigResolver;
  storeDistances: Record<StoreId, number>;
  initialTranscript?: string;
  onClearInitialTranscript?: () => void;
  onAddItemsToStore: (
    storeId: StoreId,
    items: { productId: string; quantity: number }[],
    switchStoreAndReplace?: boolean,
    options?: { navigateToCatalogue?: boolean; silent?: boolean }
  ) => void;
  isShopClosed?: boolean;
  stores?: StoreInfo[];
  shopOwnerships?: Partial<Record<StoreId, ShopOwnershipDoc>>;
  allShopsInventory?: Record<StoreId, Record<string, ShopInventoryRecord>>;
}

const SPEECH_LANGS: { code: SpeechLang; label: string }[] = [
  { code: 'en-IN', label: 'EN' },
  { code: 'kn-IN', label: 'ಕನ್ನಡ' },
  { code: 'hi-IN', label: 'हिन्दी' },
];

export const ChithaModal: React.FC<ChithaModalProps> = ({
  isOpen,
  onClose,
  lang,
  activeStore,
  catalog,
  stockMatrix,
  getStockQty,
  getUnitConfig,
  storeDistances,
  initialTranscript,
  onClearInitialTranscript,
  onAddItemsToStore,
  isShopClosed = false,
  stores = STORES,
  shopOwnerships,
  allShopsInventory,
}) => {
  const [chithaText, setChithaText] = useState<string>('');
  const [reviewedItems, setReviewedItems] = useState<ReviewedListItem[]>([]);
  const [speechLang, setSpeechLang] = useState<SpeechLang>(
    lang === 'kn' ? 'kn-IN' : 'en-IN'
  );

  // Image upload & camera capture state
  const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);
  const [imageMimeType, setImageMimeType] = useState<string>('image/jpeg');
  const [imageLabel, setImageLabel] = useState<string | null>(null);
  const [isScanningImage, setIsScanningImage] = useState(false);
  const [ocrProgress, setOcrProgress] = useState<{
    percent: number;
    stage: string;
  } | null>(null);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [autoAddedProductIds, setAutoAddedProductIds] = useState<string[]>([]);
  const reviewedItemsRef = useRef<ReviewedListItem[]>(reviewedItems);
  reviewedItemsRef.current = reviewedItems;
  const [autoAddSummary, setAutoAddSummary] = useState<{
    addedCount: number;
    unavailableCount: number;
    unmatchedCount: number;
    shopName: string;
  } | null>(null);

  const [isCameraOpen, setIsCameraOpen] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  // Sync default speech lang when UI language toggles
  useEffect(() => {
    setSpeechLang((prev) =>
      prev === 'hi-IN' ? 'hi-IN' : lang === 'kn' ? 'kn-IN' : 'en-IN'
    );
  }, [lang]);

  // Helper to merge parsed lines into reviewed items (canonical base units)
  const appendLinesToReview = (entries: ChithaInputEntry[]) => {
    if (entries.length === 0) return;
    const newlyParsed = buildReviewedItemsFromLines(entries, catalog, getUnitConfig);
    setReviewedItems((prev) => {
      const next = [...prev];
      for (const item of newlyParsed) {
        if (item.product) {
          const existingIdx = next.findIndex(
            (x) => x.product?.id === item.product?.id
          );
          if (existingIdx >= 0) {
            next[existingIdx] = {
              ...next[existingIdx],
              quantity: next[existingIdx].quantity + item.quantity,
            };
            continue;
          }
        }
        next.push(item);
      }
      return next;
    });
  };

  // Load spoken transcript if opened via navbar mic
  useEffect(() => {
    if (isOpen && initialTranscript && initialTranscript.trim()) {
      const lines = splitSpokenOrTypedList(initialTranscript);
      setChithaText((prev) =>
        prev ? `${prev}\n${lines.join('\n')}` : lines.join('\n')
      );
      appendLinesToReview(lines.map((rawLine) => ({ rawLine })));
      onClearInitialTranscript?.();
    }
  }, [isOpen, initialTranscript, onClearInitialTranscript]);

  // Voice recognition hook (requests mic permission ONLY when clicked)
  const voice = useVoiceRecognition({
    speechLang,
    onFinalTranscript: (transcript) => {
      const lines = splitSpokenOrTypedList(transcript);
      if (lines.length === 0) return;
      setChithaText((prev) =>
        prev.trim() ? `${prev.trim()}\n${lines.join('\n')}` : lines.join('\n')
      );
      appendLinesToReview(lines.map((rawLine) => ({ rawLine })));
    },
  });

  // Clean up camera stream whenever modal closes or camera stops
  const stopCameraStream = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setIsCameraOpen(false);
  };

  useEffect(() => {
    if (!isOpen) {
      stopCameraStream();
      voice.stopListening();
      setAutoAddSummary(null);
      setAutoAddedProductIds([]);
    }
    return () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, [isOpen]);

  // Reset auto-add tracking if active shop changes
  useEffect(() => {
    setAutoAddSummary(null);
    setAutoAddedProductIds([]);
  }, [activeStore.id]);

  // Attach MediaStream to <video> element once camera view opens
  useEffect(() => {
    if (isCameraOpen && videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current;
      videoRef.current.play().catch(() => {});
    }
  }, [isCameraOpen]);

  const analysis = useMemo(
    () =>
      evaluateReviewedItems(
        reviewedItems,
        activeStore.id,
        stockMatrix,
        storeDistances,
        getStockQty,
        stores
      ),
    [reviewedItems, activeStore.id, stockMatrix, storeDistances, getStockQty, stores]
  );

  const autoAddedSet = useMemo(
    () => new Set(autoAddedProductIds),
    [autoAddedProductIds]
  );

  const excludeAlternativeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of analysis.matched) {
      if (item.product) ids.add(item.product.id);
    }
    return ids;
  }, [analysis.matched]);

  if (!isOpen) return null;

  type ExtractedOcrItem = {
    rawText: string;
    itemName: string;
    quantityValue?: number;
    quantityUnit?: string;
    quantity?: number;
  };

  const applyExtractedOcrItems = (extracted: ExtractedOcrItem[]) => {
    if (extracted.length === 0) {
      setOcrError(
        lang === 'kn'
          ? 'ಚಿತ್ರದಲ್ಲಿ ಯಾವುದೇ ದಿನಸಿ ಪಟ್ಟಿ ಕಂಡುಬಂದಿಲ್ಲ. ದಯವಿಟ್ಟು ಸ್ಪಷ್ಟವಾದ ಫೋಟೋ ತೆಗೆಯಿರಿ ಅಥವಾ ಧ್ವನಿ/ಟೈಪಿಂಗ್ ಬಳಸಿ.'
          : 'No readable grocery items were found in this image. Please try a clearer, cropped photo, Voice Typing, or type the items below.'
      );
      return;
    }

    const textLines = extracted.map((i) => {
      const val = i.quantityValue ?? i.quantity ?? 1;
      const unit = (i.quantityUnit || '').trim();
      if (unit) return `${i.itemName} – ${val} ${unit}`;
      return val > 1 ? `${i.itemName} – ${val}` : i.itemName;
    });
    setChithaText((prev) =>
      prev.trim()
        ? `${prev.trim()}\n${textLines.join('\n')}`
        : textLines.join('\n')
    );
    const entries: ChithaInputEntry[] = extracted.map((i) => ({
      rawLine: i.itemName || i.rawText,
      quantityValue: i.quantityValue ?? i.quantity ?? 1,
      quantityUnit: i.quantityUnit ?? '',
    }));

    const newlyParsed = buildReviewedItemsFromLines(
      entries,
      catalog,
      getUnitConfig
    );
    const currentSnapshot = reviewedItemsRef.current;

    setReviewedItems((prev) => {
      const mergedNext = [...prev];
      for (const item of newlyParsed) {
        if (item.product) {
          const existingIdx = mergedNext.findIndex(
            (x) => x.product?.id === item.product?.id
          );
          if (existingIdx >= 0) {
            mergedNext[existingIdx] = {
              ...mergedNext[existingIdx],
              quantity: mergedNext[existingIdx].quantity + item.quantity,
            };
            continue;
          }
        }
        mergedNext.push(item);
      }
      return mergedNext;
    });

    // Step 1: Automatically add all available, priced items directly to the cart
    const readyToAutoAdd = newlyParsed.filter((item) => {
      if (!item.product) return false;
      if (item.product.priceUnavailable || item.product.price <= 0) return false;
      if (!stockMatrix[item.product.id]?.[activeStore.id]) return false;
      return getStockQty(item.product.id, activeStore.id) >= item.quantity;
    });
    const unavailableNow = newlyParsed.filter((item) => {
      if (!item.product) return false;
      if (item.product.priceUnavailable || item.product.price <= 0) return true;
      if (!stockMatrix[item.product.id]?.[activeStore.id]) return true;
      return getStockQty(item.product.id, activeStore.id) < item.quantity;
    });
    const unmatchedNow = newlyParsed.filter((item) => !item.product);

    const hasExistingUnresolved = currentSnapshot.some((item) => {
      if (!item.product) return true;
      if (item.product.priceUnavailable || item.product.price <= 0) return true;
      if (!stockMatrix[item.product.id]?.[activeStore.id]) return true;
      return getStockQty(item.product.id, activeStore.id) < item.quantity;
    });

    const allItemsResolved =
      unavailableNow.length === 0 &&
      unmatchedNow.length === 0 &&
      !hasExistingUnresolved;

    if (!isShopClosed && readyToAutoAdd.length > 0) {
      const autoAddPayload = readyToAutoAdd.map((item) => ({
        productId: item.product!.id,
        quantity: item.quantity,
      }));
      onAddItemsToStore(activeStore.id, autoAddPayload, false, {
        navigateToCatalogue: allItemsResolved,
      });
      setAutoAddedProductIds((prev) =>
        Array.from(new Set([...prev, ...autoAddPayload.map((a) => a.productId)]))
      );
      if (allItemsResolved) {
        onClose();
        return;
      }
    }

    setAutoAddSummary({
      addedCount: isShopClosed ? 0 : readyToAutoAdd.length,
      unavailableCount: unavailableNow.length,
      unmatchedCount: unmatchedNow.length,
      shopName: lang === 'kn' ? activeStore.nameKn : activeStore.nameEn,
    });
  };

  // Run OCR via /api/ocr-chitha when a backend is available (e.g. AI Studio preview),
  // and automatically use in-browser Tesseract.js OCR on GitHub Pages / static hosts.
  const runImageOcr = async (
    dataUrl: string,
    mimeType: string,
    label: string
  ) => {
    setImagePreviewUrl(dataUrl);
    setImageMimeType(mimeType);
    setImageLabel(label);
    setOcrError(null);
    setOcrProgress(null);
    setIsScanningImage(true);

    const runBrowserOcrFallback = async () => {
      const result = await runClientChithaOcr({
        dataUrl,
        speechLang,
        catalog,
        onProgress: (percent, stage) => setOcrProgress({ percent, stage }),
      });
      if (result.unreadableHandwriting && result.items.length === 0) {
        setOcrError(
          lang === 'kn'
            ? 'ಈ ಕೈಬರಹದ ಫೋಟೋವನ್ನು ಸಾಧನದಲ್ಲಿ ಸ್ಪಷ್ಟವಾಗಿ ಓದಲಾಗಲಿಲ್ಲ. ಬೆಳಕಿನಲ್ಲಿ ಹತ್ತಿರದ ಫೋಟೋ ತೆಗೆಯಿರಿ, ಧ್ವನಿ ಟೈಪಿಂಗ್ ಬಳಸಿ, ಅಥವಾ ಕೆಳಗೆ ಟೈಪ್ ಮಾಡಿ.'
            : 'Could not read this handwritten photo accurately on your device (in-browser reading works best on clear printed lists). Try a closer photo in bright light, Voice Typing, or type the items below.'
        );
        return;
      }
      applyExtractedOcrItems(result.items);
    };

    try {
      if (shouldSkipServerApi()) {
        await runBrowserOcrFallback();
        return;
      }

      let useClientFallback = false;
      try {
        const catalogHints = catalog.map((p) => `${p.nameEn} (${p.nameKn})`);
        const res = await fetch(apiUrl('/api/ocr-chitha'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            imageBase64: dataUrl,
            mimeType,
            catalogHints,
          }),
        });

        if (isStaticApiResponseUnavailable(res)) {
          markServerApiUnavailable();
          useClientFallback = true;
        } else {
          const rawText = (await res.text()).trim();
          let payload: {
            items?: ExtractedOcrItem[];
            error?: string;
          } | null = null;

          if (rawText.startsWith('{')) {
            try {
              payload = JSON.parse(rawText);
            } catch {
              payload = null;
            }
          }

          if (!res.ok || !payload) {
            setOcrError(
              payload?.error ||
                'Could not read grocery list image right now. Please try again.'
            );
            return;
          }

          applyExtractedOcrItems(payload.items ?? []);
          return;
        }
      } catch {
        useClientFallback = true;
      }

      if (useClientFallback) {
        await runBrowserOcrFallback();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      setOcrError(
        msg ||
          (lang === 'kn'
            ? 'ಚಿತ್ರವನ್ನು ಓದಲು ಸಾಧ್ಯವಾಗಲಿಲ್ಲ. ದಯವಿಟ್ಟು ಸ್ಪಷ್ಟವಾದ ಫೋಟೋ ಬಳಸಿ ಅಥವಾ ಧ್ವನಿ/ಟೈಪಿಂಗ್ ಪ್ರಯತ್ನಿಸಿ.'
            : 'Could not read the image in your browser. Please try a clearer photo, Voice Typing, or type the list below.')
      );
    } finally {
      setIsScanningImage(false);
      setOcrProgress(null);
    }
  };

  const handleImageFileUpload = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    if (!file.type.startsWith('image/') && !/\.(heic|heif|jpg|jpeg|png|webp)$/i.test(file.name)) {
      setOcrError('Please select a valid image file (JPG, PNG, WebP, or HEIC).');
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      setOcrError('Image file is too large (max 20 MB).');
      return;
    }

    setOcrError(null);
    setIsScanningImage(true);
    try {
      const processed = await preprocessImageForOcr(file);
      await runImageOcr(processed.dataUrl, processed.mimeType, file.name);
    } catch (err) {
      setIsScanningImage(false);
      setOcrError(
        err instanceof Error
          ? err.message
          : 'Could not prepare image for reading. Please try another photo.'
      );
    }
  };

  const handleOpenCamera = async () => {
    setCameraError(null);
    setOcrError(null);

    const isMobileOrTouch =
      typeof window !== 'undefined' &&
      (window.matchMedia?.('(pointer: coarse)').matches ||
        /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || ''));

    // On mobile browsers (or when embedded), native capture opens the phone camera
    // directly with autofocus and without web getUserMedia permission denials.
    if (isMobileOrTouch && cameraInputRef.current) {
      cameraInputRef.current.click();
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      if (cameraInputRef.current) {
        cameraInputRef.current.click();
        return;
      }
      setCameraError(
        'Camera capture is not supported in this browser. Please use Upload Image instead.'
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      streamRef.current = stream;
      setIsCameraOpen(true);
    } catch {
      // Automatically fall back to native device camera/photo picker instead of dead-ending on permission denial
      if (cameraInputRef.current) {
        cameraInputRef.current.click();
        return;
      }
      setCameraError(
        'Camera permission was denied. Please allow camera access in your browser or use Upload Image.'
      );
    }
  };

  const handleCapturePhoto = () => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0) return;

    const maxDim = 1600;
    const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
    stopCameraStream();
    void runImageOcr(dataUrl, 'image/jpeg', 'Camera Photo');
  };

  const handleParseTypedText = (text: string) => {
    setChithaText(text);
    const lines = splitSpokenOrTypedList(text);
    setReviewedItems(
      buildReviewedItemsFromLines(
        lines.map((rawLine) => ({ rawLine })),
        catalog,
        getUnitConfig
      )
    );
  };

  const handleStepMatchedQty = (uid: string, direction: 1 | -1) => {
    setReviewedItems((prev) =>
      prev
        .map((item) => {
          if (item.uid !== uid || !item.product) return item;
          const unitCfg = getUnitConfig(item.product);
          const nextQty = item.quantity + direction * unitCfg.stepBaseQty;
          if (nextQty < unitCfg.minOrderBaseQty) {
            return { ...item, quantity: 0 };
          }
          return { ...item, quantity: nextQty };
        })
        .filter((item) => item.quantity > 0)
    );
  };

  const handleRemoveItem = (uid: string) => {
    setReviewedItems((prev) => prev.filter((item) => item.uid !== uid));
  };

  const handleFixUnmatchedText = (uid: string, correctedText: string) => {
    const parsed = parseLineQuantity(correctedText);
    const matchedProduct = matchSingleQueryToProduct(parsed.cleaned, catalog);
    setReviewedItems((prev) => {
      const target = prev.find((i) => i.uid === uid);
      if (matchedProduct && target) {
        const unitCfg = getUnitConfig(matchedProduct);
        const baseQty = parseRequestedQuantityToBaseQty(
          parsed.qtyUnit ? parsed.qtyValue : target.requestedValue ?? parsed.qtyValue,
          parsed.qtyUnit || target.requestedUnit || '',
          unitCfg
        );
        const existingIdx = prev.findIndex(
          (i) => i.product?.id === matchedProduct.id && i.uid !== uid
        );
        if (existingIdx >= 0) {
          return prev
            .map((i, idx) =>
              idx === existingIdx
                ? { ...i, quantity: i.quantity + baseQty }
                : i
            )
            .filter((i) => i.uid !== uid);
        }
        return prev.map((i) =>
          i.uid === uid
            ? {
                ...i,
                rawLine: correctedText,
                quantity: baseQty,
                product: matchedProduct,
              }
            : i
        );
      }
      return prev.map((i) =>
        i.uid === uid ? { ...i, rawLine: correctedText } : i
      );
    });
  };

  const handleAssignUnmatchedToProduct = (uid: string, productId: string) => {
    const prod = catalog.find((p) => p.id === productId);
    if (!prod) return;
    const unitCfg = getUnitConfig(prod);
    setReviewedItems((prev) => {
      const target = prev.find((i) => i.uid === uid);
      if (!target) return prev;
      const baseQty = parseRequestedQuantityToBaseQty(
        target.requestedValue ?? 1,
        target.requestedUnit ?? '',
        unitCfg
      );
      const existingIdx = prev.findIndex(
        (i) => i.product?.id === prod.id && i.uid !== uid
      );
      if (existingIdx >= 0) {
        return prev
          .map((i, idx) =>
            idx === existingIdx
              ? { ...i, quantity: i.quantity + baseQty }
              : i
          )
          .filter((i) => i.uid !== uid);
      }
      return prev.map((i) =>
        i.uid === uid
          ? { ...i, product: prod, rawLine: prod.nameEn, quantity: baseQty }
          : i
      );
    });
  };

  const pricedAvailableItems = analysis.matched.filter((i) => {
    if (!i.product) return false;
    if (i.product.priceUnavailable || i.product.price <= 0) return false;
    if (!stockMatrix[i.product.id]?.[activeStore.id]) return false;
    return getStockQty(i.product.id, activeStore.id) >= i.quantity;
  });

  const pendingManualAddItems = pricedAvailableItems.filter(
    (i) => i.product && !autoAddedSet.has(i.product.id)
  );

  const handleUseAlternative = (uid: string, altProd: Product) => {
    const targetItem = reviewedItems.find((i) => i.uid === uid);
    const unitCfg = getUnitConfig(altProd);
    const availQty = getStockQty(altProd.id, activeStore.id);
    const desiredBaseQty =
      targetItem?.requestedValue && targetItem.requestedValue > 0
        ? parseRequestedQuantityToBaseQty(
            targetItem.requestedValue,
            targetItem.requestedUnit ?? '',
            unitCfg
          )
        : unitCfg.minOrderBaseQty;
    const safeQty = Math.max(
      unitCfg.minOrderBaseQty,
      Math.min(desiredBaseQty, availQty || desiredBaseQty)
    );

    setReviewedItems((prev) => {
      const existingIdx = prev.findIndex((i) => i.product?.id === altProd.id);
      if (existingIdx >= 0) {
        return prev
          .map((i, idx) =>
            idx === existingIdx
              ? { ...i, quantity: i.quantity + safeQty }
              : i
          )
          .filter((i) => i.uid !== uid);
      }
      return prev.map((i) =>
        i.uid === uid
          ? { ...i, product: altProd, rawLine: altProd.nameEn, quantity: safeQty }
          : i
      );
    });

    if (
      !isShopClosed &&
      !altProd.priceUnavailable &&
      altProd.price > 0 &&
      stockMatrix[altProd.id]?.[activeStore.id] &&
      availQty >= unitCfg.minOrderBaseQty
    ) {
      onAddItemsToStore(
        activeStore.id,
        [{ productId: altProd.id, quantity: safeQty }],
        false,
        { navigateToCatalogue: false }
      );
      setAutoAddedProductIds((prev) =>
        prev.includes(altProd.id) ? prev : [...prev, altProd.id]
      );
    }
  };

  const handleAddAvailableToCurrentShop = () => {
    if (isShopClosed) return;
    const toAdd =
      pendingManualAddItems.length > 0
        ? pendingManualAddItems
        : pricedAvailableItems;
    const available = toAdd.map((i) => ({
      productId: i.product!.id,
      quantity: i.quantity,
    }));
    if (available.length === 0) {
      onClose();
      return;
    }
    if (pendingManualAddItems.length === 0 && autoAddedProductIds.length > 0) {
      onClose();
      return;
    }
    onAddItemsToStore(activeStore.id, available, false, {
      navigateToCatalogue: true,
    });
    onClose();
  };

  const handleSwitchAndAddComplete = (altShop: StoreInfo) => {
    const allMatched = analysis.matched
      .filter((i) => i.product)
      .map((i) => ({ productId: i.product!.id, quantity: i.quantity }));
    if (allMatched.length === 0) return;
    onAddItemsToStore(altShop.id, allMatched, true, {
      navigateToCatalogue: true,
    });
    onClose();
  };

  const openAlternativeShops = analysis.completeAlternativeShops.filter((s) => {
    if (!shopOwnerships) return true;
    return evaluateLiveShopStatus(s, shopOwnerships[s.id]).isOpen;
  });
  const bestCompleteAltShop = openAlternativeShops[0] ?? null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F241F]/28 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="Upload Chitha grocery list"
      onClick={onClose}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-3xl border border-[#E7E1D3] bg-[#FCFBF7] shadow-[0_24px_60px_-20px_rgba(31,36,31,0.28)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header (preserved exact theme) */}
        <div
          className="flex items-start justify-between gap-4 border-b border-[#ECE7DC] px-6 py-4"
          style={{ backgroundColor: activeStore.washHex }}
        >
          <div className="flex items-start gap-3">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white shadow-2xs"
              style={{ color: activeStore.accentHex }}
            >
              <FileText className="h-5 w-5" />
            </span>
            <div>
              <h2 className="font-display text-xl font-semibold text-[#1F241F]">
                {lang === 'kn'
                  ? 'ದಿನಸಿ ಚೀಟಿ — ಧ್ವನಿ, ಫೋಟೋ ಅಥವಾ ಪಟ್ಟಿ'
                  : 'Chitha Grocery List — Voice, Photo, or Text'}
              </h2>
              <p className="mt-0.5 text-xs text-[#4D524C]">
                {lang === 'kn'
                  ? `ಚಿತ್ರ ಅಪ್‌ಲೋಡ್ ಮಾಡಿದ ತಕ್ಷಣ ಲಭ್ಯ ವಸ್ತುಗಳು ನೇರವಾಗಿ ಬುಟ್ಟಿಗೆ ಸೇರುತ್ತವೆ. ಲಭ್ಯವಿಲ್ಲದಿದ್ದರೆ ಅದೇ ವಸ್ತು ಬೇರೆ ಹೆಸರಿನಲ್ಲಿ ಇದೆಯೇ ಅಥವಾ ಬೇರೆ ಅಂಗಡಿಯಲ್ಲಿ ಇದೆಯೇ ಎಂದು ಹುಡುಕಲಾಗುತ್ತದೆ.`
                  : `Uploaded photo items are added directly to your cart. Missing items only check for the same product under another name or another shop that stocks it.`}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Chitha modal"
            className="rounded-full bg-white/80 p-2 text-[#4E534D] transition-colors hover:bg-white hover:text-[#1F241F]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="grid flex-1 grid-cols-1 gap-5 overflow-y-auto p-6 soft-scroll md:grid-cols-2">
          {/* Left Column: Voice Typing + Upload Image + Take Photo + Text Area */}
          <div className="flex flex-col gap-3">
            {/* Voice Typing Controls */}
            <div className="rounded-2xl border border-[#ECE7DC] bg-white p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={voice.toggleListening}
                    className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-semibold transition-all whitespace-nowrap"
                    style={
                      voice.isListening
                        ? {
                            backgroundColor: '#B84A27',
                            color: '#FFFFFF',
                          }
                        : {
                            backgroundColor: activeStore.washHex,
                            color: activeStore.accentHex,
                            border: `1px solid ${activeStore.borderHex}`,
                          }
                    }
                  >
                    {voice.isListening ? (
                      <>
                        <MicOff className="h-3.5 w-3.5" />
                        <span>
                          {lang === 'kn' ? 'ನಿಲ್ಲಿಸಿ' : 'Stop Listening'}
                        </span>
                      </>
                    ) : (
                      <>
                        <Mic className="h-3.5 w-3.5" />
                        <span>
                          {lang === 'kn' ? 'ಧ್ವನಿ ಟೈಪಿಂಗ್' : 'Voice Typing'}
                        </span>
                      </>
                    )}
                  </button>
                </div>

                {/* Speech Language Switcher: EN / ಕನ್ನಡ / हिन्दी */}
                <div
                  className="inline-flex items-center rounded-full border border-[#E5DFD3] bg-[#F8F5EE] p-0.5 text-[11px] font-semibold"
                  role="group"
                  aria-label="Voice typing language"
                >
                  {SPEECH_LANGS.map((sl) => (
                    <button
                      key={sl.code}
                      type="button"
                      onClick={() => {
                        voice.clearError();
                        setSpeechLang(sl.code);
                      }}
                      className={`rounded-full px-2.5 py-1 transition-all ${
                        speechLang === sl.code
                          ? 'bg-white text-[#1F241F] shadow-2xs'
                          : 'text-[#6B7069]'
                      }`}
                    >
                      {sl.label}
                    </button>
                  ))}
                </div>
              </div>

              {voice.isListening && (
                <p className="mt-2 text-xs text-[#236B48]">
                  {voice.interimText
                    ? `“${voice.interimText}”`
                    : lang === 'kn'
                      ? 'ಈಗ ಮಾತನಾಡಿ... (ಉದಾ: ಸೋನಾ ಮಸೂರಿ ಅಕ್ಕಿ 2 ಕೆಜಿ, ತೊಗರಿ ಬೇಳೆ 500 ಗ್ರಾಂ)'
                      : 'Listening... Speak items & weights (e.g. "Rice 2 kg, Toor Dal 500 g")'}
                </p>
              )}

              {voice.error && (
                <p className="mt-2 flex items-start gap-1.5 text-xs text-[#B84A27]">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{voice.error}</span>
                </p>
              )}
            </div>

            {/* Image Upload & Take Photo Controls */}
            <div className="rounded-2xl border border-[#ECE7DC] bg-white p-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isScanningImage}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-[#E2DACA] bg-[#FCFBF7] px-3 py-2 text-xs font-semibold text-[#1F241F] transition-colors hover:bg-[#F8F5EE] disabled:opacity-50 whitespace-nowrap"
                >
                  <Upload className="h-3.5 w-3.5 text-[#236B48]" />
                  <span>
                    {lang === 'kn' ? 'ಚಿತ್ರ ಅಪ್‌ಲೋಡ್' : 'Upload Image'}
                  </span>
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  onChange={handleImageFileUpload}
                  className="hidden"
                />
                <input
                  ref={cameraInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  onChange={handleImageFileUpload}
                  className="hidden"
                />

                <button
                  type="button"
                  disabled={isScanningImage}
                  onClick={() => {
                    if (isCameraOpen) stopCameraStream();
                    else void handleOpenCamera();
                  }}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-[#E2DACA] bg-[#FCFBF7] px-3 py-2 text-xs font-semibold text-[#1F241F] transition-colors hover:bg-[#F8F5EE] disabled:opacity-50 whitespace-nowrap"
                >
                  <Camera className="h-3.5 w-3.5 text-[#236B48]" />
                  <span>
                    {isCameraOpen
                      ? lang === 'kn'
                        ? 'ಕ್ಯಾಮೆರಾ ಮುಚ್ಚಿ'
                        : 'Close Camera'
                      : lang === 'kn'
                        ? 'ಫೋಟೋ ತೆಗೆಯಿರಿ'
                        : 'Take Photo'}
                  </span>
                </button>
              </div>

              {/* Live Camera Capture View */}
              {isCameraOpen && (
                <div className="mt-3 overflow-hidden rounded-xl border border-[#ECE7DC] bg-[#FAF7F0]">
                  <video
                    ref={videoRef}
                    playsInline
                    muted
                    className="h-44 w-full object-cover"
                  />
                  <div className="flex items-center justify-between gap-2 bg-[#F8F5EE] px-3 py-2">
                    <span className="text-[11px] text-[#5F645E]">
                      {lang === 'kn'
                        ? 'ನಿಮ್ಮ ಚೀಟಿಯನ್ನು ಸ್ಪಷ್ಟವಾಗಿ ಕ್ಯಾಮೆರಾ ಮುಂದೆ ಹಿಡಿಯಿರಿ'
                        : 'Hold handwritten or printed list steady'}
                    </span>
                    <button
                      type="button"
                      onClick={handleCapturePhoto}
                      className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold text-white"
                      style={{ backgroundColor: activeStore.accentHex }}
                    >
                      <Camera className="h-3.5 w-3.5" />
                      <span>{lang === 'kn' ? 'ಸೆರೆಹಿಡಿಯಿರಿ' : 'Capture'}</span>
                    </button>
                  </div>
                </div>
              )}

              {cameraError && (
                <p className="mt-2 flex items-start gap-1.5 text-xs text-[#B84A27]">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{cameraError}</span>
                </p>
              )}

              {/* Uploaded / Captured List Preview + OCR Status */}
              {imagePreviewUrl && (
                <div className="mt-3 flex items-center gap-3 rounded-xl border border-[#EFEAE0] bg-[#FCFBF7] p-2">
                  <img
                    src={imagePreviewUrl}
                    alt="Uploaded grocery list"
                    className="h-14 w-14 shrink-0 rounded-lg border border-[#ECE7DC] object-cover"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-semibold text-[#1F241F]">
                      {imageLabel ?? 'Grocery list image'}
                    </p>
                    {isScanningImage ? (
                      <p className="mt-0.5 inline-flex items-center gap-1.5 text-[11px] font-medium text-[#236B48]">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        <span>
                          {ocrProgress
                            ? `${ocrProgress.stage} ${ocrProgress.percent}%`
                            : lang === 'kn'
                              ? 'ಪಟ್ಟಿ ಮತ್ತು ತೂಕವನ್ನು ಓದಲಾಗುತ್ತಿದೆ...'
                              : 'Reading grocery items & weights...'}
                        </span>
                      </p>
                    ) : ocrError ? (
                      <button
                        type="button"
                        onClick={() =>
                          void runImageOcr(
                            imagePreviewUrl,
                            imageMimeType,
                            imageLabel ?? 'Grocery list image'
                          )
                        }
                        className="mt-1 inline-flex items-center gap-1 rounded-md bg-[#EAF5EE] px-2 py-0.5 text-[11px] font-semibold text-[#236B48] hover:bg-[#dceee2]"
                      >
                        <RefreshCw className="h-3 w-3" />
                        <span>{lang === 'kn' ? 'ಮತ್ತೆ ಪ್ರಯತ್ನಿಸಿ' : 'Retry Photo'}</span>
                      </button>
                    ) : (
                      <p className="mt-0.5 text-[11px] text-[#5F645E]">
                        {lang === 'kn'
                          ? 'ಬಲಭಾಗದಲ್ಲಿ ಗುರುತಿಸಿದ ವಸ್ತುಗಳನ್ನು ಪರಿಶೀಲಿಸಿ'
                          : 'Review recognized items & weights on the right'}
                      </p>
                    )}
                  </div>
                  {!isScanningImage && (
                    <button
                      type="button"
                      onClick={() => {
                        setImagePreviewUrl(null);
                        setImageLabel(null);
                        setOcrError(null);
                      }}
                      aria-label="Remove preview image"
                      className="rounded-full p-1 text-[#7A7E77] hover:bg-[#F3EFE6]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              )}

              {ocrError && (
                <p className="mt-2 flex items-start gap-1.5 text-xs text-[#B84A27]">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{ocrError}</span>
                </p>
              )}
            </div>

            {/* Typed / Pasted Grocery List Input */}
            <div className="flex flex-1 flex-col">
              <div className="mb-1.5 flex items-center justify-between">
                <label
                  htmlFor="chitha-textarea"
                  className="text-[11px] font-semibold uppercase tracking-wider text-[#666B64]"
                >
                  {lang === 'kn'
                    ? 'ಅಥವಾ ಪಟ್ಟಿ ಟೈಪ್ ಮಾಡಿ (EN / ಕನ್ನಡ / हिन्दी)'
                    : 'Or Type / Paste List (with weights e.g. 500 g, 2 kg)'}
                </label>
                {chithaText && (
                  <button
                    type="button"
                    onClick={() => {
                      setChithaText('');
                      setReviewedItems([]);
                      setImagePreviewUrl(null);
                      setOcrError(null);
                    }}
                    className="text-[11px] font-semibold text-[#7A7E77] hover:text-[#1F241F]"
                  >
                    {lang === 'kn' ? 'ಅಳಿಸಿ' : 'Clear all'}
                  </button>
                )}
              </div>

              <textarea
                id="chitha-textarea"
                value={chithaText}
                onChange={(e) => handleParseTypedText(e.target.value)}
                rows={5}
                placeholder={
                  lang === 'kn'
                    ? 'ಪ್ರತಿ ಸಾಲಿನಲ್ಲಿ ಒಂದು ವಸ್ತು:\nಸೋನಾ ಮಸೂರಿ ಅಕ್ಕಿ - 2 ಕೆಜಿ\nತೊಗರಿ ಬೇಳೆ - 500 ಗ್ರಾಂ\nಬೆಲ್ಲ - 1 ಕೆಜಿ'
                    : 'Type one item per line with weight or quantity:\nSona Masoori Rice - 2 kg\nToor Dal - 500 g\nMustard Seeds - 250 g'
                }
                className="w-full flex-1 resize-none rounded-2xl border border-[#E5DFD3] bg-white p-3 text-sm leading-relaxed text-[#1F241F] placeholder:text-[#989C94] focus:border-[#236B48] focus:outline-none focus:ring-2 focus:ring-[#236B48]/10"
              />

              {/* Quick Sample Chithas */}
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-semibold text-[#7A7E77]">
                  {lang === 'kn' ? 'ಮಾದರಿ:' : 'Samples:'}
                </span>
                {SAMPLE_CHITHAS.map((sample) => (
                  <button
                    key={sample.id}
                    type="button"
                    onClick={() => handleParseTypedText(sample.text)}
                    className="rounded-lg border border-[#E5DFD3] bg-[#F8F5EE] px-2.5 py-1 text-[11px] font-semibold text-[#3C413B] transition-colors hover:bg-[#EFEAE0]"
                  >
                    {lang === 'kn' ? sample.titleKn : sample.titleEn}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Right Column: Review Matched Catalogue Items & Separate Unmatched Items */}
          <div className="flex flex-col rounded-2xl border border-[#ECE7DC] bg-white p-4">
            <div className="mb-3 flex items-center justify-between border-b border-[#F2EDE3] pb-2.5">
              <h3 className="text-sm font-semibold text-[#1F241F]">
                {lang === 'kn'
                  ? 'ಗುರುತಿಸಿದ ವಸ್ತುಗಳ ಪರಿಶೀಲನೆ'
                  : 'Review Recognized Items'}
              </h3>
              <div className="flex items-center gap-1.5 text-[11px] font-semibold tabular-nums">
                <span className="rounded-full bg-[#EAF5EE] px-2 py-0.5 text-[#236B48]">
                  {analysis.matched.length}{' '}
                  {lang === 'kn' ? 'ಹೊಂದಾಣಿಕೆ' : 'matched'}
                </span>
                {analysis.unmatched.length > 0 && (
                  <span className="rounded-full bg-[#FDF0EB] px-2 py-0.5 text-[#B84A27]">
                    {analysis.unmatched.length}{' '}
                    {lang === 'kn' ? 'ಪರಿಶೀಲಿಸಿ' : 'unmatched'}
                  </span>
                )}
              </div>
            </div>

            {autoAddSummary && (
              <div className="mb-3 rounded-xl border border-[#C5DEC9] bg-[#EAF5EE] px-3 py-2 text-[11px] text-[#1E5C3E]">
                <p className="flex items-center gap-1.5 font-semibold">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    {autoAddSummary.addedCount > 0
                      ? lang === 'kn'
                        ? `${autoAddSummary.addedCount} ಲಭ್ಯ ವಸ್ತುಗಳನ್ನು ನೇರವಾಗಿ ${autoAddSummary.shopName} ಬುಟ್ಟಿಗೆ ಸೇರಿಸಲಾಗಿದೆ.`
                        : `Added ${autoAddSummary.addedCount} available item${autoAddSummary.addedCount > 1 ? 's' : ''} directly to your ${autoAddSummary.shopName} cart.`
                      : lang === 'kn'
                        ? `${autoAddSummary.shopName} ನಲ್ಲಿ ಯಾವುದೇ ವಸ್ತುಗಳನ್ನು ನೇರವಾಗಿ ಸೇರಿಸಲು ಸಾಧ್ಯವಾಗಲಿಲ್ಲ.`
                        : `No items could be added directly at ${autoAddSummary.shopName}.`}
                  </span>
                </p>
                {(autoAddSummary.unavailableCount > 0 ||
                  autoAddSummary.unmatchedCount > 0) && (
                  <p className="mt-0.5 text-[#365C47]">
                    {lang === 'kn'
                      ? `ಕೆಳಗಿನ ಪರ್ಯಾಯ ವಸ್ತುಗಳನ್ನು ಆಯ್ಕೆಮಾಡಿ ಅಥವಾ ಎಲ್ಲಾ ವಸ್ತುಗಳಿರುವ ಹತ್ತಿರದ ಅಂಗಡಿಯನ್ನು ನೋಡಿ.`
                      : `Review alternative product suggestions below, or switch to a nearby shop that has all requested items.`}
                  </p>
                )}
              </div>
            )}

            {reviewedItems.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center py-10 text-center text-xs text-[#7E837B]">
                <FileText className="mb-2 h-7 w-7 opacity-40" />
                {lang === 'kn'
                  ? 'ಧ್ವನಿ ಟೈಪಿಂಗ್, ಚಿತ್ರ ಅಪ್‌ಲೋಡ್, ಫೋಟೋ ಅಥವಾ ಪಟ್ಟಿ ಬಳಸಿ ವಸ್ತುಗಳನ್ನು ಸೇರಿಸಿ.'
                  : 'Use Voice Typing, Upload Image, Take Photo, or type your list on the left to review items here.'}
              </div>
            ) : (
              <div className="flex-1 space-y-3 overflow-y-auto pr-1 soft-scroll max-h-[340px]">
                {/* Matched Items Section */}
                {analysis.matched.length > 0 && (
                  <ul className="space-y-2">
                    {analysis.matched.map((item) => {
                      const prod = item.product!;
                      const unitCfg = getUnitConfig(prod);
                      const availBase = getStockQty(prod.id, activeStore.id);
                      const inStockHere =
                        Boolean(stockMatrix[prod.id]?.[activeStore.id]) &&
                        availBase >= item.quantity;
                      const isUnpriced =
                        Boolean(prod.priceUnavailable) || prod.price <= 0;
                      const linePrice = isUnpriced
                        ? 0
                        : computeLinePrice(item.quantity, prod.price, unitCfg);
                      const qtyDisplay = formatBaseQty(item.quantity, unitCfg, lang);
                      const isInCartAlready = autoAddedSet.has(prod.id);
                      const needsAlternative = isUnpriced || !inStockHere;
                      const sameProductVariants = needsAlternative
                        ? findSameProductVariants(
                            {
                              product: prod,
                              rawLine: item.rawLine,
                              quantity: item.quantity,
                            },
                            catalog,
                            activeStore.id,
                            stockMatrix,
                            getStockQty,
                            getUnitConfig,
                            { excludeProductIds: excludeAlternativeIds, limit: 3 }
                          )
                        : [];
                      const otherShopsWithProduct =
                        needsAlternative && allShopsInventory
                          ? findShopsWithAskedProduct(
                              {
                                product: prod,
                                rawLine: item.rawLine,
                                quantity: item.quantity,
                              },
                              activeStore.id,
                              stores,
                              allShopsInventory,
                              stockMatrix,
                              getStockQty,
                              storeDistances,
                              shopOwnerships,
                              3
                            )
                          : [];

                      return (
                        <li
                          key={item.uid}
                          className="rounded-xl border border-[#F0EBE1] bg-[#FCFBF7] px-2.5 py-2 space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <div className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-[#F0EBE1] bg-white p-1">
                                <ProductImage
                                  src={prod.image}
                                  alt={prod.nameEn}
                                  fallbackIconClassName="h-4 w-4 text-[#9EA29A]"
                                />
                              </div>
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <p className="truncate text-xs font-semibold text-[#1F241F]">
                                    {lang === 'kn' ? prod.nameKn : prod.nameEn}
                                  </p>
                                  {isInCartAlready && !needsAlternative && (
                                    <span className="shrink-0 rounded bg-[#DCF0E3] px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-[#1E5C3E]">
                                      {lang === 'kn' ? 'ಬುಟ್ಟಿಯಲ್ಲಿದೆ' : 'In Cart'}
                                    </span>
                                  )}
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
                                  {isUnpriced ? (
                                    <span className="font-bold uppercase tracking-wide text-[#B84A27]">
                                      {lang === 'kn' ? 'ಸ್ಟಾಕ್ ಇಲ್ಲ' : 'OUT OF STOCK'}
                                    </span>
                                  ) : (
                                    <>
                                      <span className="font-semibold text-[#1F241F]">
                                        ₹{linePrice}
                                      </span>
                                      <span className="text-[#5F645E]">
                                        ({formatPricePerUnit(prod.price, unitCfg, lang)})
                                      </span>
                                    </>
                                  )}
                                  {!isUnpriced && (
                                    <span
                                      className={
                                        inStockHere
                                          ? 'font-semibold text-[#236B48]'
                                          : 'font-semibold text-[#B84A27]'
                                      }
                                    >
                                      •{' '}
                                      {inStockHere
                                        ? lang === 'kn'
                                          ? 'ಲಭ್ಯ'
                                          : 'In Stock'
                                        : availBase > 0
                                          ? `Only ${formatBaseQty(availBase, unitCfg, lang)}`
                                          : lang === 'kn'
                                            ? 'ಸ್ಟಾಕ್ ಇಲ್ಲ'
                                            : 'OUT OF STOCK'}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              <div className="inline-flex items-center rounded-lg border border-[#ECE7DC] bg-white p-0.5">
                                <button
                                  type="button"
                                  onClick={() => handleStepMatchedQty(item.uid, -1)}
                                  aria-label="Decrease quantity"
                                  className="flex h-6 w-6 items-center justify-center rounded-md text-[#1F241F] hover:bg-[#F8F5EE]"
                                >
                                  <Minus className="h-3 w-3" />
                                </button>
                                <span className="min-w-[46px] px-1 text-center text-[11px] font-bold tabular-nums whitespace-nowrap">
                                  {qtyDisplay}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => handleStepMatchedQty(item.uid, 1)}
                                  aria-label="Increase quantity"
                                  className="flex h-6 w-6 items-center justify-center rounded-md text-white"
                                  style={{ backgroundColor: activeStore.accentHex }}
                                >
                                  <Plus className="h-3 w-3" />
                                </button>
                              </div>
                              <button
                                type="button"
                                onClick={() => handleRemoveItem(item.uid)}
                                aria-label="Remove item"
                                className="rounded-lg p-1 text-[#8A8E86] hover:bg-[#FDF0EB] hover:text-[#B84A27]"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>

                          {/* Same product under another name at active shop OR other shops carrying it */}
                          {needsAlternative &&
                            (sameProductVariants.length > 0 ||
                              otherShopsWithProduct.length > 0) && (
                              <div className="rounded-lg border border-[#EED9B7] bg-[#FEF9EE] p-2 space-y-2">
                                {sameProductVariants.length > 0 && (
                                  <div className="space-y-1">
                                    <p className="text-[10px] font-bold uppercase tracking-wide text-[#8E5B0C]">
                                      {lang === 'kn'
                                        ? `ಇದೇ ವಸ್ತು ಬೇರೆ ಹೆಸರಿನಲ್ಲಿ (${activeStore.nameKn})`
                                        : `Same product under another name at ${activeStore.nameEn}`}
                                    </p>
                                    {sameProductVariants.map((alt) => {
                                      const altCfg = getUnitConfig(alt);
                                      return (
                                        <div
                                          key={alt.id}
                                          className="flex items-center justify-between gap-2 rounded-md border border-[#EFE3C8] bg-white px-2 py-1.5"
                                        >
                                          <div className="flex min-w-0 items-center gap-2">
                                            <div className="flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded border border-[#F0EBE1] bg-[#FCFBF7]">
                                              <ProductImage
                                                src={alt.image}
                                                alt={alt.nameEn}
                                                fallbackIconClassName="h-3 w-3 text-[#9EA29A]"
                                              />
                                            </div>
                                            <div className="min-w-0">
                                              <p className="truncate text-[11px] font-semibold text-[#1F241F]">
                                                {lang === 'kn' ? alt.nameKn : alt.nameEn}
                                              </p>
                                              <p className="text-[10px] text-[#5F645E] tabular-nums">
                                                {formatPricePerUnit(alt.price, altCfg, lang)}
                                              </p>
                                            </div>
                                          </div>
                                          <button
                                            type="button"
                                            disabled={isShopClosed}
                                            onClick={() => handleUseAlternative(item.uid, alt)}
                                            className="shrink-0 rounded-md bg-[#236B48] px-2 py-1 text-[10px] font-semibold text-white hover:bg-[#1B5539] disabled:opacity-45 cursor-pointer"
                                          >
                                            {lang === 'kn' ? 'ಸೇರಿಸಿ' : 'Add'}
                                          </button>
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}

                                {otherShopsWithProduct.length > 0 && (
                                  <div className="space-y-1">
                                    <p className="text-[10px] font-bold uppercase tracking-wide text-[#236B48]">
                                      {lang === 'kn'
                                        ? 'ಇದೇ ವಸ್ತು ಲಭ್ಯವಿರುವ ಬೇರೆ ಅಂಗಡಿಗಳು'
                                        : 'Available at other shop(s)'}
                                    </p>
                                    <div className="flex flex-wrap gap-1.5">
                                      {otherShopsWithProduct.map((m) => (
                                        <button
                                          key={`${m.store.id}-${m.product.id}`}
                                          type="button"
                                          onClick={() => {
                                            const payload = analysis.matched
                                              .filter((x) => x.product)
                                              .map((x) => ({
                                                productId:
                                                  x.uid === item.uid
                                                    ? m.product.id
                                                    : x.product!.id,
                                                quantity: x.quantity,
                                              }));
                                            onAddItemsToStore(m.store.id, payload, true, {
                                              navigateToCatalogue: true,
                                            });
                                            onClose();
                                          }}
                                          className="inline-flex items-center gap-1 rounded-md border border-[#C5DEC9] bg-white px-2 py-1 text-[10px] font-semibold text-[#1E5C3E] hover:bg-[#EAF5EE] cursor-pointer"
                                        >
                                          <Store className="h-3 w-3 shrink-0" />
                                          <span>
                                            {lang === 'kn' ? m.store.nameKn : m.store.nameEn} ({m.distanceKm} km)
                                          </span>
                                        </button>
                                      ))}
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}
                        </li>
                      );
                    })}
                  </ul>
                )}

                {/* Unmatched Items Shown Separately for Correction */}
                {analysis.unmatched.length > 0 && (
                  <div className="rounded-xl border border-[#F2D4C8] bg-[#FDF0EB]/65 p-3">
                    <p className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-[#8E3519]">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[#B84A27]" />
                      <span>
                        {lang === 'kn'
                          ? 'ಗುರುತಿಸಲಾಗದ ವಸ್ತುಗಳು — ತಿದ್ದುಪಡಿ ಮಾಡಿ ಅಥವಾ ಆಯ್ಕೆಮಾಡಿ (ತಪ್ಪಾಗಿ ಬುಟ್ಟಿಗೆ ಸೇರಿಸುವುದಿಲ್ಲ)'
                          : 'Unmatched items — edit or pick from catalogue (not added automatically)'}
                      </span>
                    </p>
                    <div className="space-y-2">
                      {analysis.unmatched.map((item) => {
                        const sameProductHere = findSameProductVariants(
                          { rawLine: item.rawLine },
                          catalog,
                          activeStore.id,
                          stockMatrix,
                          getStockQty,
                          getUnitConfig,
                          { excludeProductIds: excludeAlternativeIds, limit: 3 }
                        );
                        const otherShopsWithAsked = allShopsInventory
                          ? findShopsWithAskedProduct(
                              { rawLine: item.rawLine },
                              activeStore.id,
                              stores,
                              allShopsInventory,
                              stockMatrix,
                              getStockQty,
                              storeDistances,
                              shopOwnerships,
                              3
                            )
                          : [];
                        return (
                          <div
                            key={item.uid}
                            className="flex flex-col gap-1.5 rounded-lg border border-[#F2D4C8] bg-white p-2"
                          >
                            <div className="flex items-center gap-1.5">
                              <input
                                type="text"
                                value={item.rawLine}
                                onChange={(e) =>
                                  handleFixUnmatchedText(item.uid, e.target.value)
                                }
                                aria-label="Edit unmatched grocery item"
                                className="flex-1 rounded-md border border-[#E5DFD3] bg-[#FCFBF7] px-2 py-1 text-xs text-[#1F241F] focus:border-[#236B48] focus:outline-none"
                              />
                              <button
                                type="button"
                                onClick={() => handleRemoveItem(item.uid)}
                                aria-label="Remove unmatched item"
                                className="rounded-md p-1 text-[#8A8E86] hover:text-[#B84A27]"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>

                            {sameProductHere.length > 0 && (
                              <div className="space-y-1 rounded-md border border-[#EED9B7] bg-[#FEF9EE] p-1.5">
                                <p className="text-[10px] font-bold uppercase tracking-wide text-[#8E5B0C]">
                                  {lang === 'kn'
                                    ? 'ಇದೇ ವಸ್ತು ಬೇರೆ ಹೆಸರಿನಲ್ಲಿ ಲಭ್ಯವಿದೆ'
                                    : 'Same product found under another name'}
                                </p>
                                {sameProductHere.map((alt) => (
                                  <div
                                    key={alt.id}
                                    className="flex items-center justify-between gap-2 rounded border border-[#EFE3C8] bg-white px-2 py-1"
                                  >
                                    <span className="truncate text-[11px] font-medium text-[#1F241F]">
                                      {lang === 'kn' ? alt.nameKn : alt.nameEn}{' '}
                                      <span className="text-[10px] text-[#5F645E] tabular-nums">
                                        ({formatPricePerUnit(alt.price, getUnitConfig(alt), lang)})
                                      </span>
                                    </span>
                                    <button
                                      type="button"
                                      disabled={isShopClosed}
                                      onClick={() => handleUseAlternative(item.uid, alt)}
                                      className="shrink-0 rounded bg-[#236B48] px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-[#1B5539] disabled:opacity-45 cursor-pointer"
                                    >
                                      {lang === 'kn' ? 'ಸೇರಿಸಿ' : 'Add'}
                                    </button>
                                  </div>
                                ))}
                              </div>
                            )}

                            {otherShopsWithAsked.length > 0 && (
                              <div className="space-y-1 rounded-md border border-[#C5DEC9] bg-[#F4FAF6] p-1.5">
                                <p className="text-[10px] font-bold uppercase tracking-wide text-[#1E5C3E]">
                                  {lang === 'kn'
                                    ? 'ಈ ವಸ್ತು ಲಭ್ಯವಿರುವ ಬೇರೆ ಅಂಗಡಿ'
                                    : 'This product is available at another shop'}
                                </p>
                                <div className="flex flex-wrap gap-1.5">
                                  {otherShopsWithAsked.map((m) => (
                                    <button
                                      key={`${m.store.id}-${m.product.id}`}
                                      type="button"
                                      onClick={() => {
                                        const altCfg = getUnitConfig(m.product);
                                        const qty = parseRequestedQuantityToBaseQty(
                                          item.requestedValue ?? 1,
                                          item.requestedUnit ?? '',
                                          altCfg
                                        );
                                        const safeQty = Math.max(
                                          altCfg.minOrderBaseQty,
                                          Math.min(qty, m.availQty)
                                        );
                                        const payload = [
                                          ...analysis.matched
                                            .filter((x) => x.product)
                                            .map((x) => ({
                                              productId: x.product!.id,
                                              quantity: x.quantity,
                                            })),
                                          {
                                            productId: m.product.id,
                                            quantity: safeQty,
                                          },
                                        ];
                                        onAddItemsToStore(m.store.id, payload, true, {
                                          navigateToCatalogue: true,
                                        });
                                        onClose();
                                      }}
                                      className="inline-flex items-center gap-1 rounded border border-[#C5DEC9] bg-white px-2 py-0.5 text-[10px] font-semibold text-[#1E5C3E] hover:bg-[#EAF5EE] cursor-pointer"
                                    >
                                      <Store className="h-3 w-3 shrink-0" />
                                      <span>
                                        {lang === 'kn' ? m.store.nameKn : m.store.nameEn}:{' '}
                                        {lang === 'kn' ? m.product.nameKn : m.product.nameEn} ({m.distanceKm} km)
                                      </span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}

                            <select
                              defaultValue=""
                              onChange={(e) => {
                                if (e.target.value) {
                                  handleAssignUnmatchedToProduct(
                                    item.uid,
                                    e.target.value
                                  );
                                }
                              }}
                              className="w-full rounded-md border border-[#E5DFD3] bg-[#F8F5EE] px-2 py-1 text-[11px] font-medium text-[#474C47] focus:border-[#236B48] focus:outline-none"
                            >
                              <option value="">
                                {lang === 'kn'
                                  ? 'ಅಥವಾ ಕ್ಯಾಟಲಾಗ್ ವಸ್ತು ಆಯ್ಕೆಮಾಡಿ...'
                                  : 'Or match to a catalogue item...'}
                              </option>
                              {catalog.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.nameEn} ({p.nameKn}) —{' '}
                                  {Boolean(p.priceUnavailable) || p.price <= 0
                                    ? lang === 'kn'
                                      ? 'ಸ್ಟಾಕ್ ಇಲ್ಲ'
                                      : 'OUT OF STOCK'
                                    : formatPricePerUnit(p.price, getUnitConfig(p), lang)}
                                </option>
                              ))}
                            </select>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Strict Single-Shop Whole-Basket Recommendation Notice */}
            {analysis.missingAtActiveIds.length > 0 && (
              <div className="mt-3 rounded-xl border border-[#ECE7DC] bg-[#F8F5EE] p-3 text-xs">
                {bestCompleteAltShop ? (
                  <div className="space-y-1.5">
                    <p
                      className="flex items-center gap-1.5 font-semibold"
                      style={{ color: bestCompleteAltShop.accentHex }}
                    >
                      <Sparkles className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {lang === 'kn'
                          ? `${bestCompleteAltShop.nameKn} ನಲ್ಲಿ ಸಂಪೂರ್ಣ ಪಟ್ಟಿ ಲಭ್ಯವಿದೆ!`
                          : `${bestCompleteAltShop.nameEn} can fulfil your entire list!`}
                      </span>
                    </p>
                    <p className="text-[11px] leading-relaxed text-[#585D57]">
                      {lang === 'kn'
                        ? `${activeStore.nameKn} ನಲ್ಲಿ ${analysis.missingAtActiveIds.length} ವಸ್ತುಗಳಿಲ್ಲ. ಆರ್ಡರ್ ವಿಭಜಿಸದೆ ಒಂದೇ ಅಂಗಡಿಯಿಂದ (${storeDistances[bestCompleteAltShop.id]} km) ಪೂರ್ಣಗೊಳಿಸಿ.`
                        : `${analysis.missingAtActiveIds.length} item(s) are out of stock or short at ${activeStore.nameEn}. Switch to ${bestCompleteAltShop.nameEn} (${storeDistances[bestCompleteAltShop.id]} km) so your entire order comes from one trusted shop.`}
                    </p>
                    {openAlternativeShops.length > 1 && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {openAlternativeShops.slice(0, 3).map((altShop) => (
                          <button
                            key={altShop.id}
                            type="button"
                            onClick={() => handleSwitchAndAddComplete(altShop)}
                            className="inline-flex items-center gap-1 rounded-lg border border-[#DCD5C6] bg-white px-2.5 py-1 text-[10px] font-semibold text-[#1F241F] hover:border-[#236B48] hover:text-[#236B48] cursor-pointer"
                          >
                            <Store className="h-3 w-3 shrink-0" />
                            <span>
                              {lang === 'kn' ? altShop.nameKn : altShop.nameEn} ({storeDistances[altShop.id]} km)
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="text-[11px] leading-relaxed text-[#6B5038]">
                    {lang === 'kn'
                      ? `${activeStore.nameKn} ನಲ್ಲಿ ${analysis.missingAtActiveIds.length} ವಸ್ತುಗಳು ಸ್ಟಾಕ್‌ನಲ್ಲಿಲ್ಲ, ಮತ್ತು ಒಂದೇ ಹತ್ತಿರದ ಅಂಗಡಿಯಲ್ಲಿ ಎಲ್ಲಾ ವಸ್ತುಗಳು ಲಭ್ಯವಿಲ್ಲ. ಲಭ್ಯವಿರುವ ವಸ್ತುಗಳನ್ನು ಮಾತ್ರ ಸೇರಿಸಬಹುದು.`
                      : `${analysis.missingAtActiveIds.length} item(s) are currently out of stock or insufficient at ${activeStore.nameEn}, and no single nearby shop has all items at once. You can add the ${analysis.availableAtActiveCount} available item(s) or adjust the weights above.`}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Modal Footer Actions (Strict Single-Shop Ordering) */}
        <div className="flex flex-col gap-2.5 border-t border-[#ECE7DC] bg-[#F8F5EE] px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="text-xs text-[#5F645E] tabular-nums">
            {isShopClosed ? (
              <span className="font-semibold text-[#9E3C1D]">
                {lang === 'kn'
                  ? `${activeStore.nameKn} ಪ್ರಸ್ತುತ ಮುಚ್ಚಲಾಗಿದೆ — ಬುಟ್ಟಿಗೆ ಸೇರಿಸಲು ಸಾಧ್ಯವಿಲ್ಲ`
                  : `${activeStore.nameEn} is currently closed — adding to cart is disabled`}
              </span>
            ) : (
              <span>
                {lang === 'kn'
                  ? `${activeStore.nameKn}: ${analysis.availableAtActiveCount}/${analysis.matched.length} ಲಭ್ಯ`
                  : `${activeStore.nameEn}: ${analysis.availableAtActiveCount} of ${analysis.matched.length} matched items in stock`}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {bestCompleteAltShop && (
              <button
                type="button"
                onClick={() => handleSwitchAndAddComplete(bestCompleteAltShop)}
                className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-xs font-semibold text-white transition-opacity hover:opacity-95 whitespace-nowrap"
                style={{ backgroundColor: bestCompleteAltShop.accentHex }}
              >
                <Store className="h-3.5 w-3.5" />
                <span>
                  {lang === 'kn'
                    ? `${bestCompleteAltShop.nameKn} ಗೆ ಬದಲಿಸಿ (ಎಲ್ಲಾ ${analysis.matched.length})`
                    : `Switch to ${bestCompleteAltShop.nameEn} (All ${analysis.matched.length})`}
                </span>
              </button>
            )}

            <button
              type="button"
              disabled={isShopClosed || pricedAvailableItems.length === 0}
              onClick={handleAddAvailableToCurrentShop}
              className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-xs font-semibold transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap"
              style={
                bestCompleteAltShop
                  ? {
                      backgroundColor: '#FFFFFF',
                      border: '1px solid #DFD8C8',
                      color: '#1F241F',
                    }
                  : {
                      backgroundColor: activeStore.accentHex,
                      color: '#FFFFFF',
                    }
              }
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              <span>
                {isShopClosed
                  ? lang === 'kn'
                    ? 'ಅಂಗಡಿ ಮುಚ್ಚಲಾಗಿದೆ'
                    : 'Shop Closed'
                  : pendingManualAddItems.length === 0 &&
                      autoAddedProductIds.length > 0
                    ? lang === 'kn'
                      ? 'ಮುಗಿದಿದೆ — ಬುಟ್ಟಿ ನೋಡಿ'
                      : `Done — View Cart (${pricedAvailableItems.length})`
                    : lang === 'kn'
                      ? `${activeStore.nameKn} ಬುಟ್ಟಿಗೆ ಸೇರಿಸಿ (${pendingManualAddItems.length > 0 ? pendingManualAddItems.length : pricedAvailableItems.length})`
                      : `Add ${pendingManualAddItems.length > 0 ? pendingManualAddItems.length : pricedAvailableItems.length} to ${activeStore.nameEn} Cart`}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
