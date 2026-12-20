import React, { useEffect, useMemo, useRef, useState } from 'react';
import { auth } from '../../firebase';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Edit3,
  EyeOff,
  FileUp,
  ImagePlus,
  Loader2,
  PackagePlus,
  PlusCircle,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Store,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  CATEGORIES,
  Product,
  ProductCategory,
  PRODUCTS,
} from '../../data/products';
import { StoreId, StoreInfo } from '../../data/stores';
import { ProductImage } from '../ProductImage';
import {
  ExtractedPdfCatalogProduct,
  PdfImportSummary,
} from '../../services/kiranaDb';
import {
  CustomCategoryRecord,
  Language,
  SellingUnit,
  ShopInventoryRecord,
  ShopProductCostRecord,
} from '../../types';
import {
  baseQtyToDisplayValue,
  displayValueToBaseQty,
  formatBaseQty,
  formatPricePerUnit,
  getBaseUnitForSellingUnit,
  resolveMinAlertBaseQty,
  resolveStockBaseQty,
  resolveUnitConfig,
  SELLING_UNIT_OPTIONS,
} from '../../utils/unitMath';
import {
  findCategoryPhotoFallback,
  findMatchingLibraryImage,
  fitProductImageToSquareCard,
  getLanguageDisplayMeta,
  getProductDisplayName,
} from '../../utils/productImageAuto';
import {
  getStockHealthStatus,
  StockAlertGroups,
} from '../../utils/shopAnalytics';
import {
  apiUrl,
  isStaticApiResponseUnavailable,
  markServerApiUnavailable,
  shouldSkipServerApi,
} from '../../utils/assetUrl';
import {
  autoTranslateAndCategorizeClient,
  findCategoryImageClient,
  findProductImageClient,
} from '../../utils/clientCatalogFallback';

interface RowDraft {
  sellingUnit: SellingUnit;
  priceUnitDisplay: string;
  minOrderDisplay: string;
  stepDisplay: string;
  stockDisplay: string;
  minAlertDisplay: string;
  price: string;
  costPrice: string;
  expiryDate: string;
  available: boolean;
}

interface EditModalState {
  product: Product;
  nameEn: string;
  nameKn: string;
  nameHi: string;
  brandName: string;
  subcategory: string;
  packageSize: string;
  needsReview: boolean;
  category: ProductCategory;
  image: string;
  sellingUnit: SellingUnit;
  priceUnitDisplay: string;
  minOrderDisplay: string;
  stepDisplay: string;
  stockDisplay: string;
  minAlertDisplay: string;
  price: string;
  costPrice: string;
  expiryDate: string;
  available: boolean;
}

const IMAGE_CHOICES = PRODUCTS.slice(0, 30).map((p) => ({
  path: p.image,
  label: p.nameEn,
}));

interface OwnerInventoryTabProps {
  lang?: Language;
  ownedShopId: StoreId;
  ownedStore: StoreInfo;
  shopCatalog: Product[];
  shopInventory: Record<string, ShopInventoryRecord>;
  shopCosts: Record<string, ShopProductCostRecord>;
  stockAlerts: StockAlertGroups;
  onSaveInventoryRow: (
    product: Product,
    payload: {
      sellingUnit: SellingUnit;
      priceUnitBaseQty: number;
      minOrderBaseQty: number;
      stepBaseQty: number;
      stockBaseQty: number;
      minAlertBaseQty: number;
      price: number;
      costPrice: number | null;
      expiryDate?: string;
      available: boolean;
      nameEn?: string;
      nameKn?: string;
      nameHi?: string;
      brandName?: string;
      subcategory?: string;
      packageSize?: string;
      needsReview?: boolean;
      category?: ProductCategory;
      image?: string;
    }
  ) => Promise<void>;
  onAddNewProduct: (payload: {
    nameEn: string;
    nameKn: string;
    nameHi: string;
    category: ProductCategory;
    sellingUnit: SellingUnit;
    priceUnitBaseQty: number;
    minOrderBaseQty: number;
    stepBaseQty: number;
    stockBaseQty: number;
    minAlertBaseQty: number;
    price: number;
    costPrice: number | null;
    expiryDate?: string;
    image: string;
    categoryMeta?: {
      nameKn: string;
      nameHi: string;
      image: string;
      isNewCategory: boolean;
    };
  }) => Promise<void>;
  onImportPdfCatalog: (
    items: ExtractedPdfCatalogProduct[]
  ) => Promise<PdfImportSummary>;
  onReceiveStock: (product: Product, addBaseQty: number) => Promise<void>;
  onDeleteProduct: (product: Product) => Promise<void>;
  onRestoreDeletedProduct: (productId: string) => Promise<void>;
  customCategories?: CustomCategoryRecord[];
  removedFromWebsite?: boolean;
  savingWebsiteVisibility?: boolean;
  onToggleShopWebsiteVisibility?: (remove: boolean) => Promise<void>;
}

