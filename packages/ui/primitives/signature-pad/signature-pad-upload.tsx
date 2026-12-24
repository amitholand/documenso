import { unsafe_useEffectOnce } from '@documenso/lib/client-only/hooks/use-effect-once';
import { SIGNATURE_CANVAS_DPI } from '@documenso/lib/constants/signatures';
import { AppError } from '@documenso/lib/errors/app-error';
import { Trans, useLingui } from '@lingui/react/macro';
import { motion } from 'framer-motion';
import { CropIcon, UploadCloudIcon, ZoomInIcon, ZoomOutIcon } from 'lucide-react';
import type { PointerEvent } from 'react';
import { lazy, Suspense, useRef, useState } from 'react';
import { match } from 'ts-pattern';

import { cn } from '../../lib/utils';
import { Button } from '../button';
import { useToast } from '../use-toast';
import { checkSignatureValidity, toTrimmedDataURL } from './helper';
import {
  loadStampPhoto,
  locateStamp,
  type PreparedStampImage,
  prepareStampImage,
  type StampCrop,
} from './signature-image-processing';
import type { StampCropResult } from './signature-pad-crop-dialog';

// The crop screen and its library load only once someone uploads a photo.
const SignaturePadCropDialog = lazy(async () => import('./signature-pad-crop-dialog'));

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const ZOOM_STEP = 1.1;

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

const SignatureUploadErrorCode = {
  InvalidFileType: 'INVALID_FILE_TYPE',
  FileTooLarge: 'FILE_TOO_LARGE',
  InvalidImageDimensions: 'INVALID_IMAGE_DIMENSIONS',
  ImageLoadFailed: 'IMAGE_LOAD_FAILED',
} as const;

const MAX_FILE_SIZE_MB = 20;
/**
 * A small file can still hold a huge picture (a "decompression bomb") that
 * would exhaust the browser's memory once drawn. The largest phone photos
 * are about 200 megapixels.
 */
const MAX_MEGAPIXELS = 250;

const loadImage = (file: File): Promise<HTMLImageElement> => {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) {
      throw new AppError(SignatureUploadErrorCode.InvalidFileType);
    }

    // Phone photos can be large; they are scaled down to 2048 pixels anyway.
    if (file.size > MAX_FILE_SIZE_MB * 1024 * 1024) {
      throw new AppError(SignatureUploadErrorCode.FileTooLarge);
    }

    const img = new Image();
    const objectUrl = URL.createObjectURL(file);

    img.onload = () => {
      URL.revokeObjectURL(objectUrl);

      // Vector images without explicit dimensions, such as an SVG with only a
      // viewBox, can report a zero width or height. Drawing them would produce
      // NaN geometry and silently export a blank signature.
      if (img.width === 0 || img.height === 0) {
        reject(new AppError(SignatureUploadErrorCode.InvalidImageDimensions));
        return;
      }

      if (img.naturalWidth * img.naturalHeight > MAX_MEGAPIXELS * 1e6) {
        reject(new AppError(SignatureUploadErrorCode.FileTooLarge));
        return;
      }

      resolve(img);
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new AppError(SignatureUploadErrorCode.ImageLoadFailed));
    };

    img.src = objectUrl;
  });
};

type DragState = {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startOffsetX: number;
  startOffsetY: number;
  clientToCanvasScale: number;
};

export type SignaturePadUploadProps = {
  className?: string;
  value: string;
  onChange: (_signatureDataUrl: string) => void;
};

