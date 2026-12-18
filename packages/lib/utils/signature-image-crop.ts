/**
 * Finds the part of an uploaded signature image that holds the signature or
 * stamp, so the rest of the photo (empty paper) can be cropped away.
 *
 * A photo of a stamp or signature is usually taken from a distance, so the
 * stamp covers a small part of the photo. Without cropping, the whole photo
 * is placed in the signature field and the stamp ends up tiny.
 *
 * This module only decides where to crop. It never changes the image's
 * pixels: colours, faint lines and the paper itself are kept exactly as
 * photographed. When it is unsure, it returns null and the image is used as
 * it is, which is how uploads behaved before.
 */

/**
 * Largest side, in pixels, of the copy of the image that is analysed. The
 * crop is then applied to the original image at full resolution.
 */
export const SIGNATURE_ANALYSIS_MAX_SIDE = 1024;

/**
 * A pixel stands out when it is at least this much darker than the average of
 * its neighbourhood (0.06 = 6% darker), and at least MIN_DARKNESS_CONTRAST
 * darker in absolute terms. Comparing with the neighbourhood copes with
 * shadows and uneven lighting.
 */
const LOCAL_DARKNESS_THRESHOLD = 0.06;
const MIN_DARKNESS_CONTRAST = 8;

/**
 * A pixel stands out when its colour is this much stronger (0-255) than the
 * paper's. Catches light coloured stamps that are not much darker than the
 * paper.
 */
const MIN_EXTRA_COLOUR = 18;

/**
 * Straight lines of marked pixels longer than this share of the image's
 * width or height are treated as printed lines or paper edges and ignored.
 */
const LONG_LINE_SHARE = 0.7;

/**
 * Groups of marked pixels smaller than this are ignored as noise unless they
 * sit close to the stamp.
 */
const MIN_GROUP_PIXELS = 4;

/**
 * A group that is near the stamp joins the crop when it is within this share
 * of the crop's size. A group of at least LARGE_GROUP_SHARE of the main
 * group's size joins wherever it is, so separate parts such as a signature
 * beside a stamp are never cut off.
 */
const NEAR_DISTANCE_SHARE = 0.6;
const NEAR_MIN_SIZE_SHARE = 0.01;
const LARGE_GROUP_SHARE = 0.15;

/**
 * A group that touches the photo's edge and spans more than this share of
 * its width or height is treated as a page edge, table or shadow.
 */
const FRAME_SHARE = 0.5;

/**
 * Empty space added around the crop, as a share of its larger side.
 */
const CROP_PADDING_SHARE = 0.1;

/**
 * When marked pixels cover more than this share of the image, the analysis is
 * unsure (for example a dark or busy background) and the image is kept.
 */
const MAX_MARKED_SHARE = 0.35;

/**
 * When the crop would keep more than this share of the image's area, there is
 * nothing to gain and the image is kept.
 */
const MAX_CROP_AREA_SHARE = 0.8;

export type SignatureCropRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type Group = {
  size: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  touchesBorder: boolean;
};

/**
 * Returns true when the image already has a transparent background (for
 * example a PNG exported from a design app).
 */
export const hasTransparentBackground = (data: Uint8ClampedArray) => {
  const totalPixels = data.length / 4;

  let transparentPixels = 0;

  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 250) {
      transparentPixels++;
    }
  }

  return totalPixels > 0 && transparentPixels / totalPixels > 0.01;
};

const padRect = (
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  width: number,
  height: number,
): SignatureCropRect => {
  const padding = Math.max(2, Math.round(Math.max(maxX - minX + 1, maxY - minY + 1) * CROP_PADDING_SHARE));

  const x = Math.max(0, minX - padding);
  const y = Math.max(0, minY - padding);

  return {
    x,
    y,
    width: Math.min(width, maxX + padding + 1) - x,
    height: Math.min(height, maxY + padding + 1) - y,
  };
};

const isWorthCropping = (rect: SignatureCropRect, width: number, height: number) =>
  (rect.width * rect.height) / (width * height) <= MAX_CROP_AREA_SHARE;

/**
 * Crop for an image with a transparent background: the visible pixels.
 */
const findTransparentImageCrop = (data: Uint8ClampedArray, width: number, height: number) => {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 0) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }
  }

  if (maxX < 0) {
    return null;
  }

  const rect = padRect(minX, minY, maxX, maxY, width, height);

  return isWorthCropping(rect, width, height) ? rect : null;
};

