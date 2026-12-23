import { isBase64Image, SIGNATURE_CANVAS_DPI } from '@documenso/lib/constants/signatures';
import { hasTransparentBackground } from '@documenso/lib/utils/signature-image-flatten';
import { useEffect, useRef, useState } from 'react';

import { cn } from '../../lib/utils';

const SIGNATURE_FONT_FAMILY = 'Caveat';

export type SignatureRenderProps = {
  className?: string;
  value: string;
};

/**
 * Returns true when an image has no transparent background, such as a photo.
 */
const isOpaque = (img: HTMLImageElement) => {
  const scale = Math.min(1, 64 / Math.max(img.width, img.height, 1));
  const canvas = document.createElement('canvas');

  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));

  const ctx = canvas.getContext('2d');

  if (!ctx) {
    return false;
  }

  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  return !hasTransparentBackground(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
};

/**
 * Renders a typed, uploaded or drawn signature.
 */
export const SignatureRender = ({ className, value }: SignatureRenderProps) => {
  const $el = useRef<HTMLCanvasElement>(null);
  const $imageData = useRef<ImageData | null>(null);

  // Drawn and typed signatures are dark ink on a transparent background, so
  // they are inverted in dark mode to stay visible. An uploaded photo (a
  // stamp) is opaque and is shown with its real colours.
  const [isOpaqueImage, setIsOpaqueImage] = useState(false);

  const renderTypedSignature = () => {
    if (!$el.current) {
      return;
    }

    const ctx = $el.current.getContext('2d');

    if (!ctx) {
      return;
    }

    ctx.clearRect(0, 0, $el.current.width, $el.current.height);

    const canvasWidth = $el.current.width;
    const canvasHeight = $el.current.height;

    ctx.clearRect(0, 0, canvasWidth, canvasHeight);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    // ctx.fillStyle = selectedColor; // Todo: Color not implemented...

    // Calculate the desired width (25ch)
    const desiredWidth = canvasWidth * 0.85; // 85% of canvas width

    // Start with a base font size
    let fontSize = 18;
    ctx.font = `${fontSize}px ${SIGNATURE_FONT_FAMILY}`;

    // Measure 10 characters and calculate scale factor
    const characterWidth = ctx.measureText('m'.repeat(10)).width;
    const scaleFactor = desiredWidth / characterWidth;

    // Apply scale factor to font size
    fontSize = fontSize * scaleFactor;

    // Adjust font size if it exceeds canvas width
    ctx.font = `${fontSize}px ${SIGNATURE_FONT_FAMILY}`;

    const textWidth = ctx.measureText(value).width;

    if (textWidth > desiredWidth) {
      fontSize = fontSize * (desiredWidth / textWidth);
    }

    // Set final font and render text
    ctx.font = `${fontSize}px ${SIGNATURE_FONT_FAMILY}`;
    ctx.fillText(value, canvasWidth / 2, canvasHeight / 2);
  };

  const renderImageSignature = () => {
    if (!$el.current || typeof value !== 'string') {
      return;
    }

    const ctx = $el.current.getContext('2d');

    if (!ctx) {
      return;
    }

    ctx.clearRect(0, 0, $el.current.width, $el.current.height);

    const { width, height } = $el.current;

    const img = new Image();

    img.onload = () => {
      // Calculate the scaled dimensions while maintaining aspect ratio
      const scale = Math.min(width / img.width, height / img.height);
      const scaledWidth = img.width * scale;
      const scaledHeight = img.height * scale;

      // Calculate center position
      const x = (width - scaledWidth) / 2;
      const y = (height - scaledHeight) / 2;

      ctx?.drawImage(img, x, y, scaledWidth, scaledHeight);

      setIsOpaqueImage(isOpaque(img));

      const defaultImageData = ctx?.getImageData(0, 0, width, height) || null;

      $imageData.current = defaultImageData;
    };

    img.src = value;
  };

  useEffect(() => {
    if ($el.current) {
      $el.current.width = $el.current.clientWidth * SIGNATURE_CANVAS_DPI;
      $el.current.height = $el.current.clientHeight * SIGNATURE_CANVAS_DPI;
    }
  }, []);

  useEffect(() => {
    let isMounted = true;

    setIsOpaqueImage(false);

    if (isBase64Image(value)) {
      renderImageSignature();
      return;
    }

    const renderWhenFontIsReady = async () => {
      try {
        await document.fonts?.load(`18px ${SIGNATURE_FONT_FAMILY}`);
      } finally {
        if (isMounted) {
          renderTypedSignature();
        }
      }
    };

    void renderWhenFontIsReady();

    return () => {
      isMounted = false;
    };
  }, [value]);

  return (
    <canvas
      ref={$el}
      className={cn('h-full w-full', !isOpaqueImage && 'dark:hue-rotate-180 dark:invert', className)}
      style={{ touchAction: 'none' }}
    />
  );
};