export const SignaturePadUpload = ({ className, value, onChange, ...props }: SignaturePadUploadProps) => {
  const { t } = useLingui();
  const { toast } = useToast();

  const $el = useRef<HTMLCanvasElement>(null);
  const $fileInput = useRef<HTMLInputElement>(null);

  /**
   * The image being placed. For an uploaded photo this may be a canvas holding
   * the photo cropped to the stamp or signature.
   */
  const $sourceImage = useRef<HTMLImageElement | HTMLCanvasElement | null>(null);
  const $transform = useRef({ zoom: 1, offsetX: 0, offsetY: 0 });
  const $drag = useRef<DragState | null>(null);
  const $pendingFrame = useRef<number | null>(null);

  /**
   * Incremented for every image load so stale async loads can be discarded.
   */
  const $loadGeneration = useRef(0);

  const [hasImage, setHasImage] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [isSignatureValid, setIsSignatureValid] = useState<boolean | null>(null);

  /** The uploaded photo, kept so the signer can mark the stamp again. */
  const $photo = useRef<HTMLCanvasElement | null>(null);

  /** The part of it that was used last, so marking again starts there. */
  const $crop = useRef<StampCrop | null>(null);

  /** The photo shown on the crop screen, or null when it is closed. */
  const [stampToMark, setStampToMark] = useState<{
    photo: HTMLCanvasElement;
    frame: StampCrop | null;
    preview: PreparedStampImage | null;
  } | null>(null);

  /**
   * Set when the signer kept the whole photo and the result still carries
   * marks of the background around the stamp.
   */
  const [shouldSuggestMarking, setShouldSuggestMarking] = useState(false);

  /**
   * The scale at which the image fits entirely within the canvas while
   * preserving its aspect ratio.
   */
  const getFitScale = (image: HTMLImageElement | HTMLCanvasElement, canvas: HTMLCanvasElement) =>
    Math.min(canvas.width / image.width, canvas.height / image.height);

  const draw = () => {
    const canvas = $el.current;
    const image = $sourceImage.current;

    if (!canvas || !image) {
      return;
    }

    const ctx = canvas.getContext('2d');

    if (!ctx) {
      return;
    }

    const { zoom: currentZoom, offsetX, offsetY } = $transform.current;

    const scale = getFitScale(image, canvas) * currentZoom;

    const drawWidth = image.width * scale;
    const drawHeight = image.height * scale;

    const x = (canvas.width - drawWidth) / 2 + offsetX;
    const y = (canvas.height - drawHeight) / 2 + offsetY;

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    ctx.drawImage(image, x, y, drawWidth, drawHeight);
  };

  const requestDraw = () => {
    if ($pendingFrame.current !== null) {
      return;
    }

    $pendingFrame.current = requestAnimationFrame(() => {
      $pendingFrame.current = null;
      draw();
    });
  };

  /**
   * Export the canvas exactly as displayed, so the frame is the signature.
   *
   * The signature is only committed when it covers enough of the canvas to be
   * considered valid, otherwise the value is cleared so an invalid signature
   * cannot be submitted.
   */
  const commitChange = () => {
    if (!$el.current) {
      return;
    }

    const isValid = checkSignatureValidity($el);

    setIsSignatureValid(isValid);

    onChange?.(isValid ? toTrimmedDataURL($el.current) : '');
  };

  const applyZoom = (nextZoom: number) => {
    if (!$sourceImage.current) {
      return;
    }

    const clampedZoom = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);

    $transform.current.zoom = clampedZoom;

    setZoom(clampedZoom);

    draw();
    commitChange();
  };

  const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    const canvas = $el.current;

    if (!canvas || !$sourceImage.current) {
      return;
    }

    // Only drag with the primary pointer and main button, otherwise a
    // right/middle click can arm a drag whose pointerup is swallowed by the
    // context menu, leaving the image glued to the cursor.
    if (!event.isPrimary || event.button !== 0) {
      return;
    }

    event.preventDefault();

    canvas.setPointerCapture(event.pointerId);

    const rect = canvas.getBoundingClientRect();

    $drag.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startOffsetX: $transform.current.offsetX,
      startOffsetY: $transform.current.offsetY,
      clientToCanvasScale: rect.width > 0 ? canvas.width / rect.width : SIGNATURE_CANVAS_DPI,
    };

    setIsDragging(true);
  };

  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    const drag = $drag.current;

    if (!drag || event.pointerId !== drag.pointerId) {
      return;
    }

    event.preventDefault();

    $transform.current.offsetX = drag.startOffsetX + (event.clientX - drag.startClientX) * drag.clientToCanvasScale;
    $transform.current.offsetY = drag.startOffsetY + (event.clientY - drag.startClientY) * drag.clientToCanvasScale;

    requestDraw();
  };

  const onPointerEnd = (event: PointerEvent<HTMLCanvasElement>) => {
    const drag = $drag.current;

    if (!drag || event.pointerId !== drag.pointerId) {
      return;
    }

    const hasMoved =
      $transform.current.offsetX !== drag.startOffsetX || $transform.current.offsetY !== drag.startOffsetY;

    $drag.current = null;
    setIsDragging(false);

    if ($el.current?.hasPointerCapture(event.pointerId)) {
      $el.current.releasePointerCapture(event.pointerId);
    }

    if ($pendingFrame.current !== null) {
      cancelAnimationFrame($pendingFrame.current);
      $pendingFrame.current = null;
    }

    draw();

    // Avoid emitting an identical signature when the pointer never moved,
    // such as a plain click on the canvas.
    if (hasMoved) {
      commitChange();
    }
  };

  const handleImageUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];

    // Allow re-selecting the same file to trigger another change event.
    event.target.value = '';

    if (!file) {
      return;
    }

    const generation = ++$loadGeneration.current;

    let img: HTMLImageElement;

    try {
      img = await loadImage(file);
    } catch (err) {
      console.error(err);

      const error = AppError.parseError(err);

      const description = match(error.code)
        .with(SignatureUploadErrorCode.InvalidFileType, () => t`Please upload a valid image file.`)
        .with(SignatureUploadErrorCode.FileTooLarge, () => t`The image must be smaller than 20MB.`)
        .with(
          SignatureUploadErrorCode.InvalidImageDimensions,
          () => t`This image is invalid, please upload a valid image file.`,
        )
        .otherwise(() => t`The image could not be loaded. Please try again.`);

      toast({
        title: t`Unable to upload image`,
        description,
        variant: 'destructive',
      });

      return;
    }

    // Discard the result if another image load started in the meantime.
    if (generation !== $loadGeneration.current) {
      return;
    }

    setShouldSuggestMarking(false);

    let photo: HTMLCanvasElement;

    try {
      photo = loadStampPhoto(img);
    } catch (err) {
      // Without a canvas the photo can't be marked or cleaned: use it as it is.
      console.error(err);
      $photo.current = null;
      showImage(img);

      return;
    }

    // Look for the stamp first. When it was found with confidence, the signer
    // only checks the finished stamp; otherwise they check the frame.
    const search = locateStamp(photo);
    const preview = search.sure && search.frame ? prepareStampImage(photo, search.frame) : null;

    // The new photo replaces the current one only when the signer continues.
    setStampToMark({ photo, frame: search.frame, preview: preview?.needsBetterCrop ? null : preview });
  };

  const showImage = (image: HTMLImageElement | HTMLCanvasElement) => {
    $sourceImage.current = image;
    $transform.current = { zoom: 1, offsetX: 0, offsetY: 0 };

    setHasImage(true);
    setZoom(1);

    draw();
    commitChange();
  };

  const onMarked = ({ photo, crop, prepared: found }: StampCropResult) => {
    $photo.current = stampToMark?.photo ?? null;
    $crop.current = crop;
    setStampToMark(null);

    const prepared = found ?? prepareStampImage(photo, crop);

    // Only suggest marking when the signer skipped it: after marking, the
    // check is too often wrong to be worth a message.
    setShouldSuggestMarking(crop === null && prepared.needsBetterCrop);
    showImage(prepared.image);
  };

  const markAgain = () => {
    setShouldSuggestMarking(false);

    if ($photo.current) {
      setStampToMark({ photo: $photo.current, frame: $crop.current, preview: null });
    }
  };

  unsafe_useEffectOnce(() => {
    if ($el.current) {
      $el.current.width = $el.current.clientWidth * SIGNATURE_CANVAS_DPI;
      $el.current.height = $el.current.clientHeight * SIGNATURE_CANVAS_DPI;
    }

    if ($el.current && value) {
      const generation = ++$loadGeneration.current;

      const img = new Image();

      img.onload = () => {
        // Discard the result if another image load started in the meantime.
        if (generation !== $loadGeneration.current) {
          return;
        }

        // Display the existing signature aspect-fitted and centered, ready to
        // be adjusted further with zoom and drag. This is display-only and
        // intentionally does not call onChange.
        $sourceImage.current = img;
        $transform.current = { zoom: 1, offsetX: 0, offsetY: 0 };

        setHasImage(true);
        setZoom(1);

        draw();
      };

      img.onerror = () => {
        console.error(new AppError(SignatureUploadErrorCode.ImageLoadFailed));
      };

      img.src = value;
    }

    return () => {
      if ($pendingFrame.current !== null) {
        cancelAnimationFrame($pendingFrame.current);
        $pendingFrame.current = null;
      }
    };
  });

  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <div
        className={cn('relative aspect-signature-pad rounded-md border border-border bg-muted/25', {
          'bg-background': hasImage,
        })}
      >
        <canvas
          data-testid="signature-pad-upload"
          ref={$el}
          // No dark-mode colour inversion here, unlike the drawing pad: the
          // upload is a photo, and inverting it would show a negative.
          className={cn('h-full w-full', {
            'cursor-grab': hasImage && !isDragging,
            'cursor-grabbing': isDragging,
          })}
          style={{ touchAction: 'none' }}
          {...props}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
        />

        <input ref={$fileInput} type="file" accept="image/*" className="hidden" onChange={handleImageUpload} />

        {hasImage && (
          <div className="absolute top-2 right-2 flex items-center gap-2">
            <button
              type="button"
              title={t`Zoom out`}
              disabled={zoom <= MIN_ZOOM}
              className="rounded-full p-0 text-muted-foreground/60 ring-offset-background hover:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
              onClick={() => applyZoom($transform.current.zoom / ZOOM_STEP)}
            >
              <ZoomOutIcon className="h-4 w-4" />
              <span className="sr-only">
                <Trans>Zoom out</Trans>
              </span>
            </button>

            <button
              type="button"
              title={t`Zoom in`}
              disabled={zoom >= MAX_ZOOM}
              className="rounded-full p-0 text-muted-foreground/60 ring-offset-background hover:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
              onClick={() => applyZoom($transform.current.zoom * ZOOM_STEP)}
            >
              <ZoomInIcon className="h-4 w-4" />
              <span className="sr-only">
                <Trans>Zoom in</Trans>
              </span>
            </button>
          </div>
        )}

        {isSignatureValid === false && (
          <div className="absolute bottom-4 left-4 flex gap-2">
            <span className="text-destructive text-xs">
              <Trans>Signature is too small</Trans>
            </span>
          </div>
        )}

        {!hasImage && (
          <motion.button
            type="button"
            className="absolute inset-0 flex h-full w-full items-center justify-center"
            initial="initial"
            animate="animate"
            whileHover="hover"
            onClick={() => $fileInput.current?.click()}
          >
            <motion.div>
              <div className="flex flex-col items-center justify-center text-muted-foreground">
                <div className="flex flex-col items-center">
                  <UploadCloudIcon className="h-8 w-8" />
                  <span className="font-semibold text-lg">
                    <Trans>Upload Signature</Trans>
                  </span>
                </div>
              </div>
            </motion.div>
          </motion.button>
        )}
      </div>

      {/* Below the picture, not over it, so they can be read on any photo. */}
      {hasImage && (
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          <button
            type="button"
            className="rounded-sm text-muted-foreground text-sm underline underline-offset-4 ring-offset-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => $fileInput.current?.click()}
          >
            <Trans>Upload New Image</Trans>
          </button>

          {$photo.current && (
            <button
              type="button"
              className="rounded-sm text-muted-foreground text-sm underline underline-offset-4 ring-offset-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={markAgain}
            >
              <Trans>Mark the stamp</Trans>
            </button>
          )}
        </div>
      )}

      <div
        className={cn({
          'flex flex-col gap-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-amber-950 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-50':
            shouldSuggestMarking,
        })}
      >
        {/* Always rendered, so screen readers announce the text when it appears. */}
        <div role="status" className="text-start text-sm">
          {shouldSuggestMarking && (
            <>
              <span className="sr-only">
                <Trans>Warning:</Trans>{' '}
              </span>
              <p className="font-semibold">
                <Trans>Mark just the stamp</Trans>
              </p>
              <p className="mt-1">
                <Trans>
                  Some of the photo is left around the stamp, and it may print as a grey smudge. If there is a shadow, a
                  new photo on white paper, in good light, comes out cleaner.
                </Trans>
              </p>
            </>
          )}
        </div>

        {shouldSuggestMarking && (
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button type="button" className="h-11" onClick={markAgain}>
              <CropIcon className="me-2 h-4 w-4" aria-hidden="true" />
              <Trans>Mark the stamp</Trans>
            </Button>
            <Button type="button" variant="outline" className="h-11" onClick={() => setShouldSuggestMarking(false)}>
              <Trans>Use as it is</Trans>
            </Button>
          </div>
        )}
      </div>

      {stampToMark && (
        <Suspense fallback={null}>
          <SignaturePadCropDialog
            photo={stampToMark.photo}
            frame={stampToMark.frame}
            preview={stampToMark.preview}
            onDone={onMarked}
            onCancel={() => setStampToMark(null)}
          />
        </Suspense>
      )}
    </div>
  );
};