/**
 * Marks the pixels that stand out from the paper: darker than their
 * neighbourhood, or more strongly coloured than the paper.
 */
const markStandoutPixels = (data: Uint8ClampedArray, width: number, height: number) => {
  const pixelCount = width * height;

  const luminance = new Float32Array(pixelCount);
  const chroma = new Uint8Array(pixelCount);
  const chromaHistogram = new Uint32Array(256);

  for (let p = 0, i = 0; p < pixelCount; p++, i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];

    luminance[p] = 0.299 * r + 0.587 * g + 0.114 * b;

    const c = Math.max(r, g, b) - Math.min(r, g, b);

    chroma[p] = c;
    chromaHistogram[c]++;
  }

  // The paper's colour strength: the median over the whole image.
  let paperChroma = 0;

  for (let count = 0; paperChroma < 255; paperChroma++) {
    count += chromaHistogram[paperChroma];

    if (count >= pixelCount / 2) {
      break;
    }
  }

  // Summed-area tables, so averages over any square are read in constant
  // time.
  const stride = width + 1;
  const lumIntegral = new Float64Array(stride * (height + 1));
  const chromaIntegral = new Float64Array(stride * (height + 1));

  for (let y = 0; y < height; y++) {
    let lumRow = 0;
    let chromaRow = 0;

    for (let x = 0; x < width; x++) {
      lumRow += luminance[y * width + x];
      chromaRow += chroma[y * width + x];

      lumIntegral[(y + 1) * stride + (x + 1)] = lumIntegral[y * stride + (x + 1)] + lumRow;
      chromaIntegral[(y + 1) * stride + (x + 1)] = chromaIntegral[y * stride + (x + 1)] + chromaRow;
    }
  }

  const boxMean = (table: Float64Array, x0: number, y0: number, x1: number, y1: number) =>
    (table[(y1 + 1) * stride + (x1 + 1)] -
      table[y0 * stride + (x1 + 1)] -
      table[(y1 + 1) * stride + x0] +
      table[y0 * stride + x0]) /
    ((x1 - x0 + 1) * (y1 - y0 + 1));

  const radius = Math.max(8, Math.round(Math.max(width, height) / 32));

  const marked = new Uint8Array(pixelCount);

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);
    const sy0 = Math.max(0, y - 1);
    const sy1 = Math.min(height - 1, y + 1);

    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);
      const sx0 = Math.max(0, x - 1);
      const sx1 = Math.min(width - 1, x + 1);

      // A 3x3 average smooths out camera noise and paper grain.
      const localMean = boxMean(lumIntegral, x0, y0, x1, y1);
      const value = boxMean(lumIntegral, sx0, sy0, sx1, sy1);
      const difference = localMean - value;

      const isDarker = difference >= MIN_DARKNESS_CONTRAST && difference >= localMean * LOCAL_DARKNESS_THRESHOLD;

      const isColoured = boxMean(chromaIntegral, sx0, sy0, sx1, sy1) >= paperChroma + MIN_EXTRA_COLOUR;

      if (isDarker || isColoured) {
        marked[y * width + x] = 1;
      }
    }
  }

  return marked;
};

/**
 * Clears long straight horizontal and vertical runs, such as the lines of
 * ruled paper or the edge of the page against a table.
 */
const clearLongLines = (marked: Uint8Array, width: number, height: number) => {
  const minRow = Math.ceil(width * LONG_LINE_SHARE);
  const minColumn = Math.ceil(height * LONG_LINE_SHARE);

  const toClear: number[] = [];

  for (let y = 0; y < height; y++) {
    let start = -1;

    for (let x = 0; x <= width; x++) {
      const on = x < width && marked[y * width + x] === 1;

      if (on && start < 0) {
        start = x;
      } else if (!on && start >= 0) {
        if (x - start >= minRow) {
          for (let i = start; i < x; i++) {
            toClear.push(y * width + i);
          }
        }

        start = -1;
      }
    }
  }

  for (let x = 0; x < width; x++) {
    let start = -1;

    for (let y = 0; y <= height; y++) {
      const on = y < height && marked[y * width + x] === 1;

      if (on && start < 0) {
        start = y;
      } else if (!on && start >= 0) {
        if (y - start >= minColumn) {
          for (let i = start; i < y; i++) {
            toClear.push(i * width + x);
          }
        }

        start = -1;
      }
    }
  }

  for (const p of toClear) {
    marked[p] = 0;
  }
};

