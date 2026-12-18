/**
 * Turns a photo of a handwritten signature into a clean signature image.
 *
 * A photo of a signature on paper is fully opaque: the paper is a grey or
 * off-white background, the ink is thin and low in contrast, and the
 * signature itself usually covers a small part of the frame. Without any
 * processing the whole photo is placed in the signature field, so the
 * signature ends up tiny and faint, on top of a grey rectangle.
 *
 * This module removes the paper background (makes it transparent) and
 * darkens the ink, so the existing trim step can crop to the signature and
 * the signature fills the field clearly.
 */

/**
 * Largest side, in pixels, the photo is reduced to before processing. Phone
 * photos can be 12+ megapixels, which is far more than a signature needs.
 */
export const SIGNATURE_PHOTO_MAX_SIDE = 2048;

/**
 * A pixel is ink when it is at least this much darker than the average of
 * its neighbourhood (0.06 = 6% darker). Comparing with the local average,
 * instead of one global value, copes with shadows and uneven lighting. The
 * value is low because a signature photographed from a distance has thin,
 * faint strokes.
 */
const LOCAL_DARKNESS_THRESHOLD = 0.06;

/**
 * Extra darkness, above the threshold, at which ink becomes fully opaque.
 * Between the two the ink fades in, which keeps the stroke edges smooth.
 */
const LOCAL_DARKNESS_RAMP = 0.06;

/**
 * Minimum difference in brightness (0-255) between a pixel and its
 * neighbourhood to count as ink. Stops paper grain in dark areas from
 * being picked up.
 */
const MIN_ABSOLUTE_CONTRAST = 8;

/**
 * Brightness (0-255) the ink is darkened to. Keeps the pen's colour, so a
 * blue pen stays blue, but makes it dark enough to read clearly.
 */
const INK_TARGET_LUMINANCE = 35;

/**
 * Specks of ink smaller than this share of the largest stroke, or smaller
 * than the minimum below, are treated as noise and removed.
 */
const MIN_COMPONENT_SHARE = 0.005;
const MIN_COMPONENT_PIXELS = 12;

/**
 * Returns true when the image already has a transparent background (for
 * example a PNG exported from a signature app), in which case it should be
 * used as-is.
 */
export const hasTransparentBackground = (data: Uint8ClampedArray) => {
  const totalPixels = data.length / 4;

  let transparentPixels = 0;

  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 250) {
      transparentPixels++;
    }
  }

  return transparentPixels / totalPixels > 0.01;
};

/**
 * Removes the paper background from an opaque signature photo, in place.
 *
 * Background pixels become fully transparent. Ink pixels are darkened while
 * keeping their hue, with soft edges.
 */
export const removeSignaturePhotoBackground = (data: Uint8ClampedArray, width: number, height: number) => {
  const pixelCount = width * height;

  if (pixelCount === 0) {
    return;
  }

  // Brightness of every pixel.
  const luminance = new Float32Array(pixelCount);

  for (let p = 0, i = 0; p < pixelCount; p++, i += 4) {
    luminance[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }

  // Summed-area table, so the average brightness of any square around a
  // pixel can be read in constant time.
  const stride = width + 1;
  const integral = new Float64Array(stride * (height + 1));

  for (let y = 0; y < height; y++) {
    let rowSum = 0;

    for (let x = 0; x < width; x++) {
      rowSum += luminance[y * width + x];
      integral[(y + 1) * stride + (x + 1)] = integral[y * stride + (x + 1)] + rowSum;
    }
  }

  // Neighbourhood size: about 1/16 of the image, as in Bradley's adaptive
  // thresholding, with a floor for small images.
  const radius = Math.max(8, Math.round(Math.max(width, height) / 32));

  const alpha = new Uint8ClampedArray(pixelCount);

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);

    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);

      const area = (x1 - x0 + 1) * (y1 - y0 + 1);

      const sum =
        integral[(y1 + 1) * stride + (x1 + 1)] -
        integral[y0 * stride + (x1 + 1)] -
        integral[(y1 + 1) * stride + x0] +
        integral[y0 * stride + x0];

      const localMean = sum / area;

      // Compare a 3x3 average rather than the single pixel, which smooths out
      // camera noise and paper grain while keeping thin strokes.
      const sx0 = Math.max(0, x - 1);
      const sx1 = Math.min(width - 1, x + 1);
      const sy0 = Math.max(0, y - 1);
      const sy1 = Math.min(height - 1, y + 1);

      const value =
        (integral[(sy1 + 1) * stride + (sx1 + 1)] -
          integral[sy0 * stride + (sx1 + 1)] -
          integral[(sy1 + 1) * stride + sx0] +
          integral[sy0 * stride + sx0]) /
        ((sx1 - sx0 + 1) * (sy1 - sy0 + 1));

      if (localMean <= 0 || localMean - value < MIN_ABSOLUTE_CONTRAST) {
        continue;
      }

      const darkness = (localMean - value) / localMean;
      const strength = (darkness - LOCAL_DARKNESS_THRESHOLD) / LOCAL_DARKNESS_RAMP;

      if (strength > 0) {
        alpha[y * width + x] = Math.round(Math.min(1, strength) * 255);
      }
    }
  }

  removeSmallSpecks(alpha, width, height);

  for (let p = 0, i = 0; p < pixelCount; p++, i += 4) {
    const a = alpha[p];

    if (a === 0) {
      data[i] = 0;
      data[i + 1] = 0;
      data[i + 2] = 0;
      data[i + 3] = 0;
      continue;
    }

    // Darken the ink to a fixed brightness while keeping its colour.
    const factor = Math.min(1, INK_TARGET_LUMINANCE / Math.max(1, luminance[p]));

    data[i] = data[i] * factor;
    data[i + 1] = data[i + 1] * factor;
    data[i + 2] = data[i + 2] * factor;
    data[i + 3] = a;
  }
};

