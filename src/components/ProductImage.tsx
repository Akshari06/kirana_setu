import React, { useEffect, useState } from 'react';
import { Package } from 'lucide-react';
import {
  isServerGeneratedProductAsset,
  resolveAssetUrl,
} from '../utils/assetUrl';
import { recoverMissingProductImage } from '../utils/clientCatalogFallback';

interface ProductImageProps {
  src?: string | null;
  alt: string;
  className?: string;
  fallbackIconClassName?: string;
  showPlaceholderLabel?: boolean;
  fallbackSrc?: string | null;
}

/**
 * Clean, consistent studio product image renderer:
 * - Resolves `/assets/...` paths safely for both localhost/Cloud Run and GitHub Pages subpaths.
 * - Automatically recovers missing server-generated `/assets/products/auto_*` files on static hosts.
 * - Always uses `object-contain` centered inside pure white containers (never stretches or crops).
 */
export const ProductImage: React.FC<ProductImageProps> = ({
  src,
  alt,
  className = '',
  fallbackIconClassName = 'h-7 w-7 text-[#9EA29A]',
  showPlaceholderLabel = false,
  fallbackSrc = null,
}) => {
  const [activeSrc, setActiveSrc] = useState<string>(() => resolveAssetUrl(src));
  const [recoveryAttempted, setRecoveryAttempted] = useState(false);
  const [fallbackAttempted, setFallbackAttempted] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setActiveSrc(resolveAssetUrl(src));
    setRecoveryAttempted(false);
    setFallbackAttempted(false);
    setFailed(false);
  }, [src, fallbackSrc]);

  const handleError = () => {
    if (!recoveryAttempted && isServerGeneratedProductAsset(src) && alt.trim().length >= 2) {
      setRecoveryAttempted(true);
      void recoverMissingProductImage(alt).then((recoveredUrl) => {
        if (recoveredUrl) {
          setActiveSrc(recoveredUrl);
          setFailed(false);
        } else if (fallbackSrc && !fallbackAttempted) {
          setFallbackAttempted(true);
          setActiveSrc(resolveAssetUrl(fallbackSrc));
          setFailed(false);
        } else {
          setFailed(true);
        }
      });
      return;
    }

    if (!fallbackAttempted && fallbackSrc) {
      const resolvedFallback = resolveAssetUrl(fallbackSrc);
      if (resolvedFallback && resolvedFallback !== activeSrc) {
        setFallbackAttempted(true);
        setActiveSrc(resolvedFallback);
        setFailed(false);
        return;
      }
    }

    setFailed(true);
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
