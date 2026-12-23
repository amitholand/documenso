import { cleanStampImage, findInkBounds } from '@documenso/lib/utils/signature-image-flatten';
import { findStamp, type StampSearch } from '@documenso/lib/utils/signature-image-locate';

/**
 * Largest side, in pixels, of a photo once loaded. Keeps every canvas well
 * under Safari's 16.7 million pixel limit, and is plenty for a sharp stamp.
 */
const MAX_SIDE = 2048;

export type StampCrop = { x: number; y: number; width: number; height: number };

export type StampRotation = 0 | 90 | 180 | 270;

export type PreparedStampImage = {
  image: HTMLCanvasElement;
  /** The cleaned result still carries background marks around the stamp. */
  needsBetterCrop: boolean;
};

const createCanvas = (width: number, height: number) => {
  const canvas = document.createElement('canvas');

  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));

  return canvas;
};

/**
 * Draws an uploaded photo, upright (browsers apply the photo's rotation
 * data when drawing), at no more than MAX_SIDE pixels on its longer side.
 */
export const loadStampPhoto = (image: HTMLImageElement) => {
  const scale = Math.min(1, MAX_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = createCanvas(image.naturalWidth * scale, image.naturalHeight * scale);
  const ctx = canvas.getContext('2d');

  if (!ctx) {
    throw new Error('Canvas is not available');
  }

  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

  return canvas;
};

/**
 * Looks for the stamp in the photo. When anything fails, nothing is found,
 * so the signer marks the stamp themselves.
 */
export const locateStamp = (photo: HTMLCanvasElement): StampSearch => {
  try {
    const ctx = photo.getContext('2d', { willReadFrequently: true });

    if (!ctx) {
      return { frame: null, sure: false };
    }

    return findStamp(ctx.getImageData(0, 0, photo.width, photo.height).data, photo.width, photo.height);
  } catch (err) {
    console.error(err);

    return { frame: null, sure: false };
  }
};

/** Turns the photo by a quarter, half or three quarters of a turn. */
export const rotateStampPhoto = (photo: HTMLCanvasElement, rotation: StampRotation) => {
  if (rotation === 0) {
    return photo;
  }

  const sideways = rotation === 90 || rotation === 270;
  const canvas = createCanvas(sideways ? photo.height : photo.width, sideways ? photo.width : photo.height);
  const ctx = canvas.getContext('2d');

  if (!ctx) {
    throw new Error('Canvas is not available');
  }

  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.drawImage(photo, -photo.width / 2, -photo.height / 2);

  return canvas;
};

const cut = (source: HTMLCanvasElement, area: StampCrop) => {
  const canvas = createCanvas(area.width, area.height);
  const ctx = canvas.getContext('2d');

  if (!ctx) {
    throw new Error('Canvas is not available');
  }

  ctx.drawImage(source, area.x, area.y, area.width, area.height, 0, 0, canvas.width, canvas.height);

  return canvas;
};

/**
 * Prepares the part of the photo the signer marked: turns the paper pure
 * white and trims the empty margin around the ink.
 *
 * If anything fails, the marked part of the photo is used as it is, so the
 * signer can always go on.
 */
export const prepareStampImage = (photo: HTMLCanvasElement, crop: StampCrop | null): PreparedStampImage => {
  const marked = crop ? cut(photo, crop) : photo;

  try {
    const ctx = marked.getContext('2d', { willReadFrequently: true });

    if (!ctx) {
      return { image: marked, needsBetterCrop: false };
    }

    const pixels = ctx.getImageData(0, 0, marked.width, marked.height);
    const result = cleanStampImage(pixels.data, marked.width, marked.height);

    if (!result.changed) {
      return { image: marked, needsBetterCrop: false };
    }

    const ink = createCanvas(marked.width, marked.height);
    const inkCtx = ink.getContext('2d');

    if (!inkCtx) {
      return { image: marked, needsBetterCrop: false };
    }

    inkCtx.putImageData(new ImageData(result.data, marked.width, marked.height), 0, 0);

    const bounds = findInkBounds(result.data, marked.width, marked.height) ?? {
      x: 0,
      y: 0,
      width: marked.width,
      height: marked.height,
    };

    // The ink goes on pure white rather than staying see-through. White
    // prints as the paper itself, and an opaque image keeps its real colours
    // in dark mode, where see-through drawn signatures are inverted.
    const cleaned = createCanvas(bounds.width, bounds.height);
    const cleanedCtx = cleaned.getContext('2d');

    if (!cleanedCtx) {
      return { image: marked, needsBetterCrop: false };
    }

    cleanedCtx.fillStyle = '#ffffff';
    cleanedCtx.fillRect(0, 0, cleaned.width, cleaned.height);
    cleanedCtx.drawImage(ink, bounds.x, bounds.y, bounds.width, bounds.height, 0, 0, bounds.width, bounds.height);

    return { image: cleaned, needsBetterCrop: result.needsBetterPhoto };
  } catch (err) {
    console.error(err);

    return { image: marked, needsBetterCrop: false };
  }
};
