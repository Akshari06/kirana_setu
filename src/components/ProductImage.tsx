import React, { useEffect, useRef, useState } from 'react';
import { Package } from 'lucide-react';
import {
  isMissingOnStaticPagesAsset,
  isServerGeneratedProductAsset,
  isStaticPagesHost,
  resolveAssetUrl,
} from '../utils/assetUrl';
import {
  getCachedRecoveredProductImage,
  recoverMissingProductImage,
} from '../utils/clientCatalogFallback';
import { findMatchingLibraryImage } from '../utils/productImageAuto';

const DEFAULT_BUNDLED_CATEGORY_FALLBACK = '/assets/categories/cat_12_pulses_grains.jpg';

interface ProductImageProps {
  src?: string | null;
  alt: string;
  className?: string;
  fallbackIconClassName?: string;
  showPlaceholderLabel?: boolean;
  fallbackSrc?: string | null;
}

function getSafeBundledFallback(alt: string, fallbackSrc?: string | null): string {
  const libraryMatch = findMatchingLibraryImage(alt);
  if (libraryMatch) return resolveAssetUrl(libraryMatch);
  if (fallbackSrc && fallbackSrc.trim()) return resolveAssetUrl(fallbackSrc);
  return resolveAssetUrl(DEFAULT_BUNDLED_CATEGORY_FALLBACK);
}

function resolveInitialSrc(
  src: string | null | undefined,
  alt: string,
  fallbackSrc: string | null | undefined
): { url: string; skippedMissingStatic: boolean } {
  if (src && isStaticPagesHost() && isMissingOnStaticPagesAsset(src)) {
    const cachedRecovered = getCachedRecoveredProductImage(alt);
    if (cachedRecovered) {
      return { url: cachedRecovered, skippedMissingStatic: true };
    }
    return {
      url: getSafeBundledFallback(alt, fallbackSrc),
      skippedMissingStatic: true,
    };
  }
  return { url: resolveAssetUrl(src), skippedMissingStatic: false };
}

/**
 * Clean, consistent studio product image renderer:
 * - Resolves `/assets/...` paths safely for both localhost/Cloud Run and GitHub Pages subpaths.
 * - Never renders known-missing server-generated `auto_*_nobg.webp` paths on GitHub Pages.
 * - Preserves automatic online recovery for missing server-generated images with strict loop guards.
 * - Always falls back to an existing bundled product or category image before showing a placeholder.
 */
export const ProductImage: React.FC<ProductImageProps> = ({
  src,
  alt,
  className = '',
  fallbackIconClassName = 'h-7 w-7 text-[#9EA29A]',
  showPlaceholderLabel = false,
  fallbackSrc = null,
}) => {
  const initial = resolveInitialSrc(src, alt, fallbackSrc);
  const [activeSrc, setActiveSrc] = useState<string>(initial.url);
  const [failed, setFailed] = useState(false);

  const attemptedUrlsRef = useRef<Set<string>>(new Set());
  const recoveryAttemptedRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const next = resolveInitialSrc(src, alt, fallbackSrc);
    attemptedUrlsRef.current = new Set();
    recoveryAttemptedRef.current = false;
    setActiveSrc(next.url);
    setFailed(false);

    // On GitHub Pages, if a known-missing generated image was bypassed above,
    // attempt a single background recovery to restore a real product photo.
    if (
      next.skippedMissingStatic &&
      !getCachedRecoveredProductImage(alt) &&
      alt.trim().length >= 2
    ) {
      recoveryAttemptedRef.current = true;
      void recoverMissingProductImage(alt).then((recoveredUrl) => {
        if (!mountedRef.current || !recoveredUrl) return;
        if (attemptedUrlsRef.current.has(recoveredUrl)) return;
        setActiveSrc(recoveredUrl);
        setFailed(false);
      });
    }
  }, [src, alt, fallbackSrc]);

  const tryNextFallback = (failedUrl: string) => {
    attemptedUrlsRef.current.add(failedUrl);

    const candidates = [
      findMatchingLibraryImage(alt) ? resolveAssetUrl(findMatchingLibraryImage(alt)) : '',
      fallbackSrc ? resolveAssetUrl(fallbackSrc) : '',
      resolveAssetUrl(DEFAULT_BUNDLED_CATEGORY_FALLBACK),
    ].filter(Boolean);

    for (const candidate of candidates) {
      if (!attemptedUrlsRef.current.has(candidate) && candidate !== failedUrl) {
        setActiveSrc(candidate);
        setFailed(false);
        return;
      }
    }

    setFailed(true);
  };

  const handleError = () => {
    const current = activeSrc;
    if (current) attemptedUrlsRef.current.add(current);

    if (
      !recoveryAttemptedRef.current &&
      isServerGeneratedProductAsset(src) &&
      alt.trim().length >= 2
    ) {
      recoveryAttemptedRef.current = true;
      void recoverMissingProductImage(alt).then((recoveredUrl) => {
        if (!mountedRef.current) return;
        if (recoveredUrl && !attemptedUrlsRef.current.has(recoveredUrl)) {
          setActiveSrc(recoveredUrl);
          setFailed(false);
        } else {
          tryNextFallback(current);
        }
      });
      return;
    }

    tryNextFallback(current);
  };

  if (!activeSrc || !activeSrc.trim() || failed) {
    return (
      <div
        className="flex h-full w-full flex-col items-center justify-center gap-1 bg-white text-center"
        role="img"
        aria-label={alt}
      >
        <Package className={fallbackIconClassName} />
        {showPlaceholderLabel && (
          <span className="text-[10px] font-medium text-[#8E938B]">
            Image pending
          </span>
        )}
      </div>
    );
  }

  return (
    <img
      src={activeSrc}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={handleError}
      className={`product-image ${className}`.trim()}
    />
  );
};