/**
 * Clears connected groups of ink pixels that are too small to be part of the
 * signature, such as paper grain or dust. Without this, one stray speck in a
 * corner would stop the signature from being cropped.
 */
const removeSmallSpecks = (alpha: Uint8ClampedArray, width: number, height: number) => {
  const pixelCount = width * height;
  const labels = new Int32Array(pixelCount);
  const stack = new Int32Array(pixelCount);
  const sizes: number[] = [0];

  let label = 0;

  for (let start = 0; start < pixelCount; start++) {
    if (alpha[start] === 0 || labels[start] !== 0) {
      continue;
    }

    label++;

    let size = 0;
    let top = 0;

    stack[top++] = start;
    labels[start] = label;

    while (top > 0) {
      const p = stack[--top];
      size++;

      const x = p % width;
      const y = (p - x) / width;

      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;

        if (ny < 0 || ny >= height) {
          continue;
        }

        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;

          if (nx < 0 || nx >= width || (dx === 0 && dy === 0)) {
            continue;
          }

          const n = ny * width + nx;

          if (alpha[n] !== 0 && labels[n] === 0) {
            labels[n] = label;
            stack[top++] = n;
          }
        }
      }
    }

    sizes.push(size);
  }

  if (label === 0) {
    return;
  }

  const largest = Math.max(...sizes);
  const minSize = Math.max(MIN_COMPONENT_PIXELS, largest * MIN_COMPONENT_SHARE);

  for (let p = 0; p < pixelCount; p++) {
    if (labels[p] !== 0 && sizes[labels[p]] < minSize) {
      alpha[p] = 0;
    }
  }
};

/**
 * Share of the signature's size added as empty space around it when the
 * uploaded image is cropped to the signature.
 */
const CROP_PADDING_SHARE = 0.04;

/**
 * Finds the smallest rectangle that holds every visible pixel, with a little
 * padding. Returns null when the image has no visible pixels.
 */
export const getInkBounds = (data: Uint8ClampedArray, width: number, height: number) => {
  let top = height;
  let left = width;
  let right = -1;
  let bottom = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 0) {
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
        left = Math.min(left, x);
        right = Math.max(right, x);
      }
    }
  }

  if (right < 0) {
    return null;
  }

  const padding = Math.round(Math.max(right - left, bottom - top) * CROP_PADDING_SHARE);

  const x = Math.max(0, left - padding);
  const y = Math.max(0, top - padding);

  return {
    x,
    y,
    width: Math.min(width, right + padding + 1) - x,
    height: Math.min(height, bottom + padding + 1) - y,
  };
};

/**
 * Browser helper: draws the uploaded image onto a canvas (reduced to at most
 * SIGNATURE_PHOTO_MAX_SIDE), removes the paper background when the image is
 * an opaque photo, and crops it to the signature.
 *
 * Cropping here, at the photo's full resolution, means a signature that is
 * small in the photo is shown large in the upload box and exported sharp,
 * instead of being cropped later from a small, blurry patch of the preview.
 */
export const prepareUploadedSignatureImage = (image: HTMLImageElement): HTMLCanvasElement => {
  const scale = Math.min(1, SIGNATURE_PHOTO_MAX_SIDE / Math.max(image.width, image.height));

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));

  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  if (!ctx) {
    return canvas;
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

  if (!hasTransparentBackground(imageData.data)) {
    removeSignaturePhotoBackground(imageData.data, canvas.width, canvas.height);
    ctx.putImageData(imageData, 0, 0);
  }

  const bounds = getInkBounds(imageData.data, canvas.width, canvas.height);

  if (!bounds || (bounds.width === canvas.width && bounds.height === canvas.height)) {
    return canvas;
  }

  const cropped = document.createElement('canvas');
  cropped.width = bounds.width;
  cropped.height = bounds.height;

  cropped
    .getContext('2d')
    ?.drawImage(canvas, bounds.x, bounds.y, bounds.width, bounds.height, 0, 0, bounds.width, bounds.height);

  return cropped;
};