export const OwnerInventoryTab: React.FC<OwnerInventoryTabProps> = ({
  lang = 'en',
  ownedShopId,
  ownedStore,
  shopCatalog,
  shopInventory,
  shopCosts,
  customCategories = [],
  stockAlerts,
  onSaveInventoryRow,
  onAddNewProduct,
  onImportPdfCatalog,
  onReceiveStock,
  onDeleteProduct,
  onRestoreDeletedProduct,
  removedFromWebsite = false,
  savingWebsiteVisibility = false,
  onToggleShopWebsiteVisibility,
}) => {
  const [stockSearch, setStockSearch] = useState('');
  const [stockFilter, setStockFilter] = useState<
    'all' | 'in' | 'low' | 'out' | 'review'
  >('all');
  const [categoryFilter, setCategoryFilter] = useState<'All' | ProductCategory>(
    'All'
  );
  const [drafts, setDrafts] = useState<Record<string, RowDraft>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteProduct, setConfirmDeleteProduct] =
    useState<Product | null>(null);
  const [confirmRemoveShop, setConfirmRemoveShop] = useState(false);

  // Receive Stock Arrival modal state
  const [arrivalProduct, setArrivalProduct] = useState<Product | null>(null);
  const [arrivalQtyDisplay, setArrivalQtyDisplay] = useState('5');
  const [receivingStock, setReceivingStock] = useState(false);

  // Edit Full Product Details Modal state
  const [editModal, setEditModal] = useState<EditModalState | null>(null);
  const [savingEditModal, setSavingEditModal] = useState(false);

  // Deleted default items recovery drawer
  const [showDeletedPanel, setShowDeletedPanel] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  // Automated PDF Catalog Import State
  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const [showPdfPanel, setShowPdfPanel] = useState(false);
  const [pdfProcessing, setPdfProcessing] = useState(false);
  const [pdfStageText, setPdfStageText] = useState('');
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [pdfReport, setPdfReport] = useState<{
    fileName: string;
    totalPages: number;
    summary: PdfImportSummary;
    extractedItems: ExtractedPdfCatalogProduct[];
  } | null>(null);

  // Add New Product Form (simplified: single active-language name + auto-translation + real product photo)
  const [showAddForm, setShowAddForm] = useState(false);
  const [newProductName, setNewProductName] = useState('');
  const [translatedNames, setTranslatedNames] = useState<{
    nameEn: string;
    nameKn: string;
    nameHi: string;
    searchQuery: string;
    category?: ProductCategory | null;
    categoryKn?: string;
    categoryHi?: string;
    categoryImageQuery?: string;
    isNewCategory?: boolean;
  } | null>(null);
  const [translatingName, setTranslatingName] = useState(false);
  const [showMoreNewOptions, setShowMoreNewOptions] = useState(false);
  const [newCategory, setNewCategory] =
    useState<ProductCategory>('Pooja & Staples');
  const [newCategoryImage, setNewCategoryImage] = useState<string>('');
  const [generatingCategoryImage, setGeneratingCategoryImage] = useState(false);
  const [newCategoryIsCustom, setNewCategoryIsCustom] = useState(false);
  const [newSellingUnit, setNewSellingUnit] = useState<SellingUnit>('kg');
  const [newPriceBasis, setNewPriceBasis] = useState('1');
  const [newMinOrder, setNewMinOrder] = useState('0.5');
  const [newStepQty, setNewStepQty] = useState('0.5');
  const [newPrice, setNewPrice] = useState('');
  const [newStockDisplay, setNewStockDisplay] = useState('15');
  const [newMinAlertDisplay, setNewMinAlertDisplay] = useState('3');
  const [newExpiry, setNewExpiry] = useState('');
  const [newImage, setNewImage] = useState(() =>
    findCategoryPhotoFallback('Pooja & Staples')
  );
  const [newImageSource, setNewImageSource] = useState<
    'default' | 'library' | 'photo' | 'category' | 'upload' | 'preset'
  >('default');
  const [photoSkipIndex, setPhotoSkipIndex] = useState(0);
  const [photoTotalMatches, setPhotoTotalMatches] = useState(0);
  const [uploadingNewImage, setUploadingNewImage] = useState(false);
  const [generatingNewImage, setGeneratingNewImage] = useState(false);
  const [newImageStatus, setNewImageStatus] = useState<string | null>(null);
  const [newImageError, setNewImageError] = useState<string | null>(null);
  const newProductImageInputRef = useRef<HTMLInputElement | null>(null);
  const lastLookupKeyRef = useRef<string>('');
  const lastProductRootRef = useRef<string>('');
  const lookupSeqRef = useRef<number>(0);
  const lookupAbortRef = useRef<AbortController | null>(null);
  const prevLangRef = useRef<Language>(lang);
  const userPickedCategoryRef = useRef<boolean>(false);
  const newImageSourceRef = useRef<
    'default' | 'library' | 'photo' | 'category' | 'upload' | 'preset'
  >('default');
  const [autoCategoryApplied, setAutoCategoryApplied] = useState(false);
  const [addingProduct, setAddingProduct] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    newImageSourceRef.current = newImageSource;
  }, [newImageSource]);

  const deletedBaseProducts = useMemo(() => {
    return PRODUCTS.filter((p) => shopInventory[p.id]?.deleted);
  }, [shopInventory]);

  const categoryOptions = useMemo(() => {
    const map = new Map<string, { id: 'All' | ProductCategory; labelEn: string; labelKn: string; isNew?: boolean }>();
    for (const c of CATEGORIES) {
      map.set(c.id.toLowerCase(), { id: c.id, labelEn: c.labelEn, labelKn: c.labelKn });
    }
    for (const cc of customCategories) {
      if (cc.nameEn && !map.has(cc.nameEn.toLowerCase())) {
        map.set(cc.nameEn.toLowerCase(), {
          id: cc.nameEn as ProductCategory,
          labelEn: cc.nameEn,
          labelKn: cc.nameKn || cc.nameEn,
          isNew: true,
        });
      }
    }
    for (const p of shopCatalog) {
      if (p.category && !map.has(p.category.toLowerCase())) {
        map.set(p.category.toLowerCase(), {
          id: p.category,
          labelEn: p.category,
          labelKn: p.category,
        });
      }
    }
    if (
      translatedNames?.category &&
      !map.has(String(translatedNames.category).toLowerCase())
    ) {
      const catId = String(translatedNames.category);
      map.set(catId.toLowerCase(), {
        id: catId as ProductCategory,
        labelEn: catId,
        labelKn: translatedNames.categoryKn || catId,
        isNew: true,
      });
    }
    if (newCategory && !map.has(String(newCategory).toLowerCase())) {
      const catId = String(newCategory);
      map.set(catId.toLowerCase(), {
        id: catId as ProductCategory,
        labelEn: catId,
        labelKn: translatedNames?.categoryKn || catId,
        isNew: true,
      });
    }
    return Array.from(map.values());
  }, [shopCatalog, customCategories, translatedNames, newCategory]);

  const isProductFlaggedForReview = (p: Product, inv?: ShopInventoryRecord) => {
    const effectivePrice = inv && inv.price > 0 ? inv.price : p.price;
    const isUnpriced = Boolean(p.priceUnavailable) || effectivePrice <= 0;
    return Boolean(
      p.needsReview ||
        p.needsManualVerification ||
        p.category === 'Needs Classification' ||
        p.category === 'Needs Review' ||
        isUnpriced
    );
  };

  const counts = useMemo(() => {
    let inStock = 0;
    let low = 0;
    let out = 0;
    let review = 0;
    for (const p of shopCatalog) {
      const inv = shopInventory[p.id];
      const stockBase = resolveStockBaseQty(p, ownedShopId, inv);
      const minAlertBase = resolveMinAlertBaseQty(p, inv);
      const avail = stockBase > 0 && !inv?.deleted;
      const status = getStockHealthStatus(stockBase, minAlertBase, avail);
      if (status === 'In Stock') inStock += 1;
      else if (status === 'Low Stock') low += 1;
      else out += 1;
      if (isProductFlaggedForReview(p, inv)) review += 1;
    }
    return { all: shopCatalog.length, inStock, low, out, review };
  }, [shopCatalog, shopInventory, ownedShopId]);

  const filteredStockProducts = useMemo(() => {
    const q = stockSearch.trim().toLowerCase();
    return shopCatalog.filter((p) => {
      if (categoryFilter !== 'All' && p.category !== categoryFilter) {
        return false;
      }
      const inv = shopInventory[p.id];
      const stockBase = resolveStockBaseQty(p, ownedShopId, inv);
      const minAlertBase = resolveMinAlertBaseQty(p, inv);
      const avail = stockBase > 0 && !inv?.deleted;
      const status = getStockHealthStatus(stockBase, minAlertBase, avail);

      if (stockFilter === 'in' && status !== 'In Stock') return false;
      if (stockFilter === 'low' && status !== 'Low Stock') return false;
      if (stockFilter === 'out' && status !== 'Out of Stock') return false;
      if (stockFilter === 'review' && !isProductFlaggedForReview(p, inv)) return false;

      if (!q) return true;
      return (
        p.nameEn.toLowerCase().includes(q) ||
        p.nameKn.toLowerCase().includes(q) ||
        p.nameHi.toLowerCase().includes(q) ||
        (p.brandName ?? '').toLowerCase().includes(q) ||
        (p.variant ?? '').toLowerCase().includes(q) ||
        (p.subcategory ?? '').toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q)
      );
    });
  }, [shopCatalog, shopInventory, ownedShopId, stockSearch, stockFilter, categoryFilter]);

  const getRowValues = (product: Product): RowDraft => {
    const existing = drafts[product.id];
    if (existing) return existing;

    const inv = shopInventory[product.id];
    const costRec = shopCosts[product.id];
    const unitCfg = resolveUnitConfig(product, inv);
    const stockBase = resolveStockBaseQty(product, ownedShopId, inv);
    const minAlertBase = resolveMinAlertBaseQty(product, inv);
    const available = stockBase > 0 && !inv?.deleted;
    const price = inv && inv.price > 0 ? inv.price : product.price;
    const expiryDate = inv?.expiryDate ?? '';
    const costPrice =
      costRec && typeof costRec.costPrice === 'number'
        ? String(costRec.costPrice)
        : '';

    return {
      sellingUnit: unitCfg.sellingUnit,
      priceUnitDisplay: String(
        baseQtyToDisplayValue(unitCfg.priceUnitBaseQty, unitCfg.sellingUnit)
      ),
      minOrderDisplay: String(
        baseQtyToDisplayValue(unitCfg.minOrderBaseQty, unitCfg.sellingUnit)
      ),
      stepDisplay: String(
        baseQtyToDisplayValue(unitCfg.stepBaseQty, unitCfg.sellingUnit)
      ),
      stockDisplay: String(
        baseQtyToDisplayValue(stockBase, unitCfg.sellingUnit)
      ),
      minAlertDisplay: String(
        baseQtyToDisplayValue(minAlertBase, unitCfg.sellingUnit)
      ),
      price: String(price),
      costPrice,
      expiryDate,
      available,
    };
  };

  const updateRowDraft = (product: Product, patch: Partial<RowDraft>) => {
    const current = getRowValues(product);
    setDrafts((prev) => ({
      ...prev,
      [product.id]: { ...current, ...patch },
    }));
  };

  const handleQuickSave = async (product: Product) => {
    const vals = getRowValues(product);
    const sellingUnit = vals.sellingUnit;
    const stockBaseQty = Math.max(
      0,
      displayValueToBaseQty(parseFloat(vals.stockDisplay || '0') || 0, sellingUnit)
    );
    const minAlertBaseQty = Math.max(
      0,
      displayValueToBaseQty(parseFloat(vals.minAlertDisplay || '0') || 0, sellingUnit)
    );
    const priceUnitBaseQty = Math.max(
      1,
      displayValueToBaseQty(parseFloat(vals.priceUnitDisplay || '1') || 1, sellingUnit)
    );
    const minOrderBaseQty = Math.max(
      1,
      displayValueToBaseQty(parseFloat(vals.minOrderDisplay || '1') || 1, sellingUnit)
    );
    const stepBaseQty = Math.max(
      1,
      displayValueToBaseQty(parseFloat(vals.stepDisplay || '1') || 1, sellingUnit)
    );
    const rawPrice = parseFloat(vals.price || '0');
    const parsedPrice =
      Number.isFinite(rawPrice) && rawPrice > 0
        ? rawPrice
        : product.price > 0
          ? product.price
          : 0;
    const parsedCost = vals.costPrice.trim()
      ? Math.max(0, parseFloat(vals.costPrice))
      : null;

    setSavingId(product.id);
    try {
      await onSaveInventoryRow(product, {
        sellingUnit,
        priceUnitBaseQty,
        minOrderBaseQty,
        stepBaseQty,
        stockBaseQty,
        minAlertBaseQty,
        price: parsedPrice,
        costPrice: parsedCost !== null && !Number.isNaN(parsedCost) ? parsedCost : null,
        expiryDate: vals.expiryDate.trim() || undefined,
        available: stockBaseQty > 0,
        needsReview:
          parsedPrice > 0 && (product.needsReview || product.needsManualVerification)
            ? false
            : product.needsReview,
      });
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[product.id];
        return next;
      });
    } finally {
      setSavingId(null);
    }
  };

  const openEditModal = (product: Product) => {
    const vals = getRowValues(product);
    setEditModal({
      product,
      nameEn: product.nameEn,
      nameKn: product.nameKn,
      nameHi: product.nameHi,
      brandName: product.brandName ?? '',
      subcategory: product.subcategory ?? '',
      packageSize: product.packageSize ?? '',
      needsReview: Boolean(product.needsReview || product.needsManualVerification),
      category: product.category,
      image: product.image,
      ...vals,
    });
  };

  const handleSaveEditModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editModal) return;
    if (!editModal.nameEn.trim()) {
      setFormError('English product name cannot be empty.');
      return;
    }
    const sellingUnit = editModal.sellingUnit;
    const stockBaseQty = Math.max(
      0,
      displayValueToBaseQty(parseFloat(editModal.stockDisplay || '0') || 0, sellingUnit)
    );
    const minAlertBaseQty = Math.max(
      0,
      displayValueToBaseQty(parseFloat(editModal.minAlertDisplay || '0') || 0, sellingUnit)
    );
    const priceUnitBaseQty = Math.max(
      1,
      displayValueToBaseQty(parseFloat(editModal.priceUnitDisplay || '1') || 1, sellingUnit)
    );
    const minOrderBaseQty = Math.max(
      1,
      displayValueToBaseQty(parseFloat(editModal.minOrderDisplay || '1') || 1, sellingUnit)
    );
    const stepBaseQty = Math.max(
      1,
      displayValueToBaseQty(parseFloat(editModal.stepDisplay || '1') || 1, sellingUnit)
    );
    const rawPrice = parseFloat(editModal.price || '0');
    const parsedPrice =
      Number.isFinite(rawPrice) && rawPrice > 0
        ? rawPrice
        : editModal.product.price > 0
          ? editModal.product.price
          : 0;
    const parsedCost = editModal.costPrice.trim()
      ? Math.max(0, parseFloat(editModal.costPrice))
      : null;

    setSavingEditModal(true);
    setFormError(null);
    try {
      await onSaveInventoryRow(editModal.product, {
        sellingUnit,
        priceUnitBaseQty,
        minOrderBaseQty,
        stepBaseQty,
        stockBaseQty,
        minAlertBaseQty,
        price: parsedPrice,
        costPrice: parsedCost !== null && !Number.isNaN(parsedCost) ? parsedCost : null,
        expiryDate: editModal.expiryDate.trim() || undefined,
        available: stockBaseQty > 0,
        nameEn: editModal.nameEn.trim(),
        nameKn: editModal.nameKn.trim() || editModal.nameEn.trim(),
        nameHi: editModal.nameHi.trim() || editModal.nameEn.trim(),
        brandName: editModal.brandName.trim(),
        subcategory: editModal.subcategory.trim(),
        packageSize: editModal.packageSize.trim(),
        needsReview: editModal.needsReview,
        category: editModal.category,
        image: editModal.image,
      });
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[editModal.product.id];
        return next;
      });
      setEditModal(null);
    } finally {
      setSavingEditModal(false);
    }
  };

  const handleProcessCatalogPdf = async (file: File) => {
    if (!file) return;
    const isPdf =
      file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    if (!isPdf) {
      setPdfError('Please select a valid PDF document (.pdf).');
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      setPdfError('PDF file must be 20 MB or smaller.');
      return;
    }

    setShowPdfPanel(true);
    setPdfProcessing(true);
    setPdfError(null);
    setPdfReport(null);
    setPdfStageText('Reading PDF file & preparing high-resolution page renders...');

    try {
      const pdfBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(new Error('Could not read the selected PDF file.'));
        reader.readAsDataURL(file);
      });

      setPdfStageText(
        'Extracting individual product JPGs & identifying brands, names, sizes & categories via AI...'
      );

      const idToken = await auth.currentUser?.getIdToken();
      if (!idToken) {
        throw new Error('Please sign in with your shop owner account first.');
      }

      const response = await fetch(apiUrl('/api/catalog/process-pdf'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          shopId: ownedShopId,
          pdfBase64,
          fileName: file.name,
        }),
      });

      const data = (await response.json().catch(() => ({}))) as {
        error?: string;
        sourceFileName?: string;
        totalPages?: number;
        totalExtracted?: number;
        items?: ExtractedPdfCatalogProduct[];
      };

      if (!response.ok) {
        throw new Error(data.error || 'PDF extraction failed.');
      }

      const extractedItems = Array.isArray(data.items) ? data.items : [];
      if (extractedItems.length === 0) {
        throw new Error('No product images were detected inside this PDF.');
      }

      setPdfStageText(
        `Deduplicating & saving ${extractedItems.length} extracted items to ${ownedStore.nameEn} database...`
      );

      const summary = await onImportPdfCatalog(extractedItems);
      setPdfReport({
        fileName: data.sourceFileName || file.name,
        totalPages: data.totalPages || 1,
        summary,
        extractedItems,
      });
    } catch (err) {
      setPdfError(
        err instanceof Error
          ? err.message
          : 'Failed to process PDF product images.'
      );
    } finally {
      setPdfProcessing(false);
      setPdfStageText('');
      if (pdfInputRef.current) {
        pdfInputRef.current.value = '';
      }
    }
  };

  const openArrivalModal = (product: Product) => {
    const unitCfg = resolveUnitConfig(product, shopInventory[product.id]);
    const suggestedDisplay =
      unitCfg.sellingUnit === 'g' || unitCfg.sellingUnit === 'ml'
        ? '1000'
        : unitCfg.sellingUnit === 'kg' || unitCfg.sellingUnit === 'L'
          ? '5'
          : '10';
    setArrivalQtyDisplay(suggestedDisplay);
    setArrivalProduct(product);
  };

  const handleConfirmArrival = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!arrivalProduct) return;
    const unitCfg = resolveUnitConfig(
      arrivalProduct,
      shopInventory[arrivalProduct.id]
    );
    const addBaseQty = displayValueToBaseQty(
      parseFloat(arrivalQtyDisplay || '0') || 0,
      unitCfg.sellingUnit
    );
    if (addBaseQty <= 0) {
      setFormError('Enter a valid positive quantity to add to stock.');
      return;
    }
    setReceivingStock(true);
    setFormError(null);
    try {
      await onReceiveStock(arrivalProduct, addBaseQty);
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[arrivalProduct.id];
        return next;
      });
      setArrivalProduct(null);
    } finally {
      setReceivingStock(false);
    }
  };

  const handleNewUnitChange = (u: SellingUnit) => {
    setNewSellingUnit(u);
    if (u === 'g') {
      setNewPriceBasis('100');
      setNewMinOrder('100');
      setNewStepQty('100');
      setNewStockDisplay('5000');
      setNewMinAlertDisplay('1000');
    } else if (u === 'kg') {
      setNewPriceBasis('1');
      setNewMinOrder('0.5');
      setNewStepQty('0.5');
      setNewStockDisplay('15');
      setNewMinAlertDisplay('3');
    } else if (u === 'ml') {
      setNewPriceBasis('250');
      setNewMinOrder('250');
      setNewStepQty('250');
      setNewStockDisplay('5000');
      setNewMinAlertDisplay('1000');
    } else if (u === 'L') {
      setNewPriceBasis('1');
      setNewMinOrder('0.5');
      setNewStepQty('0.5');
      setNewStockDisplay('10');
      setNewMinAlertDisplay('2');
    } else {
      setNewPriceBasis('1');
      setNewMinOrder('1');
      setNewStepQty('1');
      setNewStockDisplay('20');
      setNewMinAlertDisplay('4');
    }
  };

  const requestProductTranslation = async (
    rawName: string,
    sourceLang: Language,
    idToken?: string | null,
    signal?: AbortSignal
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
  }> => {
    const clean = rawName.trim().slice(0, 120);
    const fallback = {
      nameEn: clean,
      nameKn: clean,
      nameHi: clean,
      searchQuery: clean,
      category: null,
      categoryKn: '',
      categoryHi: '',
      categoryImageQuery: clean,
      isNewCategory: false,
      translated: false,
    };
    if (clean.length < 2) return fallback;
    const customNames = customCategories.map((c) => c.nameEn);
    const runClientTranslate = () =>
      autoTranslateAndCategorizeClient(
        clean,
        sourceLang === 'kn' ? 'kn' : 'en',
        customNames
      );

    if (shouldSkipServerApi()) {
      return await runClientTranslate();
    }

    try {
      const token = idToken ?? (await auth.currentUser?.getIdToken());
      if (!token || signal?.aborted) return fallback;
      const existingCategories = Array.from(
        new Set([
          ...CATEGORIES.filter(
            (c) =>
              c.id !== 'All' &&
              c.id !== 'Needs Classification' &&
              c.id !== 'Needs Review'
          ).map((c) => String(c.id)),
          ...customNames,
        ])
      );
      const res = await fetch(apiUrl('/api/catalog/translate-product-name'), {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          name: clean,
          sourceLang,
          existingCategories,
        }),
      });
      if (isStaticApiResponseUnavailable(res)) {
        markServerApiUnavailable();
        return await runClientTranslate();
      }
      if (!res.ok) return await runClientTranslate();
      const data = (await res.json()) as {
        nameEn?: string;
        nameKn?: string;
        nameHi?: string;
        searchQuery?: string;
        category?: string;
        categoryKn?: string;
        categoryHi?: string;
        categoryImageQuery?: string;
        isNewCategory?: boolean;
        translated?: boolean;
      };
      const rawCat = typeof data.category === 'string' ? data.category.trim().slice(0, 80) : '';
      const isHiddenCat =
        !rawCat ||
        rawCat === 'All' ||
        rawCat === 'Needs Classification' ||
        rawCat === 'Needs Review';
      const builtInMatch = CATEGORIES.find(
        (c) =>
          c.id !== 'All' &&
          c.id !== 'Needs Classification' &&
          c.id !== 'Needs Review' &&
          c.id.toLowerCase() === rawCat.toLowerCase()
      );
      const customMatch = customCategories.find(
        (c) => c.nameEn.toLowerCase() === rawCat.toLowerCase()
      );
      const resolvedCat: ProductCategory | null = isHiddenCat
        ? null
        : ((builtInMatch?.id || customMatch?.nameEn || rawCat) as ProductCategory);
      const isNew =
        !isHiddenCat &&
        !builtInMatch &&
        !customMatch &&
        Boolean(data.isNewCategory ?? true);

      return {
        nameEn: (data.nameEn || clean).trim().slice(0, 120),
        nameKn: (data.nameKn || clean).trim().slice(0, 120),
        nameHi: (data.nameHi || clean).trim().slice(0, 120),
        searchQuery: (data.searchQuery || data.nameEn || clean).trim().slice(0, 80),
        category: resolvedCat,
        categoryKn: (data.categoryKn || builtInMatch?.labelKn || customMatch?.nameKn || rawCat).trim().slice(0, 80),
        categoryHi: (data.categoryHi || customMatch?.nameHi || rawCat).trim().slice(0, 80),
        categoryImageQuery: (data.categoryImageQuery || rawCat || clean).trim().slice(0, 60),
        isNewCategory: isNew,
        translated: Boolean(data.translated),
      };
    } catch {
      if (signal?.aborted) return fallback;
      return await runClientTranslate();
    }
  };

  const requestCategoryImage = async (
    categoryName: string,
    imageQuery?: string,
    idToken?: string | null,
    signal?: AbortSignal
  ): Promise<string | null> => {
    const clean = categoryName.trim();
    if (clean.length < 2) return null;
    const builtIn = CATEGORIES.find((c) => c.id.toLowerCase() === clean.toLowerCase());
    if (builtIn?.image) return builtIn.image;
    const existingCustom = customCategories.find(
      (c) => c.nameEn.toLowerCase() === clean.toLowerCase() && c.image
    );
    if (existingCustom?.image) return existingCustom.image;
    if (shouldSkipServerApi()) {
      return await findCategoryImageClient(clean, imageQuery);
    }
    try {
      const token = idToken ?? (await auth.currentUser?.getIdToken());
      if (!token || signal?.aborted) return null;
      const res = await fetch(apiUrl('/api/catalog/find-category-image'), {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          categoryName: clean,
          imageQuery: imageQuery || clean,
        }),
      });
      if (isStaticApiResponseUnavailable(res)) {
        markServerApiUnavailable();
        return await findCategoryImageClient(clean, imageQuery);
      }
      if (!res.ok) return await findCategoryImageClient(clean, imageQuery);
      const data = (await res.json()) as { imageUrl?: string | null };
      return data.imageUrl || (await findCategoryImageClient(clean, imageQuery));
    } catch {
      if (signal?.aborted) return null;
      return await findCategoryImageClient(clean, imageQuery);
    }
  };

  const fetchOnlineProductPhoto = async (
    query: string,
    category: ProductCategory,
    skip: number,
    idToken: string | null,
    signal: AbortSignal
  ) => {
    if (signal.aborted) return null;
    if (shouldSkipServerApi()) {
      return await findProductImageClient(query, skip);
    }
    try {
      const res = await fetch(apiUrl('/api/catalog/find-product-image'), {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
        },
        body: JSON.stringify({ query, category, skip }),
      });
      if (isStaticApiResponseUnavailable(res)) {
        markServerApiUnavailable();
        return await findProductImageClient(query, skip);
      }
      if (!res.ok) {
        return await findProductImageClient(query, skip);
      }
      const data = (await res.json()) as {
        url?: string | null;
        matchedName?: string;
        totalMatches?: number;
        currentIndex?: number;
      };
      if (data?.url) return data;
      return await findProductImageClient(query, skip);
    } catch {
      if (signal.aborted) return null;
      return await findProductImageClient(query, skip);
    }
  };

  const handleFindRealProductPhoto = async (
    rawName: string,
    options?: { skip?: number; forceOnline?: boolean; category?: ProductCategory }
  ) => {
    const cleanName = rawName.trim();
    if (cleanName.length < 2) return;

    // Cancel any previous in-flight lookup so stale requests don't slow down the backend
    lookupAbortRef.current?.abort();
    const controller = new AbortController();
    lookupAbortRef.current = controller;
    const seq = ++lookupSeqRef.current;
    const skip = options?.skip ?? 0;

    const currentSource = newImageSourceRef.current;
    const skipPhotoSearch =
      !options?.forceOnline && (currentSource === 'upload' || currentSource === 'preset');

    setGeneratingNewImage(!skipPhotoSearch);
    setNewImageError(null);

    try {
      // Reuse already-translated metadata when pressing "Next Photo" for instant switching
      const reuseExistingTrans =
        Boolean(options?.forceOnline) &&
        translatedNames &&
        (lang === 'kn'
          ? translatedNames.nameKn === cleanName
          : translatedNames.nameEn === cleanName);

      if (!reuseExistingTrans) setTranslatingName(true);

      const idToken = (await auth.currentUser?.getIdToken()) ?? null;
      if (seq !== lookupSeqRef.current || controller.signal.aborted) return;

      // Instant 0ms local library check for English names before hitting the network
      let earlyLibraryMatch: string | null = null;
      if (lang === 'en' && skip === 0 && !options?.forceOnline && !skipPhotoSearch) {
        earlyLibraryMatch = findMatchingLibraryImage(cleanName);
        if (earlyLibraryMatch) {
          setNewImage(earlyLibraryMatch);
          setNewImageSource('library');
          setPhotoSkipIndex(0);
          setPhotoTotalMatches(0);
          setNewImageStatus('Matched product photo.');
          setGeneratingNewImage(false);
        }
      }

      // For English input, start product photo lookup IN PARALLEL with translation/category classification
      const shouldPrefetchEnglishPhoto =
        lang === 'en' && !skipPhotoSearch && !earlyLibraryMatch;
      const earlyPhotoPromise = shouldPrefetchEnglishPhoto
        ? fetchOnlineProductPhoto(
            cleanName,
            options?.category ?? newCategory,
            skip,
            idToken,
            controller.signal
          )
        : null;

      // Show English product photo immediately as soon as it arrives (without waiting for translation)
      let earlyPhotoShown = false;
      if (earlyPhotoPromise) {
        void earlyPhotoPromise.then((data) => {
          if (seq !== lookupSeqRef.current || controller.signal.aborted) return;
          if (data?.url) {
            earlyPhotoShown = true;
            newImageSourceRef.current = 'photo';
            setNewImage(data.url);
            setNewImageSource('photo');
            setPhotoTotalMatches(data.totalMatches ?? 1);
            setPhotoSkipIndex(data.currentIndex ?? skip);
            setNewImageStatus(data.matchedName ? `Matched: ${data.matchedName}` : 'Photo matched.');
            setGeneratingNewImage(false);
          }
        });
      }

      const trans = reuseExistingTrans
        ? { ...translatedNames!, translated: true }
        : await requestProductTranslation(cleanName, lang, idToken, controller.signal);
      if (seq !== lookupSeqRef.current || controller.signal.aborted) return;

      setTranslatedNames({
        nameEn: trans.nameEn,
        nameKn: trans.nameKn,
        nameHi: trans.nameHi,
        searchQuery: trans.searchQuery,
        category: trans.category,
        categoryKn: trans.categoryKn,
        categoryHi: trans.categoryHi,
        categoryImageQuery: trans.categoryImageQuery,
        isNewCategory: trans.isNewCategory,
      });

      // Automatically select existing OR newly created category (unless manually picked for this product)
      let effectiveCat: ProductCategory = options?.category ?? newCategory;
      let isNewCat = false;
      if (trans.category && !userPickedCategoryRef.current) {
        effectiveCat = trans.category;
        isNewCat = Boolean(trans.isNewCategory);
        setNewCategory(effectiveCat);
        setNewCategoryIsCustom(isNewCat);
        setAutoCategoryApplied(true);
      } else if (trans.category && userPickedCategoryRef.current) {
        isNewCat = !CATEGORIES.some(
          (c) => c.id.toLowerCase() === String(effectiveCat).toLowerCase()
        ) && !customCategories.some(
          (c) => c.nameEn.toLowerCase() === String(effectiveCat).toLowerCase()
        );
      }
      setTranslatingName(false);

      // Start fetching a clean real Category Image in parallel if this is a new category
      let catImgPromise: Promise<string | null> = Promise.resolve(null);
      if (isNewCat && effectiveCat) {
        setGeneratingCategoryImage(true);
        catImgPromise = requestCategoryImage(
          String(effectiveCat),
          trans.categoryImageQuery,
          idToken,
          controller.signal
        ).then((imgUrl) => {
          if (seq === lookupSeqRef.current && !controller.signal.aborted) {
            setNewCategoryImage(imgUrl || '');
            setGeneratingCategoryImage(false);
          }
          return imgUrl;
        });
      } else {
        setGeneratingCategoryImage(false);
        setNewCategoryImage(
          findCategoryPhotoFallback(effectiveCat, customCategories)
        );
      }

      if (skipPhotoSearch) {
        await catImgPromise;
        return;
      }

      // If we already found a bundled library match earlier, just wait for category photo
      if (earlyLibraryMatch) {
        const resolvedCatImg = await catImgPromise;
        if (seq === lookupSeqRef.current && isNewCat && !resolvedCatImg) {
          setNewCategoryImage(earlyLibraryMatch);
        }
        return;
      }

      // Check bundled studio library match against translated English name (for Kannada/Hindi input)
      if (skip === 0 && !options?.forceOnline) {
        const matchedLib =
          findMatchingLibraryImage(trans.searchQuery) ||
          findMatchingLibraryImage(trans.nameEn) ||
          findMatchingLibraryImage(cleanName);
        if (matchedLib) {
          setNewImage(matchedLib);
          setNewImageSource('library');
          setPhotoSkipIndex(0);
          setPhotoTotalMatches(0);
          setNewImageStatus('Matched product photo.');
          setGeneratingNewImage(false);
          const resolvedCatImg = await catImgPromise;
          if (seq === lookupSeqRef.current && isNewCat && !resolvedCatImg) {
            setNewCategoryImage(matchedLib);
          }
          return;
        }
      }

      // Await the prefetched English photo OR fetch now (for Kannada/Hindi or refined query)
      let photoData = earlyPhotoPromise ? await earlyPhotoPromise : null;
      if (seq !== lookupSeqRef.current || controller.signal.aborted) return;

      if (!photoData?.url && !earlyPhotoShown) {
        const refinedQuery = (trans.searchQuery || trans.nameEn || cleanName).trim();
        const shouldRefetch =
          !earlyPhotoPromise ||
          refinedQuery.toLowerCase() !== cleanName.toLowerCase();
        if (shouldRefetch) {
          photoData = await fetchOnlineProductPhoto(
            refinedQuery,
            effectiveCat,
            skip,
            idToken,
            controller.signal
          );
          if (seq !== lookupSeqRef.current || controller.signal.aborted) return;
        }
      }

      if (photoData?.url) {
        if (!earlyPhotoShown) {
          setNewImage(photoData.url);
          setNewImageSource('photo');
          setPhotoTotalMatches(photoData.totalMatches ?? 1);
          setPhotoSkipIndex(photoData.currentIndex ?? skip);
          setNewImageStatus(
            photoData.matchedName ? `Matched: ${photoData.matchedName}` : 'Photo matched.'
          );
          setGeneratingNewImage(false);
        }
        const resolvedCatImg = await catImgPromise;
        if (seq === lookupSeqRef.current && isNewCat && !resolvedCatImg) {
          setNewCategoryImage(photoData.url);
        }
        return;
      }

      // Fallback to real category photo
      const resolvedCatImg = await catImgPromise;
      if (seq !== lookupSeqRef.current || controller.signal.aborted) return;
      const fallbackImg =
        resolvedCatImg || findCategoryPhotoFallback(effectiveCat, customCategories);
      setNewImage(fallbackImg);
      setNewImageSource('category');
      setPhotoTotalMatches(0);
      setPhotoSkipIndex(0);
      setNewImageStatus(
        isNewCat && resolvedCatImg
          ? `Category photo ready for "${effectiveCat}".`
          : 'Using category photo.'
      );
    } catch {
      if (seq !== lookupSeqRef.current || controller.signal.aborted) return;
      setNewImage(findCategoryPhotoFallback(options?.category ?? newCategory, customCategories));
      setNewImageSource('category');
      setNewImageStatus('Using category photo.');
    } finally {
      if (seq === lookupSeqRef.current) {
        setTranslatingName(false);
        setGeneratingNewImage(false);
        setGeneratingCategoryImage(false);
      }
    }
  };

  const handleSubmitNewProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    const priceNum = parseFloat(newPrice);
    const cleanInput = newProductName.trim();

    if (!cleanInput || Number.isNaN(priceNum) || priceNum <= 0) {
      setFormError('Please enter a valid product name and selling price.');
      return;
    }

    const stockBaseQty = Math.max(
      0,
      displayValueToBaseQty(parseFloat(newStockDisplay || '0') || 0, newSellingUnit)
    );
    const minAlertBaseQty = Math.max(
      0,
      displayValueToBaseQty(parseFloat(newMinAlertDisplay || '0') || 0, newSellingUnit)
    );
    const priceUnitBaseQty = Math.max(
      1,
      displayValueToBaseQty(parseFloat(newPriceBasis || '1') || 1, newSellingUnit)
    );
    const minOrderBaseQty = Math.max(
      1,
      displayValueToBaseQty(parseFloat(newMinOrder || '1') || 1, newSellingUnit)
    );
    const stepBaseQty = Math.max(
      1,
      displayValueToBaseQty(parseFloat(newStepQty || '1') || 1, newSellingUnit)
    );

    setAddingProduct(true);
    setFormError(null);
    try {
      // Ensure we always save English, Kannada, and Hindi names + auto-category
      const activeMatchesSaved =
        translatedNames &&
        (lang === 'kn'
          ? translatedNames.nameKn === cleanInput
          : translatedNames.nameEn === cleanInput);

      const finalNames = activeMatchesSaved
        ? translatedNames!
        : await requestProductTranslation(cleanInput, lang);

      const finalCategory: ProductCategory =
        !userPickedCategoryRef.current && finalNames.category
          ? finalNames.category
          : newCategory;

      const isKnownBuiltIn = CATEGORIES.some(
        (c) => c.id.toLowerCase() === String(finalCategory).toLowerCase()
      );
      const isKnownCustom = customCategories.some(
        (c) => c.nameEn.toLowerCase() === String(finalCategory).toLowerCase()
      );
      const isNewCat = !isKnownBuiltIn && !isKnownCustom;

      let finalImageUrl =
        newImage ||
        newCategoryImage ||
        findCategoryPhotoFallback(finalCategory, customCategories);
      if (finalImageUrl.startsWith('data:image/')) {
        finalImageUrl =
          newCategoryImage ||
          findCategoryPhotoFallback(finalCategory, customCategories);
      }

      // Guarantee a real category image for newly created categories in the Customer Portal
      let finalCategoryImage = newCategoryImage;
      if (isNewCat && !finalCategoryImage) {
        finalCategoryImage =
          (await requestCategoryImage(
            String(finalCategory),
            finalNames.categoryImageQuery
          )) || finalImageUrl;
      }

      await onAddNewProduct({
        nameEn: (finalNames.nameEn || cleanInput).trim().slice(0, 120),
        nameKn: (finalNames.nameKn || finalNames.nameEn || cleanInput).trim().slice(0, 120),
        nameHi: (finalNames.nameHi || finalNames.nameEn || cleanInput).trim().slice(0, 120),
        category: finalCategory,
        sellingUnit: newSellingUnit,
        priceUnitBaseQty,
        minOrderBaseQty,
        stepBaseQty,
        stockBaseQty,
        minAlertBaseQty,
        price: priceNum,
        costPrice: null,
        expiryDate: newExpiry.trim() || undefined,
        image: finalImageUrl,
        ...(isNewCat && finalCategoryImage
          ? {
              categoryMeta: {
                nameKn: finalNames.categoryKn || String(finalCategory),
                nameHi: finalNames.categoryHi || String(finalCategory),
                image: finalCategoryImage,
                isNewCategory: true,
              },
            }
          : {}),
      });
      setNewProductName('');
      setTranslatedNames(null);
      setNewPrice('');
      setNewExpiry('');
      setNewCategoryImage('');
      setNewCategoryIsCustom(false);
      setNewImage(findCategoryPhotoFallback(finalCategory, customCategories));
      setNewImageSource('default');
      setPhotoSkipIndex(0);
      setPhotoTotalMatches(0);
      setNewImageStatus(null);
      setNewImageError(null);
      setShowMoreNewOptions(false);
      userPickedCategoryRef.current = false;
      setAutoCategoryApplied(false);
      lastLookupKeyRef.current = '';
      lastProductRootRef.current = '';
      setShowAddForm(false);
    } catch (err) {
      setFormError(
        err instanceof Error && err.message.trim()
          ? err.message
          : 'Could not add product. Please try again.'
      );
    } finally {
      setAddingProduct(false);
    }
  };

  const handleUploadNewProductImage = async (file: File) => {
    if (!file) return;
    if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(file.type.toLowerCase())) {
      setNewImageError('Please select a JPG, PNG, or WEBP image.');
      return;
    }
    if (file.size > 4 * 1024 * 1024) {
      setNewImageError('Image must be 4 MB or smaller.');
      return;
    }
    setUploadingNewImage(true);
    setNewImageError(null);
    setNewImageStatus(null);
    try {
      // Fit cleanly into a pure-white 640x640 studio product card before uploading
      const fittedDataUrl = await fitProductImageToSquareCard(file);
      const idToken = await auth.currentUser?.getIdToken();
      if (!idToken) {
        throw new Error('Please sign in again to upload a product image.');
      }
      if (shouldSkipServerApi()) {
        throw new Error(
          'Custom file upload requires the app server. Use the automatic online product photo finder instead.'
        );
      }
      const res = await fetch(apiUrl('/api/catalog/upload-product-image'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          imageBase64: fittedDataUrl,
          mimeType: file.type === 'image/png' ? 'image/png' : 'image/jpeg',
        }),
      });
      if (isStaticApiResponseUnavailable(res)) {
        markServerApiUnavailable();
        throw new Error(
          'Custom file upload requires the app server. Use the automatic online product photo finder instead.'
        );
      }
      const payload = (await res.json().catch(() => null)) as {
        url?: string;
        error?: string;
      } | null;
      if (!res.ok || !payload?.url) {
        throw new Error(
          payload?.error ||
            'Please upload a clean product photo without hands, screens, or cluttered backgrounds.'
        );
      }
      setNewImage(payload.url);
      setNewImageSource('upload');
      setNewImageStatus('Clean product image verified & fitted to card.');
    } catch (err) {
      setNewImageError(
        err instanceof Error ? err.message : 'Could not upload product image.'
      );
    } finally {
      setUploadingNewImage(false);
    }
  };

  // Switch the typed product name automatically when website language changes
  useEffect(() => {
    const prevLang = prevLangRef.current;
    prevLangRef.current = lang;
    if (!showAddForm || prevLang === lang) return;
    if (!newProductName.trim()) return;
    if (translatedNames) {
      const nextVal =
        lang === 'kn'
          ? translatedNames.nameKn
          : translatedNames.nameEn;
      if (nextVal) {
        lastLookupKeyRef.current = `${lang}|${nextVal.trim()}`;
        setNewProductName(nextVal);
      }
    }
  }, [lang, showAddForm, newProductName, translatedNames]);

  // Auto-translate product name, auto-select/create category, & fetch clean real photo(s) as the owner types
  useEffect(() => {
    if (!showAddForm) {
      lookupAbortRef.current?.abort();
      return;
    }
    const trimmed = newProductName.trim();
    if (trimmed.length < 3) return;
    const key = `${lang}|${trimmed}`;
    if (lastLookupKeyRef.current === key) return;

    const timer = setTimeout(() => {
      lastLookupKeyRef.current = key;
      void handleFindRealProductPhoto(trimmed, { skip: 0 });
    }, 300);
    return () => clearTimeout(timer);
  }, [showAddForm, lang, newProductName]);

  // Keep fallback category photo synced if category changes before an exact photo is chosen
  useEffect(() => {
    if (!showAddForm) return;
    if (newImageSource === 'default' || newImageSource === 'category') {
      setNewImage(
        newCategoryImage ||
          findCategoryPhotoFallback(newCategory, customCategories)
      );
    }
  }, [showAddForm, newCategory, newCategoryImage, newImageSource, customCategories]);

  return (
    <div className="space-y-4">
      {/* Removed from Website Banner (Owner Catalogue Only) */}
      {removedFromWebsite && onToggleShopWebsiteVisibility && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#F0CFC2] bg-[#FDF0EB] px-4 py-3 text-xs">
          <div className="flex items-center gap-2.5 text-[#8E3519]">
            <EyeOff className="h-4 w-4 shrink-0 text-[#B84A27]" />
            <span>
              <strong>Shop removed from website:</strong> {ownedStore.nameEn} is currently hidden from customers and cannot receive new orders. Your catalogue and order history are preserved.
            </span>
          </div>
          <button
            type="button"
            disabled={savingWebsiteVisibility}
            onClick={() => void onToggleShopWebsiteVisibility(false)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#236B48] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#1B5539] disabled:opacity-60 cursor-pointer shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>
              {savingWebsiteVisibility ? 'Restoring...' : 'Restore Shop to Website'}
            </span>
          </button>
        </div>
      )}

      {/* Low-Stock Notification Banner */}
      {(stockAlerts.outOfStock.length > 0 || stockAlerts.lowStock.length > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#EED9B7] bg-[#FEF9EE] px-4 py-3 text-xs">
          <div className="flex items-center gap-2.5 text-[#7A4A06]">
            <AlertTriangle className="h-4 w-4 shrink-0 text-[#B27412]" />
            <span>
              <strong>Low-Stock Notification:</strong>{' '}
              {stockAlerts.outOfStock.length} out of stock and{' '}
              {stockAlerts.lowStock.length} low stock items at {ownedStore.nameEn}.
            </span>
          </div>
          <div className="flex items-center gap-2">
            {stockAlerts.outOfStock.length > 0 && (
              <button
                type="button"
                onClick={() => setStockFilter('out')}
                className="rounded-lg border border-[#F0CFC2] bg-[#FDF0EB] px-2.5 py-1 text-[11px] font-semibold text-[#B84A27] cursor-pointer"
              >
                Show Out of Stock ({stockAlerts.outOfStock.length})
              </button>
            )}
            {stockAlerts.lowStock.length > 0 && (
              <button
                type="button"
                onClick={() => setStockFilter('low')}
                className="rounded-lg border border-[#EED9B7] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#8E5B0C] cursor-pointer"
              >
                Show Low Stock ({stockAlerts.lowStock.length})
              </button>
            )}
          </div>
        </div>
      )}

      {formError && (
        <div className="flex items-center justify-between rounded-xl border border-[#F2D4C8] bg-[#FDF0EB] px-4 py-2.5 text-xs text-[#8E3519]">
          <span>{formError}</span>
          <button
            type="button"
            onClick={() => setFormError(null)}
            className="text-[#B84A27]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Top Toolbar: Search, Filters, Add Product */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <div className="relative min-w-[210px] flex-1 max-w-sm">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#7A7E77]" />
            <input
              type="text"
              value={stockSearch}
              onChange={(e) => setStockSearch(e.target.value)}
              placeholder="Search products or brands (EN / ಕನ್ನಡ / हिन्दी)..."
              className="w-full rounded-xl border border-[#E5DFD3] bg-white py-2 pl-9 pr-3 text-xs text-[#1F241F] focus:border-[#236B48] focus:outline-none"
            />
          </div>

          <select
            value={categoryFilter}
            onChange={(e) =>
              setCategoryFilter(e.target.value as 'All' | ProductCategory)
            }
            aria-label="Filter by category"
            className="rounded-xl border border-[#E5DFD3] bg-white px-3 py-2 text-xs text-[#1F241F] focus:border-[#236B48] focus:outline-none"
          >
            {categoryOptions.map((c) => (
              <option key={c.id} value={c.id}>
                {c.labelEn}
              </option>
            ))}
          </select>

          <div className="inline-flex flex-wrap rounded-xl border border-[#E5DFD3] bg-[#F8F5EE] p-0.5 text-[11px] font-semibold">
            {(
              [
                ['all', `All (${counts.all})`],
                ['in', `In Stock (${counts.inStock})`],
                ['low', `Low Stock (${counts.low})`],
                ['out', `Out of Stock (${counts.out})`],
                ...(counts.review > 0
                  ? ([['review', `Needs Review (${counts.review})`]] as const)
                  : []),
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setStockFilter(val)}
                className={`rounded-lg px-2.5 py-1.5 transition-all whitespace-nowrap cursor-pointer tabular-nums ${
                  stockFilter === val
                    ? val === 'review'
                      ? 'bg-[#FEF5E2] text-[#8E5B0C] shadow-2xs'
                      : 'bg-white text-[#1F241F] shadow-2xs'
                    : 'text-[#646962] hover:text-[#1F241F]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {deletedBaseProducts.length > 0 && (
            <button
              type="button"
              onClick={() => setShowDeletedPanel((p) => !p)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#E5DFD3] bg-white px-3 py-2 text-xs font-semibold text-[#4D524C] hover:bg-[#F8F5EE] whitespace-nowrap cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Removed ({deletedBaseProducts.length})</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowPdfPanel((prev) => !prev)}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#C5DEC9] bg-[#EAF5EE] px-3.5 py-2 text-xs font-semibold text-[#1E5C3E] transition-colors hover:bg-[#DCF0E3] whitespace-nowrap cursor-pointer"
          >
            <FileUp className="h-3.5 w-3.5" />
            <span>{showPdfPanel ? 'Hide PDF Importer' : 'Upload Catalog PDF'}</span>
          </button>
          <button
            type="button"
            onClick={() => setShowAddForm((prev) => !prev)}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#236B48] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1B5539] whitespace-nowrap cursor-pointer"
          >
            <PackagePlus className="h-4 w-4" />
            <span>{showAddForm ? 'Close Form' : 'Add Product'}</span>
          </button>
        </div>
      </div>

      {/* Automated PDF Catalog Extraction & AI Classification Panel */}
      {showPdfPanel && (
        <div className="rounded-2xl border border-[#C5DEC9] bg-white p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#EAF5EE] text-[#236B48]">
                <Sparkles className="h-5 w-5" />
              </span>
              <div>
                <h4 className="font-display text-base font-semibold text-[#1F241F]">
                  Auto-Extract Products from Grocery PDF
                </h4>
                <p className="mt-0.5 text-xs text-[#5F645E]">
                  Upload any product brochure or brand PDF (up to 20 MB). Individual product photos are split into JPGs, classified by AI into grocery categories, deduplicated, and synced live to your Shop Portal.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowPdfPanel(false)}
              className="text-[#666B64] hover:text-[#1F241F]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <input
            ref={pdfInputRef}
            type="file"
            accept="application/pdf,.pdf"
            disabled={pdfProcessing}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleProcessCatalogPdf(file);
            }}
            className="hidden"
          />

          <div className="flex flex-col gap-3 rounded-xl border border-dashed border-[#B7D6C2] bg-[#F7FBF8] p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="text-xs text-[#3C4A40]">
              {pdfProcessing ? (
                <div className="flex items-center gap-2 font-semibold text-[#1E5C3E]">
                  <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                  <span>{pdfStageText || 'Processing catalog PDF...'}</span>
                </div>
              ) : (
                <div>
                  <p className="font-semibold text-[#1F241F]">
                    Choose a grocery catalog PDF to extract & list products automatically
                  </p>
                  <p className="mt-0.5 text-[11px] text-[#5F645E]">
                    Supports single-product and multi-product collage pages · JPG extraction · Duplicate protection
                  </p>
                </div>
              )}
            </div>

            <button
              type="button"
              disabled={pdfProcessing}
              onClick={() => pdfInputRef.current?.click()}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#236B48] px-4 py-2.5 text-xs font-semibold text-white hover:bg-[#1B5539] disabled:opacity-60 whitespace-nowrap cursor-pointer shrink-0"
            >
              {pdfProcessing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Processing PDF...</span>
                </>
              ) : (
                <>
                  <FileUp className="h-3.5 w-3.5" />
                  <span>Select PDF File</span>
                </>
              )}
            </button>
          </div>

          {pdfError && (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-[#F2D4C8] bg-[#FDF0EB] px-3.5 py-2.5 text-xs text-[#8E3519]">
              <span>{pdfError}</span>
              <button
                type="button"
                onClick={() => setPdfError(null)}
                className="text-[#B84A27]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {pdfReport && (
            <div className="rounded-xl border border-[#CEE6D7] bg-[#F4FAF6] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 text-[#236B48]" />
                  <span className="text-xs font-semibold text-[#1F241F]">
                    Processed “{pdfReport.fileName}” ({pdfReport.totalPages} page{pdfReport.totalPages === 1 ? '' : 's'})
                  </span>
                </div>
                {(pdfReport.summary.needsReviewCount > 0 ||
                  pdfReport.summary.unpricedCount > 0) && (
                  <button
                    type="button"
                    onClick={() => {
                      setStockFilter('review');
                      setCategoryFilter('All');
                    }}
                    className="rounded-lg border border-[#EED9B7] bg-[#FEF5E2] px-3 py-1 text-[11px] font-semibold text-[#8E5B0C] hover:bg-[#FDEBC8] cursor-pointer"
                  >
                    Review Flagged / Unpriced Items ({counts.review})
                  </button>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 text-xs">
                <div className="rounded-lg border border-[#DCEAE1] bg-white px-3 py-2">
                  <p className="text-[10px] font-medium text-[#5F645E]">Extracted JPGs</p>
                  <p className="mt-0.5 text-sm font-bold text-[#1F241F] tabular-nums">
                    {pdfReport.summary.totalExtracted}
                  </p>
                </div>
                <div className="rounded-lg border border-[#DCEAE1] bg-white px-3 py-2">
                  <p className="text-[10px] font-medium text-[#5F645E]">Added to Shop</p>
                  <p className="mt-0.5 text-sm font-bold text-[#236B48] tabular-nums">
                    {pdfReport.summary.addedCount}
                  </p>
                </div>
                <div className="rounded-lg border border-[#DCEAE1] bg-white px-3 py-2">
                  <p className="text-[10px] font-medium text-[#5F645E]">Duplicates Skipped</p>
                  <p className="mt-0.5 text-sm font-bold text-[#464B45] tabular-nums">
                    {pdfReport.summary.skippedDuplicateCount}
                  </p>
                </div>
                <div className="rounded-lg border border-[#DCEAE1] bg-white px-3 py-2">
                  <p className="text-[10px] font-medium text-[#5F645E]">Flagged / Unpriced</p>
                  <p className="mt-0.5 text-sm font-bold text-[#8E5B0C] tabular-nums">
                    {Math.max(
                      pdfReport.summary.needsReviewCount,
                      pdfReport.summary.unpricedCount
                    )}
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Restore Removed Default Products Panel */}
      {showDeletedPanel && deletedBaseProducts.length > 0 && (
        <div className="rounded-2xl border border-[#E5DFD3] bg-white p-4">
          <div className="mb-2.5 flex items-center justify-between">
            <h4 className="text-xs font-semibold text-[#1F241F]">
              Removed Catalog Items for {ownedStore.nameEn}
            </h4>
            <button
              type="button"
              onClick={() => setShowDeletedPanel(false)}
              className="text-[#666B64] hover:text-[#1F241F]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            {deletedBaseProducts.map((p) => (
              <button
                key={p.id}
                type="button"
                disabled={restoringId === p.id}
                onClick={async () => {
                  setRestoringId(p.id);
                  try {
                    await onRestoreDeletedProduct(p.id);
                  } finally {
                    setRestoringId(null);
                  }
                }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCEAE1] bg-[#F4FAF6] px-3 py-1.5 text-xs font-medium text-[#1E5C3E] hover:bg-[#E6F4EC] cursor-pointer"
              >
                <RotateCcw className="h-3 w-3" />
                <span>
                  {restoringId === p.id ? 'Restoring...' : `Restore ${p.nameEn}`}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Add New Product Form (Simple, Active Language Only, Real Original Photo) */}
      {showAddForm && (
        <form
          onSubmit={handleSubmitNewProduct}
          className="rounded-2xl border border-[#C5DEC9] bg-white p-5 space-y-4"
        >
          <div className="flex items-center justify-between">
            <div>
              <h4 className="font-display text-base font-semibold text-[#1F241F]">
                Add New Product to {ownedStore.nameEn}
              </h4>
              <p className="mt-0.5 text-[11px] text-[#5F645E]">
                Enter the product name in {getLanguageDisplayMeta(lang).nativeLabel} — it converts automatically when switching languages.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              className="text-[#666B64] hover:text-[#1F241F] cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
            {/* Single active-language Product Name input */}
            <div className="sm:col-span-6">
              <label className="mb-1 flex items-center justify-between text-[11px] font-medium text-[#5F645E]">
                <span>Product Name ({getLanguageDisplayMeta(lang).nativeLabel}) *</span>
                {translatingName && (
                  <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-[#236B48]">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Auto-translating...
                  </span>
                )}
              </label>
              <input
                type="text"
                required
                value={newProductName}
                onChange={(e) => {
                  const val = e.target.value;
                  const nextRoot = val.trim().toLowerCase().split(/\s+/)[0] || '';
                  if (
                    val.trim().length < 2 ||
                    (lastProductRootRef.current &&
                      nextRoot &&
                      !nextRoot.startsWith(lastProductRootRef.current.slice(0, 3)) &&
                      !lastProductRootRef.current.startsWith(nextRoot.slice(0, 3)))
                  ) {
                    userPickedCategoryRef.current = false;
                    setAutoCategoryApplied(false);
                    setNewCategoryIsCustom(false);
                    setNewCategoryImage('');
                  }
                  if (nextRoot.length >= 2) {
                    lastProductRootRef.current = nextRoot;
                  }
                  setNewProductName(val);
                }}
                placeholder={getLanguageDisplayMeta(lang).placeholder}
                className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-3 py-2.5 text-xs font-medium text-[#1F241F] focus:border-[#236B48] focus:outline-none"
              />
              {translatedNames && newProductName.trim().length >= 2 && (
                <p className="mt-1 truncate text-[10px] text-[#666B64]">
                  Auto-saved in English · ಕನ್ನಡ · हिन्दी ({translatedNames.nameEn} / {translatedNames.nameKn} / {translatedNames.nameHi})
                </p>
              )}
            </div>

            <div className="sm:col-span-4">
              <label className="mb-1 flex items-center justify-between text-[11px] font-medium text-[#5F645E]">
                <span>Category *</span>
                {autoCategoryApplied && (
                  <span className="text-[10px] font-semibold text-[#236B48]">
                    {newCategoryIsCustom ? 'New category created' : 'Auto-selected'}
                  </span>
                )}
              </label>
              <select
                value={newCategory}
                onChange={(e) => {
                  const picked = e.target.value as ProductCategory;
                  userPickedCategoryRef.current = true;
                  setAutoCategoryApplied(false);
                  setNewCategory(picked);
                  const isBuiltIn = CATEGORIES.some((c) => c.id === picked);
                  const isSavedCustom = customCategories.some((c) => c.nameEn === picked);
                  setNewCategoryIsCustom(!isBuiltIn && !isSavedCustom);
                  setNewCategoryImage(
                    findCategoryPhotoFallback(picked, customCategories)
                  );
                }}
                className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-3 py-2.5 text-xs text-[#1F241F] focus:border-[#236B48] focus:outline-none"
              >
                {categoryOptions
                  .filter(
                    (c) =>
                      c.id !== 'All' &&
                      c.id !== 'Needs Classification' &&
                      c.id !== 'Needs Review'
                  )
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {lang === 'kn' ? c.labelKn : c.labelEn}
                      {c.isNew ? ' (New)' : ''}
                    </option>
                  ))}
              </select>
            </div>

            <div className="sm:col-span-2">
              <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                Unit *
              </label>
              <select
                value={newSellingUnit}
                onChange={(e) =>
                  handleNewUnitChange(e.target.value as SellingUnit)
                }
                className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-2.5 py-2.5 text-xs font-semibold text-[#1F241F] focus:border-[#236B48] focus:outline-none"
              >
                {SELLING_UNIT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                Sell Price ₹ (per {newPriceBasis || 1} {newSellingUnit}) *
              </label>
              <input
                type="number"
                required
                min="1"
                step="0.5"
                value={newPrice}
                onChange={(e) => setNewPrice(e.target.value)}
                placeholder="₹"
                className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-3 py-2 text-xs tabular-nums focus:border-[#236B48] focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                Stock Qty ({newSellingUnit}) *
              </label>
              <input
                type="number"
                required
                min="0"
                step="any"
                value={newStockDisplay}
                onChange={(e) => setNewStockDisplay(e.target.value)}
                className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-3 py-2 text-xs tabular-nums focus:border-[#236B48] focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                Low Stock Alert ({newSellingUnit})
              </label>
              <input
                type="number"
                min="0"
                step="any"
                value={newMinAlertDisplay}
                onChange={(e) => setNewMinAlertDisplay(e.target.value)}
                className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-3 py-2 text-xs tabular-nums focus:border-[#236B48] focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                Expiry Date
              </label>
              <input
                type="date"
                value={newExpiry}
                onChange={(e) => setNewExpiry(e.target.value)}
                className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-3 py-2 text-xs focus:border-[#236B48] focus:outline-none"
              />
            </div>
          </div>

          {/* Collapsible optional unit rules */}
          <div>
            <button
              type="button"
              onClick={() => setShowMoreNewOptions((prev) => !prev)}
              className="text-[11px] font-semibold text-[#236B48] hover:underline cursor-pointer"
            >
              {showMoreNewOptions
                ? 'Hide extra details'
                : '+ More details (price basis, min order, step)'}
            </button>
            {showMoreNewOptions && (
              <div className="mt-2.5 grid grid-cols-1 gap-3 sm:grid-cols-3 rounded-xl border border-[#ECE7DC] bg-[#FCFBF7] p-3">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                    Price Basis ({newSellingUnit})
                  </label>
                  <input
                    type="number"
                    min="0.1"
                    step="any"
                    value={newPriceBasis}
                    onChange={(e) => setNewPriceBasis(e.target.value)}
                    className="w-full rounded-xl border border-[#E5DFD3] bg-white px-2.5 py-2 text-xs tabular-nums"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                    Min Order ({newSellingUnit})
                  </label>
                  <input
                    type="number"
                    min="0.1"
                    step="any"
                    value={newMinOrder}
                    onChange={(e) => setNewMinOrder(e.target.value)}
                    className="w-full rounded-xl border border-[#E5DFD3] bg-white px-2.5 py-2 text-xs tabular-nums"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                    Step ({newSellingUnit})
                  </label>
                  <input
                    type="number"
                    min="0.1"
                    step="any"
                    value={newStepQty}
                    onChange={(e) => setNewStepQty(e.target.value)}
                    className="w-full rounded-xl border border-[#E5DFD3] bg-white px-2.5 py-2 text-xs tabular-nums"
                  />
                </div>
              </div>
            )}
          </div>

          {/* Product Photo & Auto-Created Category Photo Preview */}
          <div className="rounded-2xl border border-[#ECE7DC] bg-[#FCFBF7] p-3.5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-3.5 min-w-0">
                <div className="relative flex h-28 w-28 shrink-0 items-center justify-center overflow-hidden rounded-2xl border border-[#E5DFD3] bg-white p-1.5 shadow-2xs">
                  {generatingNewImage || uploadingNewImage ? (
                    <Loader2 className="h-6 w-6 animate-spin text-[#236B48]" />
                  ) : (
                    <ProductImage
                      src={newImage}
                      alt={newProductName || 'New product preview'}
                      fallbackIconClassName="h-6 w-6 text-[#9EA29A]"
                    />
                  )}
                </div>
                {newCategoryIsCustom && (
                  <div className="flex flex-col items-center gap-1 shrink-0">
                    <div className="relative flex h-20 w-20 items-center justify-center overflow-hidden rounded-xl border border-[#CEE6D7] bg-white p-1.5 shadow-2xs">
                      {generatingCategoryImage ? (
                        <Loader2 className="h-5 w-5 animate-spin text-[#236B48]" />
                      ) : (
                        <ProductImage
                          src={newCategoryImage || newImage}
                          alt={String(newCategory)}
                          fallbackIconClassName="h-5 w-5 text-[#9EA29A]"
                        />
                      )}
                    </div>
                    <span className="max-w-[88px] truncate text-[10px] font-semibold text-[#236B48]">
                      {String(newCategory)}
                    </span>
                  </div>
                )}
                <div className="min-w-0">
                  <label className="block text-xs font-semibold text-[#1F241F]">
                    {newCategoryIsCustom
                      ? 'Product & New Category Photos'
                      : 'Product Photo'}
                  </label>
                  {newImageStatus && !newImageError && (
                    <p className="mt-1 text-[11px] font-medium text-[#236B48]">
                      {newImageStatus}
                    </p>
                  )}
                  {newImageError && (
                    <p className="mt-1 text-[11px] font-medium text-[#B84A27]">
                      {newImageError}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <input
                  ref={newProductImageInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void handleUploadNewProductImage(f);
                  }}
                />
                <button
                  type="button"
                  disabled={generatingNewImage || uploadingNewImage || newProductName.trim().length < 2}
                  onClick={() =>
                    void handleFindRealProductPhoto(newProductName, {
                      skip:
                        newImageSource === 'photo' && photoTotalMatches > 1
                          ? photoSkipIndex + 1
                          : newImageSource === 'library'
                            ? 0
                            : photoSkipIndex + 1,
                      forceOnline: true,
                      category: newCategory,
                    })
                  }
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[#C5DEC9] bg-[#EAF5EE] px-3 py-2 text-[11px] font-semibold text-[#1E5C3E] hover:bg-[#DCF0E3] disabled:opacity-50 cursor-pointer"
                >
                  {generatingNewImage ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {newImageSource === 'photo' || newImageSource === 'library'
                      ? 'Next Photo'
                      : 'Find Photo'}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={uploadingNewImage || generatingNewImage}
                  onClick={() => newProductImageInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[#DFD8C8] bg-white px-3 py-2 text-[11px] font-semibold text-[#1F241F] hover:border-[#236B48] hover:text-[#236B48] disabled:opacity-50 cursor-pointer"
                >
                  {uploadingNewImage ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Upload className="h-3.5 w-3.5" />
                  )}
                  <span>Upload Image</span>
                </button>
                <div className="inline-flex items-center gap-1.5">
                  <ImagePlus className="h-3.5 w-3.5 text-[#7A7E77]" />
                  <select
                    aria-label="Choose preset product image"
                    value={IMAGE_CHOICES.some((i) => i.path === newImage) ? newImage : ''}
                    onChange={(e) => {
                      if (e.target.value) {
                        setNewImage(e.target.value);
                        setNewImageSource('preset');
                        setNewImageError(null);
                        setNewImageStatus('Preset gallery image selected.');
                      }
                    }}
                    className="max-w-[140px] rounded-xl border border-[#E5DFD3] bg-white px-2.5 py-2 text-[11px] text-[#1F241F]"
                  >
                    <option value="">Or gallery...</option>
                    {IMAGE_CHOICES.map((img) => (
                      <option key={img.path} value={img.path}>
                        {img.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              className="rounded-xl border border-[#E5DFD3] bg-[#F8F5EE] px-4 py-2 text-xs font-semibold text-[#4D524C] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={addingProduct || uploadingNewImage}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#236B48] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1B5539] disabled:opacity-60 cursor-pointer"
            >
              <Check className="h-3.5 w-3.5" />
              <span>{addingProduct ? 'Saving...' : 'Add to Inventory'}</span>
            </button>
          </div>
        </form>
      )}

      {/* Inventory Table */}
      <div className="overflow-x-auto rounded-2xl border border-[#ECE7DC] bg-white">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-[#ECE7DC] bg-[#F8F5EE] text-[11px] font-semibold text-[#5F645E]">
            <tr>
              <th className="px-4 py-3">Product</th>
              <th className="px-2.5 py-3">Stock Quantity</th>
              <th className="px-2.5 py-3">Sell ₹</th>
              <th className="px-2.5 py-3">Cost ₹</th>
              <th className="px-2.5 py-3">Min Alert</th>
              <th className="px-2.5 py-3">Status</th>
              <th className="px-4 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#F3EFE6]">
            {filteredStockProducts.length === 0 ? (
              <tr>
                <td
                  colSpan={7}
                  className="px-4 py-10 text-center text-xs text-[#6B7069]"
                >
                  No products match your search or stock filter.
                </td>
              </tr>
            ) : (
              filteredStockProducts.map((product) => {
                const vals = getRowValues(product);
                const isDirty = Boolean(drafts[product.id]);
                const saving = savingId === product.id;
                const stockBase = displayValueToBaseQty(
                  parseFloat(vals.stockDisplay || '0') || 0,
                  vals.sellingUnit
                );
                const minAlertBase = displayValueToBaseQty(
                  parseFloat(vals.minAlertDisplay || '0') || 0,
                  vals.sellingUnit
                );
                const health = getStockHealthStatus(
                  stockBase,
                  minAlertBase,
                  vals.available
                );
                const previewCfg = {
                  sellingUnit: vals.sellingUnit,
                  baseUnit: getBaseUnitForSellingUnit(vals.sellingUnit),
                  priceUnitBaseQty: Math.max(
                    1,
                    displayValueToBaseQty(
                      parseFloat(vals.priceUnitDisplay) || 1,
                      vals.sellingUnit
                    )
                  ),
                  minOrderBaseQty: Math.max(
                    1,
                    displayValueToBaseQty(
                      parseFloat(vals.minOrderDisplay) || 1,
                      vals.sellingUnit
                    )
                  ),
                  stepBaseQty: Math.max(
                    1,
                    displayValueToBaseQty(
                      parseFloat(vals.stepDisplay) || 1,
                      vals.sellingUnit
                    )
                  ),
                };

                return (
                  <tr
                    key={product.id}
                    className="transition-colors hover:bg-[#FCFBF7]"
                  >
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-2.5">
                        <div className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-[#F0EBE1] bg-white p-1">
                          <ProductImage
                            src={product.image}
                            alt={product.nameEn}
                            fallbackIconClassName="h-4 w-4 text-[#9EA29A]"
                          />
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="font-semibold text-[#1F241F] leading-snug">
                              {getProductDisplayName(product, lang)}
                            </p>
                            {(product.needsReview || product.needsManualVerification) && (
                              <span className="rounded bg-[#FEF5E2] border border-[#EED9B7] px-1.5 py-0.5 text-[10px] font-semibold text-[#8E5B0C]">
                                Needs Review
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-[#666B64]">
                            {[
                              product.brandName?.trim() || '',
                              product.category,
                              product.packageSize?.trim() || '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}{' '}
                            ·{' '}
                            {(parseFloat(vals.price) || product.price) <= 0
                              ? 'Price unavailable (set ₹ to list)'
                              : formatPricePerUnit(
                                  parseFloat(vals.price) || product.price,
                                  previewCfg
                                )}
                          </p>
                        </div>
                      </div>
                    </td>

                    <td className="px-2.5 py-2.5">
                      <div className="flex items-center gap-1.5">
                        <input
                          type="number"
                          min="0"
                          step="any"
                          value={vals.stockDisplay}
                          onChange={(e) =>
                            updateRowDraft(product, {
                              stockDisplay: e.target.value,
                              available: (parseFloat(e.target.value) || 0) > 0,
                            })
                          }
                          aria-label={`Stock for ${product.nameEn}`}
                          className="w-18 rounded-lg border border-[#E5DFD3] bg-[#FCFBF7] px-2 py-1 text-xs tabular-nums focus:border-[#236B48] focus:outline-none"
                        />
                        <span className="text-[11px] font-medium text-[#5F645E]">
                          {vals.sellingUnit}
                        </span>
                        <button
                          type="button"
                          onClick={() => openArrivalModal(product)}
                          title="Add arriving inventory stock"
                          className="inline-flex items-center gap-0.5 rounded-lg border border-[#C5DEC9] bg-[#EAF5EE] px-2 py-1 text-[10px] font-semibold text-[#1E5C3E] hover:bg-[#dcefe2] whitespace-nowrap cursor-pointer"
                        >
                          <PlusCircle className="h-3 w-3" />
                          <span>Add Stock</span>
                        </button>
                      </div>
                    </td>

                    <td className="px-2.5 py-2.5">
                      <input
                        type="number"
                        min="0"
                        step="0.5"
                        value={vals.price}
                        onChange={(e) =>
                          updateRowDraft(product, { price: e.target.value })
                        }
                        aria-label={`Selling price for ${product.nameEn}`}
                        className="w-18 rounded-lg border border-[#E5DFD3] bg-[#FCFBF7] px-2 py-1 text-xs tabular-nums focus:border-[#236B48] focus:outline-none"
                      />
                    </td>

                    <td className="px-2.5 py-2.5">
                      <input
                        type="number"
                        min="0"
                        step="0.5"
                        value={vals.costPrice}
                        placeholder="₹"
                        onChange={(e) =>
                          updateRowDraft(product, { costPrice: e.target.value })
                        }
                        aria-label={`Cost price for ${product.nameEn}`}
                        className="w-18 rounded-lg border border-[#E5DFD3] bg-[#FCFBF7] px-2 py-1 text-xs tabular-nums focus:border-[#236B48] focus:outline-none"
                      />
                    </td>

                    <td className="px-2.5 py-2.5">
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min="0"
                          step="any"
                          value={vals.minAlertDisplay}
                          onChange={(e) =>
                            updateRowDraft(product, {
                              minAlertDisplay: e.target.value,
                            })
                          }
                          aria-label={`Low stock alert for ${product.nameEn}`}
                          className="w-14 rounded-lg border border-[#E5DFD3] bg-[#FCFBF7] px-1.5 py-1 text-xs tabular-nums focus:border-[#236B48] focus:outline-none"
                        />
                        <span className="text-[10px] text-[#666B64]">
                          {vals.sellingUnit}
                        </span>
                      </div>
                    </td>

                    <td className="px-2.5 py-2.5">
                      <span
                        className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap ${
                          health === 'In Stock'
                            ? 'border-[#C5DEC9] bg-[#EAF5EE] text-[#1E5C3E]'
                            : health === 'Low Stock'
                              ? 'border-[#EED9B7] bg-[#FEF5E2] text-[#8E5B0C]'
                              : 'border-[#F0CFC2] bg-[#FDF0EB] text-[#B84A27]'
                        }`}
                      >
                        {health}
                      </span>
                    </td>

                    <td className="px-4 py-2.5 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleQuickSave(product)}
                          className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                            isDirty
                              ? 'bg-[#236B48] text-white hover:bg-[#1B5539]'
                              : 'border border-[#E5DFD3] bg-[#F8F5EE] text-[#464B45] hover:bg-[#EFEAE0]'
                          }`}
                        >
                          <Save className="h-3 w-3" />
                          <span>{saving ? '...' : 'Save'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditModal(product)}
                          title="Edit product details & unit config"
                          className="rounded-lg border border-[#E5DFD3] bg-white p-1.5 text-[#4D524C] hover:border-[#236B48] hover:text-[#236B48] cursor-pointer"
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteProduct(product)}
                          title="Delete product from this shop"
                          className="rounded-lg border border-[#F0CFC2] bg-[#FDF0EB] p-1.5 text-[#B84A27] hover:bg-[#f9dfd4] cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Receive Stock Arrival Modal */}
      {arrivalProduct && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F241F]/35 p-4 backdrop-blur-[1px]"
          onClick={() => setArrivalProduct(null)}
        >
          <form
            onSubmit={handleConfirmArrival}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-[#ECE7DC] bg-white p-5 space-y-4 shadow-xl"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h4 className="font-display text-base font-semibold text-[#1F241F]">
                  Receive New Stock
                </h4>
                <p className="text-xs text-[#666B64]">
                  Add newly arrived inventory for{' '}
                  <strong>{arrivalProduct.nameEn}</strong>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setArrivalProduct(null)}
                className="text-[#666B64] hover:text-[#1F241F]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {(() => {
              const cfg = resolveUnitConfig(
                arrivalProduct,
                shopInventory[arrivalProduct.id]
              );
              const currBase = resolveStockBaseQty(
                arrivalProduct,
                ownedShopId,
                shopInventory[arrivalProduct.id]
              );
              const addBase = displayValueToBaseQty(
                parseFloat(arrivalQtyDisplay || '0') || 0,
                cfg.sellingUnit
              );
              return (
                <div className="space-y-3">
                  <div className="flex items-center justify-between rounded-xl border border-[#ECE7DC] bg-[#FAF8F3] px-3.5 py-2.5 text-xs tabular-nums">
                    <span className="text-[#5F645E]">Current Stock</span>
                    <span className="font-semibold text-[#1F241F]">
                      {formatBaseQty(currBase, cfg)}
                    </span>
                  </div>

                  <div>
                    <label className="mb-1 block text-xs font-medium text-[#3C413B]">
                      Incoming Quantity to Add ({cfg.sellingUnit})
                    </label>
                    <input
                      type="number"
                      min="0.1"
                      step="any"
                      required
                      autoFocus
                      value={arrivalQtyDisplay}
                      onChange={(e) => setArrivalQtyDisplay(e.target.value)}
                      className="w-full rounded-xl border border-[#E5DFD3] bg-white px-3 py-2 text-sm font-semibold tabular-nums focus:border-[#236B48] focus:outline-none"
                    />
                  </div>

                  <div className="flex items-center justify-between rounded-xl border border-[#C5DEC9] bg-[#EAF5EE] px-3.5 py-2.5 text-xs tabular-nums">
                    <span className="text-[#1E5C3E]">New Stock Total</span>
                    <span className="font-bold text-[#1B4F36]">
                      {formatBaseQty(currBase + Math.max(0, addBase), cfg)}
                    </span>
                  </div>
                </div>
              );
            })()}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setArrivalProduct(null)}
                className="rounded-xl border border-[#E5DFD3] bg-[#F8F5EE] px-4 py-2 text-xs font-semibold text-[#4D524C] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={receivingStock}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#236B48] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1B5539] disabled:opacity-60 cursor-pointer"
              >
                <PlusCircle className="h-3.5 w-3.5" />
                <span>{receivingStock ? 'Updating...' : 'Add to Stock'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Edit Full Product Details Modal */}
      {editModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F241F]/35 p-4 backdrop-blur-[1px]"
          onClick={() => setEditModal(null)}
        >
          <form
            onSubmit={handleSaveEditModal}
            onClick={(e) => e.stopPropagation()}
            className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-[#ECE7DC] bg-white p-5 space-y-4 shadow-xl soft-scroll"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h4 className="font-display text-base font-semibold text-[#1F241F]">
                  Edit Product Details
                </h4>
                <p className="text-xs text-[#666B64]">
                  Changes apply strictly to {ownedStore.nameEn}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditModal(null)}
                className="text-[#666B64] hover:text-[#1F241F]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  English Name *
                </label>
                <input
                  type="text"
                  required
                  value={editModal.nameEn}
                  onChange={(e) =>
                    setEditModal({ ...editModal, nameEn: e.target.value })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Kannada Name
                </label>
                <input
                  type="text"
                  value={editModal.nameKn}
                  onChange={(e) =>
                    setEditModal({ ...editModal, nameKn: e.target.value })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Hindi Name
                </label>
                <input
                  type="text"
                  value={editModal.nameHi}
                  onChange={(e) =>
                    setEditModal({ ...editModal, nameHi: e.target.value })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-3 py-2 text-xs"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Brand Name
                </label>
                <input
                  type="text"
                  value={editModal.brandName}
                  placeholder="e.g. Aashirvaad, Everest"
                  onChange={(e) =>
                    setEditModal({ ...editModal, brandName: e.target.value })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Subcategory
                </label>
                <input
                  type="text"
                  value={editModal.subcategory}
                  placeholder="e.g. Instant Noodles"
                  onChange={(e) =>
                    setEditModal({ ...editModal, subcategory: e.target.value })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Package Size / Weight
                </label>
                <input
                  type="text"
                  value={editModal.packageSize}
                  placeholder="e.g. 500 g, 1 L"
                  onChange={(e) =>
                    setEditModal({ ...editModal, packageSize: e.target.value })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-3 py-2 text-xs"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="col-span-2">
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Category
                </label>
                <select
                  value={editModal.category}
                  onChange={(e) =>
                    setEditModal({
                      ...editModal,
                      category: e.target.value as ProductCategory,
                    })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-3 py-2 text-xs"
                >
                  {categoryOptions
                    .filter((c) => c.id !== 'All')
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.labelEn}
                      </option>
                    ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Selling Unit
                </label>
                <select
                  value={editModal.sellingUnit}
                  onChange={(e) =>
                    setEditModal({
                      ...editModal,
                      sellingUnit: e.target.value as SellingUnit,
                    })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-2.5 py-2 text-xs font-semibold"
                >
                  {SELLING_UNIT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Price Basis ({editModal.sellingUnit})
                </label>
                <input
                  type="number"
                  min="0.1"
                  step="any"
                  value={editModal.priceUnitDisplay}
                  onChange={(e) =>
                    setEditModal({
                      ...editModal,
                      priceUnitDisplay: e.target.value,
                    })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-2.5 py-2 text-xs tabular-nums"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Sell Price ₹ *
                </label>
                <input
                  type="number"
                  required
                  min="0"
                  step="0.5"
                  value={editModal.price}
                  onChange={(e) =>
                    setEditModal({ ...editModal, price: e.target.value })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-2.5 py-2 text-xs tabular-nums"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Cost Price ₹
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  value={editModal.costPrice}
                  onChange={(e) =>
                    setEditModal({ ...editModal, costPrice: e.target.value })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-2.5 py-2 text-xs tabular-nums"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Stock ({editModal.sellingUnit})
                </label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={editModal.stockDisplay}
                  onChange={(e) =>
                    setEditModal({
                      ...editModal,
                      stockDisplay: e.target.value,
                      available: (parseFloat(e.target.value) || 0) > 0,
                    })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-2.5 py-2 text-xs tabular-nums"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Low Stock Alert ({editModal.sellingUnit})
                </label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={editModal.minAlertDisplay}
                  onChange={(e) =>
                    setEditModal({
                      ...editModal,
                      minAlertDisplay: e.target.value,
                    })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-2.5 py-2 text-xs tabular-nums"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Min Order ({editModal.sellingUnit})
                </label>
                <input
                  type="number"
                  min="0.1"
                  step="any"
                  value={editModal.minOrderDisplay}
                  onChange={(e) =>
                    setEditModal({
                      ...editModal,
                      minOrderDisplay: e.target.value,
                    })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-2.5 py-2 text-xs tabular-nums"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Step ({editModal.sellingUnit})
                </label>
                <input
                  type="number"
                  min="0.1"
                  step="any"
                  value={editModal.stepDisplay}
                  onChange={(e) =>
                    setEditModal({ ...editModal, stepDisplay: e.target.value })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-2.5 py-2 text-xs tabular-nums"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Expiry Date
                </label>
                <input
                  type="date"
                  value={editModal.expiryDate}
                  onChange={(e) =>
                    setEditModal({ ...editModal, expiryDate: e.target.value })
                  }
                  className="w-full rounded-xl border border-[#E5DFD3] bg-[#FCFBF7] px-2.5 py-2 text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#5F645E]">
                  Available for Sale
                </label>
                <button
                  type="button"
                  onClick={() =>
                    setEditModal({
                      ...editModal,
                      available: !editModal.available,
                    })
                  }
                  className={`w-full rounded-xl border px-3 py-2 text-xs font-semibold cursor-pointer ${
                    editModal.available
                      ? 'border-[#C5DEC9] bg-[#EAF5EE] text-[#1E5C3E]'
                      : 'border-[#F0CFC2] bg-[#FDF0EB] text-[#B84A27]'
                  }`}
                >
                  {editModal.available ? 'Active / Listed' : 'Hidden / Out'}
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#ECE7DC] bg-[#FAF8F3] px-3.5 py-2.5 text-xs">
              <div>
                <p className="font-semibold text-[#1F241F]">Catalog Verification Status</p>
                <p className="text-[11px] text-[#5F645E]">
                  {editModal.needsReview
                    ? 'Currently flagged for manual review'
                    : 'Verified for Shop Portal listing'}
                </p>
              </div>
              <button
                type="button"
                onClick={() =>
                  setEditModal({
                    ...editModal,
                    needsReview: !editModal.needsReview,
                  })
                }
                className={`rounded-lg border px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                  editModal.needsReview
                    ? 'border-[#EED9B7] bg-[#FEF5E2] text-[#8E5B0C]'
                    : 'border-[#C5DEC9] bg-[#EAF5EE] text-[#1E5C3E]'
                }`}
              >
                {editModal.needsReview
                  ? 'Flagged (Click to Mark Verified)'
                  : 'Verified'}
              </button>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-[#F2EDE3]">
              <button
                type="button"
                onClick={() => setEditModal(null)}
                className="rounded-xl border border-[#E5DFD3] bg-[#F8F5EE] px-4 py-2 text-xs font-semibold text-[#4D524C] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingEditModal}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#236B48] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1B5539] disabled:opacity-60 cursor-pointer"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{savingEditModal ? 'Saving...' : 'Save Changes'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Confirm Delete Modal */}
      {confirmDeleteProduct && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F241F]/35 p-4 backdrop-blur-[1px]"
          onClick={() => setConfirmDeleteProduct(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl border border-[#ECE7DC] bg-white p-5 space-y-4 shadow-xl"
          >
            <div className="flex items-start gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#FDF0EB] text-[#B84A27]">
                <Trash2 className="h-4 w-4" />
              </span>
              <div>
                <h4 className="font-display text-base font-semibold text-[#1F241F]">
                  Delete {confirmDeleteProduct.nameEn}?
                </h4>
                <p className="mt-1 text-xs leading-relaxed text-[#5F645E]">
                  {confirmDeleteProduct.isCustom
                    ? `This custom product will be permanently removed from ${ownedStore.nameEn}.`
                    : `This product will be removed from ${ownedStore.nameEn}'s inventory and customer catalogue (you can restore it later).`}
                </p>
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteProduct(null)}
                className="rounded-xl border border-[#E5DFD3] bg-[#F8F5EE] px-4 py-2 text-xs font-semibold text-[#4D524C] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deletingId === confirmDeleteProduct.id}
                onClick={async () => {
                  const target = confirmDeleteProduct;
                  setDeletingId(target.id);
                  try {
                    await onDeleteProduct(target);
                    setConfirmDeleteProduct(null);
                  } finally {
                    setDeletingId(null);
                  }
                }}
                className="rounded-xl bg-[#B84A27] px-4 py-2 text-xs font-semibold text-white hover:bg-[#9B3B1D] disabled:opacity-60 cursor-pointer"
              >
                {deletingId === confirmDeleteProduct.id
                  ? 'Deleting...'
                  : 'Delete Product'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Shop Website Visibility Management (Owner Catalogue Only) */}
      {onToggleShopWebsiteVisibility && (
        <div className="rounded-2xl border border-[#ECE7DC] bg-white p-4 sm:p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <span
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                  removedFromWebsite
                    ? 'bg-[#EAF5EE] text-[#236B48]'
                    : 'bg-[#FDF0EB] text-[#B84A27]'
                }`}
              >
                {removedFromWebsite ? (
                  <Store className="h-4 w-4" />
                ) : (
                  <EyeOff className="h-4 w-4" />
                )}
              </span>
              <div>
                <h4 className="font-display text-sm font-semibold text-[#1F241F]">
                  {removedFromWebsite
                    ? 'Shop is Currently Hidden from Website'
                    : 'Remove Shop from Website'}
                </h4>
                <p className="mt-0.5 text-xs leading-relaxed text-[#5F645E]">
                  {removedFromWebsite
                    ? `${ownedStore.nameEn} is not shown in the customer shop directory and cannot receive new orders. Restore it whenever you are ready.`
                    : `Temporarily remove ${ownedStore.nameEn} from the customer website. Your inventory, prices, and past orders remain completely safe and you can restore the shop here anytime.`}
                </p>
              </div>
            </div>

            {removedFromWebsite ? (
              <button
                type="button"
                disabled={savingWebsiteVisibility}
                onClick={() => void onToggleShopWebsiteVisibility(false)}
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[#236B48] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1B5539] disabled:opacity-60 cursor-pointer whitespace-nowrap"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>
                  {savingWebsiteVisibility
                    ? 'Restoring...'
                    : 'Restore Shop to Website'}
                </span>
              </button>
            ) : (
              <button
                type="button"
                disabled={savingWebsiteVisibility}
                onClick={() => setConfirmRemoveShop(true)}
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-[#E8BEB0] bg-[#FDF0EB] px-4 py-2 text-xs font-semibold text-[#9E3C1D] hover:bg-[#F9E2D8] disabled:opacity-60 cursor-pointer whitespace-nowrap"
              >
                <EyeOff className="h-3.5 w-3.5" />
                <span>Remove Shop from Website</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Confirm Remove Shop from Website Modal */}
      {confirmRemoveShop && onToggleShopWebsiteVisibility && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F241F]/35 p-4 backdrop-blur-[1px]"
          onClick={() => !savingWebsiteVisibility && setConfirmRemoveShop(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl border border-[#ECE7DC] bg-white p-5 space-y-4 shadow-xl"
          >
            <div className="flex items-start gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#FDF0EB] text-[#B84A27]">
                <EyeOff className="h-4 w-4" />
              </span>
              <div>
                <h4 className="font-display text-base font-semibold text-[#1F241F]">
                  Remove {ownedStore.nameEn} from Website?
                </h4>
                <p className="mt-1 text-xs leading-relaxed text-[#5F645E]">
                  Customers will no longer see {ownedStore.nameEn} on the website or place new orders. Your product catalogue and order history will be preserved, and you can restore the shop from your catalogue page anytime.
                </p>
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={savingWebsiteVisibility}
                onClick={() => setConfirmRemoveShop(false)}
                className="rounded-xl border border-[#E5DFD3] bg-[#F8F5EE] px-4 py-2 text-xs font-semibold text-[#4D524C] cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingWebsiteVisibility}
                onClick={async () => {
                  try {
                    await onToggleShopWebsiteVisibility(true);
                    setConfirmRemoveShop(false);
                  } catch {
                    // Error surfaced by ShopOwnerPortal banner
                  }
                }}
                className="rounded-xl bg-[#B84A27] px-4 py-2 text-xs font-semibold text-white hover:bg-[#9B3B1D] disabled:opacity-60 cursor-pointer"
              >
                {savingWebsiteVisibility
                  ? 'Removing...'
                  : 'Yes, Remove from Website'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