/**
 * Splits the marked pixels into connected groups.
 */
const findGroups = (marked: Uint8Array, width: number, height: number) => {
  const pixelCount = width * height;
  const seen = new Uint8Array(pixelCount);
  const stack = new Int32Array(pixelCount);
  const groups: Group[] = [];

  for (let start = 0; start < pixelCount; start++) {
    if (marked[start] === 0 || seen[start] === 1) {
      continue;
    }

    const group: Group = {
      size: 0,
      minX: width,
      minY: height,
      maxX: -1,
      maxY: -1,
      touchesBorder: false,
    };

    let top = 0;

    stack[top++] = start;
    seen[start] = 1;

    while (top > 0) {
      const p = stack[--top];
      const x = p % width;
      const y = (p - x) / width;

      group.size++;
      group.minX = Math.min(group.minX, x);
      group.maxX = Math.max(group.maxX, x);
      group.minY = Math.min(group.minY, y);
      group.maxY = Math.max(group.maxY, y);

      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
        group.touchesBorder = true;
      }

      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;

        if (ny < 0 || ny >= height) {
          continue;
        }

        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;

          if (nx < 0 || nx >= width) {
            continue;
          }

          const n = ny * width + nx;

          if (marked[n] === 1 && seen[n] === 0) {
            seen[n] = 1;
            stack[top++] = n;
          }
        }
      }
    }

    groups.push(group);
  }

  return groups;
};

/**
 * Distance between two rectangles, 0 when they overlap.
 */
const rectDistance = (a: Group, minX: number, minY: number, maxX: number, maxY: number) => {
  const dx = Math.max(0, minX - a.maxX, a.minX - maxX);
  const dy = Math.max(0, minY - a.maxY, a.minY - maxY);

  return Math.hypot(dx, dy);
};

/**
 * Returns the rectangle to crop the image to, in pixels of the given image
 * data, or null when the image should be used as it is.
 */
export const findSignatureCropRect = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
): SignatureCropRect | null => {
  if (width < 8 || height < 8) {
    return null;
  }

  if (hasTransparentBackground(data)) {
    return findTransparentImageCrop(data, width, height);
  }

  const marked = markStandoutPixels(data, width, height);

  clearLongLines(marked, width, height);

  let markedCount = 0;

  for (let p = 0; p < marked.length; p++) {
    markedCount += marked[p];
  }

  // Nothing stands out, or so much does that the paper can't be told apart.
  if (markedCount === 0 || markedCount / (width * height) > MAX_MARKED_SHARE) {
    return null;
  }

  const groups = findGroups(marked, width, height).filter((group) => group.size >= MIN_GROUP_PIXELS);

  // Start from the largest group that doesn't touch the photo's edge. Groups
  // on the edge are usually shadows, the table or the page's edge.
  const main = groups
    .filter((group) => !group.touchesBorder)
    .reduce<Group | null>((best, group) => (!best || group.size > best.size ? group : best), null);

  if (!main) {
    return null;
  }

  let { minX, minY, maxX, maxY } = main;

  const included = new Set<Group>([main]);

  let changed = true;

  while (changed) {
    changed = false;

    const reach = Math.max(maxX - minX + 1, maxY - minY + 1) * NEAR_DISTANCE_SHARE;

    for (const group of groups) {
      if (included.has(group)) {
        continue;
      }

      const isNear = group.size >= main.size * NEAR_MIN_SIZE_SHARE && rectDistance(group, minX, minY, maxX, maxY) <= reach;

      const isLarge = !group.touchesBorder && group.size >= main.size * LARGE_GROUP_SHARE;

      // A group on the photo's edge that spans much of the photo is the page's
      // edge, the table or a shadow, never part of the stamp.
      const isFrame =
        group.touchesBorder &&
        (group.maxX - group.minX + 1 > width * FRAME_SHARE || group.maxY - group.minY + 1 > height * FRAME_SHARE);

      if ((isNear || isLarge) && !isFrame) {
        included.add(group);

        minX = Math.min(minX, group.minX);
        minY = Math.min(minY, group.minY);
        maxX = Math.max(maxX, group.maxX);
        maxY = Math.max(maxY, group.maxY);

        changed = true;
      }
    }
  }

  const rect = padRect(minX, minY, maxX, maxY, width, height);

  return isWorthCropping(rect, width, height) ? rect : null;
};
