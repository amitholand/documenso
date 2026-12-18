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
const NEAR_CORE_SHARE = 0.05;
const LARGE_MIN_AREA_SHARE = 0.0006;

/**
 * A group that touches the photo's edge and spans more than this share of
 * its width or height is treated as a page edge, table or shadow.
 */
const FRAME_SHARE = 0.5;

/**
 * A group at the sheet's skipped edge starts the crop only when it is this many
 * times larger than the largest group away from the edges.
 */
const SHEET_EDGE_MAIN_FACTOR = 3;

/**
 * A large group at an edge is still taken for a stamp when it is at most
 * STAMP_MAX_ASPECT times longer than wide and fills at most STAMP_MAX_FILL of
 * its box.
 */
const STAMP_MAX_ASPECT = 2.5;
const STAMP_MAX_FILL = 0.4;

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

/**
 * When the photo shows a sheet of paper on a darker background (a table, a
 * carpet, a hand), only the sheet is searched. The sheet must cover between
 * these shares of the photo, and be at least PAPER_MIN_CONTRAST brighter than
 * what is around it. Its outer PAPER_EDGE_SHARE (of the photo's shorter
 * side) is skipped, since the sheet's edge and its shadow stand out too.
 */
const PAPER_MIN_AREA_SHARE = 0.08;
const PAPER_MAX_AREA_SHARE = 0.92;
const PAPER_MIN_CONTRAST = 30;
const PAPER_EDGE_SHARE = 0.02;

/**
 * A group no thicker than this share of the photo's shorter side (at least
 * MIN_THIN_PIXELS) that is THIN_LINE_RATIO times longer than it is thick is a
 * piece of a printed line, such as the faint rules of notebook paper or its
 * margin line, and is ignored.
 */
const THIN_LINE_SHARE = 0.012;
const MIN_THIN_PIXELS = 3;
const THIN_LINE_RATIO = 2.5;
const SLANTED_LINE_MIN_LENGTH = 8;
const SLANTED_LINE_MAX_SLOPE = 0.1;
const SLANTED_LINE_MAX_FILL = 1.2;

/**
 * In a line-shaped group, a stretch at least LINE_MIN_STRETCH times the
 * thin-line limit long, where the group is no thicker than LINE_THICKNESS_FACTOR
 * times its typical thickness (and at least LINE_MIN_THICKNESS pixels), is a
 * printed line.
 */
const LINE_MIN_STRETCH = 4;
const LINE_THICKNESS_FACTOR = 1.5;
const LINE_MIN_THICKNESS = 3;
const LINE_MAX_THICKNESS_SHARE = 0.8;

/**
 * A short line-shaped group is a leftover piece of a printed line when at
 * least this share of it is made of line slices.
 */
const LINE_PIECE_SHARE = 0.6;

/**
 * A row (or column) belongs to a printed line when at least RULED_MIN_COVERAGE
 * of it is marked, spread over at least all but one of RULED_BINS equal parts
 * of the sheet. A band of such rows no taller than RULED_BAND_FACTOR times the
 * thin-line limit is a printed line.
 */
const RULED_MIN_COVERAGE = 0.2;
const RULED_BINS = 5;
const RULED_BAND_FACTOR = 1.5;
const RULED_MIN_RUN = 2;

export type SignatureCropRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type Group = {
  /** Number of the group in the label map that findGroups fills in. */
  label: number;
  size: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  touchesBorder: boolean;
  /** Touches the edge of the photo itself, not only the skipped edge of a sheet. */
  touchesPhotoEdge: boolean;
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

type Region = {
  inside: Uint8Array;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  area: number;
  margin: number;
};

const computeLuminance = (data: Uint8ClampedArray, pixelCount: number) => {
  const luminance = new Float32Array(pixelCount);

  for (let p = 0, i = 0; p < pixelCount; p++, i += 4) {
    luminance[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }

  return luminance;
};

/**
 * Otsu's method: the brightness that best splits the pixels into a dark and a
 * bright class.
 */
const findBrightnessSplit = (luminance: Float32Array) => {
  const histogram = new Float64Array(256);

  for (let p = 0; p < luminance.length; p++) {
    histogram[Math.min(255, Math.round(luminance[p]))]++;
  }

  let total = 0;

  for (let v = 0; v < 256; v++) {
    total += v * histogram[v];
  }

  let darkCount = 0;
  let darkSum = 0;
  let best = 0;
  let split = 128;

  for (let v = 0; v < 256; v++) {
    darkCount += histogram[v];

    if (darkCount === 0) {
      continue;
    }

    const brightCount = luminance.length - darkCount;

    if (brightCount === 0) {
      break;
    }

    darkSum += v * histogram[v];

    const difference = darkSum / darkCount - (total - darkSum) / brightCount;
    const score = darkCount * brightCount * difference * difference;

    if (score > best) {
      best = score;
      split = v;
    }
  }

  return split;
};

/**
 * Shrinks (or, with grow, widens) a mask by a square of the given radius.
 */
const morph = (mask: Uint8Array, width: number, height: number, radius: number, grow: boolean) => {
  if (radius <= 0) {
    return mask.slice();
  }

  const stride = width + 1;
  const integral = new Int32Array(stride * (height + 1));

  for (let y = 0; y < height; y++) {
    let row = 0;

    for (let x = 0; x < width; x++) {
      row += mask[y * width + x];
      integral[(y + 1) * stride + (x + 1)] = integral[y * stride + (x + 1)] + row;
    }
  }

  const out = new Uint8Array(width * height);

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);

    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);

      const sum =
        integral[(y1 + 1) * stride + (x1 + 1)] -
        integral[y0 * stride + (x1 + 1)] -
        integral[(y1 + 1) * stride + x0] +
        integral[y0 * stride + x0];

      // Outside the photo counts as not paper when shrinking.
      const full = (2 * radius + 1) * (2 * radius + 1);

      out[y * width + x] = grow ? (sum > 0 ? 1 : 0) : sum === full ? 1 : 0;
    }
  }

  return out;
};

/**
 * Averages each pixel with its square neighbourhood of the given radius.
 */
const blur = (values: Float32Array, width: number, height: number, radius: number) => {
  const stride = width + 1;
  const integral = new Float64Array(stride * (height + 1));

  for (let y = 0; y < height; y++) {
    let row = 0;

    for (let x = 0; x < width; x++) {
      row += values[y * width + x];
      integral[(y + 1) * stride + (x + 1)] = integral[y * stride + (x + 1)] + row;
    }
  }

  const out = new Float32Array(width * height);

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);

    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);

      out[y * width + x] =
        (integral[(y1 + 1) * stride + (x1 + 1)] -
          integral[y0 * stride + (x1 + 1)] -
          integral[(y1 + 1) * stride + x0] +
          integral[y0 * stride + x0]) /
        ((x1 - x0 + 1) * (y1 - y0 + 1));
    }
  }

  return out;
};

/**
 * Returns the mask of the convex outline around the pixels that are not
 * marked as outside.
 */
const fillConvexOutline = (outside: Uint8Array, width: number, height: number) => {
  // Each row's leftmost and rightmost pixel, in order of y.
  const points: Array<[number, number]> = [];

  for (let y = 0; y < height; y++) {
    let first = -1;
    let last = -1;

    for (let x = 0; x < width; x++) {
      if (outside[y * width + x] === 0) {
        if (first < 0) first = x;
        last = x;
      }
    }

    if (first >= 0) {
      points.push([first, y], [last, y]);
    }
  }

  const filled = new Uint8Array(width * height);

  if (points.length === 0) {
    return filled;
  }

  // Andrew's monotone chain, on points sorted by x then y.
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  const lower: Array<[number, number]> = [];

  for (const point of points) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) lower.pop();
    lower.push(point);
  }

  const upper: Array<[number, number]> = [];

  for (let i = points.length - 1; i >= 0; i--) {
    const point = points[i];

    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) upper.pop();
    upper.push(point);
  }

  const hull = lower.slice(0, -1).concat(upper.slice(0, -1));

  // Fill each row between where the outline crosses it.
  for (let y = 0; y < height; y++) {
    let left = Infinity;
    let right = -Infinity;

    for (let i = 0; i < hull.length; i++) {
      const [x0, y0] = hull[i];
      const [x1, y1] = hull[(i + 1) % hull.length];

      if (y < Math.min(y0, y1) || y > Math.max(y0, y1)) {
        continue;
      }

      if (y0 === y1) {
        left = Math.min(left, x0, x1);
        right = Math.max(right, x0, x1);
      } else {
        const x = x0 + ((y - y0) * (x1 - x0)) / (y1 - y0);

        left = Math.min(left, x);
        right = Math.max(right, x);
      }
    }

    if (left > right) {
      continue;
    }

    for (let x = Math.max(0, Math.ceil(left)); x <= Math.min(width - 1, Math.floor(right)); x++) {
      filled[y * width + x] = 1;
    }
  }

  return filled;
};

/**
 * Finds a sheet of paper lying on a darker background, and returns its inner
 * part. Returns null when the photo is all paper, or no sheet stands out
 * clearly, in which case the whole photo is searched as before.
 */
const findPaper = (rawLuminance: Float32Array, width: number, height: number): Region | null => {
  const pixelCount = width * height;
  const shortSide = Math.min(width, height);

  // Blur first, so thin dark marks on the sheet (ruled lines, writing) don't
  // split it into strips.
  const luminance = blur(rawLuminance, width, height, Math.max(2, Math.round(shortSide * 0.015)));
  const split = findBrightnessSplit(luminance);

  const bright = new Uint8Array(pixelCount);

  for (let p = 0; p < pixelCount; p++) {
    bright[p] = luminance[p] > split ? 1 : 0;
  }

  // Shrinking first cuts thin bright bridges, such as light threads of a
  // carpet that touch the sheet.
  const bridge = Math.max(1, Math.round(shortSide * 0.01));
  const core = morph(bright, width, height, bridge, false);

  // The largest bright patch is the sheet.
  const label = new Int32Array(pixelCount).fill(-1);
  const stack = new Int32Array(pixelCount);
  let bestLabel = -1;
  let bestSize = 0;
  let nextLabel = 0;

  for (let start = 0; start < pixelCount; start++) {
    if (core[start] === 0 || label[start] >= 0) {
      continue;
    }

    let top = 0;
    let size = 0;

    stack[top++] = start;
    label[start] = nextLabel;

    while (top > 0) {
      const p = stack[--top];
      const x = p % width;

      size++;

      const neighbours = [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, p - width, p + width];

      for (const n of neighbours) {
        if (n >= 0 && n < pixelCount && core[n] === 1 && label[n] < 0) {
          label[n] = nextLabel;
          stack[top++] = n;
        }
      }
    }

    if (size > bestSize) {
      bestSize = size;
      bestLabel = nextLabel;
    }

    nextLabel++;
  }

  if (bestLabel < 0) {
    return null;
  }

  // Fill the sheet's holes (the stamp and any writing) by flooding the
  // background in from the photo's edge.
  const outside = new Uint8Array(pixelCount);
  let top = 0;

  const pushOutside = (p: number) => {
    if (label[p] !== bestLabel && outside[p] === 0) {
      outside[p] = 1;
      stack[top++] = p;
    }
  };

  for (let x = 0; x < width; x++) {
    pushOutside(x);
    pushOutside((height - 1) * width + x);
  }

  for (let y = 0; y < height; y++) {
    pushOutside(y * width);
    pushOutside(y * width + width - 1);
  }

  while (top > 0) {
    const p = stack[--top];
    const x = p % width;

    if (x > 0) pushOutside(p - 1);
    if (x < width - 1) pushOutside(p + 1);
    if (p >= width) pushOutside(p - width);
    if (p < pixelCount - width) pushOutside(p + width);
  }

  // A sheet is a convex shape. Filling its convex outline also takes in a
  // stamp that reaches the sheet's edge and cuts into its outline.
  const sheet = fillConvexOutline(outside, width, height);
  let sheetArea = 0;
  let sheetSum = 0;
  let outsideSum = 0;

  for (let p = 0; p < pixelCount; p++) {
    if (sheet[p] === 1) {
      sheetArea++;
      sheetSum += luminance[p];
    } else {
      outsideSum += luminance[p];
    }
  }

  const areaShare = sheetArea / pixelCount;

  if (areaShare < PAPER_MIN_AREA_SHARE || areaShare > PAPER_MAX_AREA_SHARE) {
    return null;
  }

  // Compare the sheet's typical brightness with its surroundings, leaving out
  // the dark stamp inside it.
  const sheetBrightness = sheetSum / sheetArea;
  const outsideBrightness = outsideSum / (pixelCount - sheetArea);

  if (sheetBrightness - outsideBrightness < PAPER_MIN_CONTRAST) {
    return null;
  }

  // The core was shrunk by `bridge`; shrink the filled sheet by the edge
  // margin on top of that.
  const edgeMargin = Math.max(1, Math.round(shortSide * PAPER_EDGE_SHARE));
  const inside = morph(sheet, width, height, edgeMargin, false);

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let area = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (inside[y * width + x] === 1) {
        area++;
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }
  }

  if (area === 0) {
    return null;
  }

  return { inside, minX, minY, maxX, maxY, area, margin: edgeMargin + bridge };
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
const clearLongLines = (
  marked: Uint8Array,
  width: number,
  height: number,
  areaWidth = width,
  areaHeight = height,
) => {
  const minRow = Math.ceil(areaWidth * LONG_LINE_SHARE);
  const minColumn = Math.ceil(areaHeight * LONG_LINE_SHARE);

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
 * Clears the printed lines of ruled paper. A line shows as a thin band of
 * rows (or columns) with marked pixels spread across the whole sheet, even
 * where the lighting breaks it into pieces. A stamp's text also fills rows,
 * but only across the stamp, and in a band much taller than a printed line.
 */
const clearRuledLines = (
  marked: Uint8Array,
  width: number,
  height: number,
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  thinLimit: number,
) => {
  const maxBand = Math.ceil(thinLimit * RULED_BAND_FACTOR);
  const minRun = thinLimit * RULED_MIN_RUN;

  const clearBands = (horizontal: boolean) => {
    const lineStart = horizontal ? bounds.minY : bounds.minX;
    const lineEnd = horizontal ? bounds.maxY : bounds.maxX;
    const spanStart = horizontal ? bounds.minX : bounds.minY;
    const spanEnd = horizontal ? bounds.maxX : bounds.maxY;
    const span = spanEnd - spanStart + 1;

    const at = (line: number, pos: number) => (horizontal ? line * width + pos : pos * width + line);

    const isRuled = (line: number) => {
      const bins = new Uint32Array(RULED_BINS);
      let count = 0;

      for (let pos = spanStart; pos <= spanEnd; pos++) {
        if (marked[at(line, pos)] === 1) {
          count++;
          bins[Math.min(RULED_BINS - 1, Math.floor(((pos - spanStart) * RULED_BINS) / span))]++;
        }
      }

      const filledBins = bins.filter((n) => n > 0).length;

      return count >= span * RULED_MIN_COVERAGE && filledBins >= RULED_BINS - 1;
    };

    let bandStart = -1;

    for (let line = lineStart; line <= lineEnd + 1; line++) {
      const ruled = line <= lineEnd && isRuled(line);

      if (ruled && bandStart < 0) {
        bandStart = line;
      } else if (!ruled && bandStart >= 0) {
        if (line - bandStart <= maxBand) {
          // Clear the long runs in the band (widened by a pixel each side, for
          // the line's soft edges). Short runs are kept: they are the strokes
          // of letters that the line passes through or runs next to.
          for (let l = Math.max(lineStart, bandStart - 1); l <= Math.min(lineEnd, line); l++) {
            let runStart = -1;

            for (let pos = spanStart; pos <= spanEnd + 1; pos++) {
              const on = pos <= spanEnd && marked[at(l, pos)] === 1;

              if (on && runStart < 0) {
                runStart = pos;
              } else if (!on && runStart >= 0) {
                if (pos - runStart >= minRun) {
                  for (let q = runStart; q < pos; q++) {
                    marked[at(l, q)] = 0;
                  }
                }

                runStart = -1;
              }
            }
          }
        }

        bandStart = -1;
      }
    }
  };

  clearBands(true);
  clearBands(false);
};

/**
 * Splits the marked pixels into connected groups.
 */
const findGroups = (
  marked: Uint8Array,
  width: number,
  height: number,
  labels: Int32Array,
  inside?: Uint8Array,
) => {
  const pixelCount = width * height;
  const seen = new Uint8Array(pixelCount);
  const stack = new Int32Array(pixelCount);
  const groups: Group[] = [];

  for (let start = 0; start < pixelCount; start++) {
    if (marked[start] === 0 || seen[start] === 1) {
      continue;
    }

    const group: Group = {
      label: groups.length,
      size: 0,
      minX: width,
      minY: height,
      maxX: -1,
      maxY: -1,
      touchesBorder: false,
      touchesPhotoEdge: false,
    };

    let top = 0;

    stack[top++] = start;
    seen[start] = 1;

    while (top > 0) {
      const p = stack[--top];
      const x = p % width;
      const y = (p - x) / width;

      labels[p] = group.label;
      group.size++;
      group.minX = Math.min(group.minX, x);
      group.maxX = Math.max(group.maxX, x);
      group.minY = Math.min(group.minY, y);
      group.maxY = Math.max(group.maxY, y);

      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
        group.touchesBorder = true;
        group.touchesPhotoEdge = true;
      } else if (
        inside &&
        (inside[p - 1] === 0 || inside[p + 1] === 0 || inside[p - width] === 0 || inside[p + width] === 0)
      ) {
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

  // When the photo shows a sheet on a table or carpet, search only the sheet.
  const paper = findPaper(computeLuminance(data, width * height), width, height);

  const areaWidth = paper ? paper.maxX - paper.minX + 1 : width;
  const areaHeight = paper ? paper.maxY - paper.minY + 1 : height;
  const area = paper ? paper.area : width * height;

  if (paper) {
    for (let p = 0; p < marked.length; p++) {
      marked[p] &= paper.inside[p];
    }
  }

  clearLongLines(marked, width, height, areaWidth, areaHeight);

  const thinLimit = Math.max(MIN_THIN_PIXELS, Math.round(Math.min(width, height) * THIN_LINE_SHARE));

  clearRuledLines(marked, width, height, paper ?? { minX: 0, minY: 0, maxX: width - 1, maxY: height - 1 }, thinLimit);

  let markedCount = 0;

  for (let p = 0; p < marked.length; p++) {
    markedCount += marked[p];
  }

  // Nothing stands out, or so much does that the paper can't be told apart.
  if (markedCount === 0 || markedCount / area > MAX_MARKED_SHARE) {
    return null;
  }

  const labels = new Int32Array(width * height).fill(-1);

  const isLineShaped = (group: Group) => {
    const groupWidth = group.maxX - group.minX + 1;
    const groupHeight = group.maxY - group.minY + 1;
    const thickness = Math.min(groupWidth, groupHeight);
    const length = Math.max(groupWidth, groupHeight);

    if (thickness <= thinLimit && length >= thickness * THIN_LINE_RATIO) {
      return true;
    }

    // A printed line in a photo taken at a slight angle: long, nearly level,
    // and no more pixels than a line of that length would have.
    return (
      length >= thinLimit * SLANTED_LINE_MIN_LENGTH &&
      thickness <= length * SLANTED_LINE_MAX_SLOPE + thinLimit &&
      group.size <= length * thinLimit * SLANTED_LINE_MAX_FILL
    );
  };

  // Erases the printed lines in a line-shaped group. Along the group (its
  // columns when it lies level, its rows when it stands upright), a printed
  // line is a long stretch where the group is no thicker than usual. Letters
  // and stamp marks are thicker, and the gaps between letters are short, so
  // the stamp is kept, also when a printed line runs into it.
  const eraseLineStretches = (group: Group, erase = true) => {
    const isLevel = group.maxX - group.minX >= group.maxY - group.minY;
    const [outerStart, outerEnd, innerStart, innerEnd] = isLevel
      ? [group.minX, group.maxX, group.minY, group.maxY]
      : [group.minY, group.maxY, group.minX, group.maxX];
    const at = (outer: number, inner: number) => (isLevel ? inner * width + outer : outer * width + inner);

    const sliceCount = outerEnd - outerStart + 1;
    const counts = new Int32Array(sliceCount);
    const firsts = new Int32Array(sliceCount);
    const lasts = new Int32Array(sliceCount);

    for (let outer = outerStart; outer <= outerEnd; outer++) {
      const i = outer - outerStart;

      firsts[i] = -1;

      for (let inner = innerStart; inner <= innerEnd; inner++) {
        if (labels[at(outer, inner)] === group.label) {
          counts[i]++;

          if (firsts[i] < 0) firsts[i] = inner;
          lasts[i] = inner;
        }
      }
    }

    const sorted = Array.from(counts).sort((a, b) => a - b);
    // A printed line is thinner than letters: at most a share of the
    // thin-line limit, however thick the group typically is.
    const lineLimit = Math.max(
      LINE_MIN_THICKNESS,
      Math.min(sorted[Math.floor(sorted.length / 2)] * LINE_THICKNESS_FACTOR, thinLimit * LINE_MAX_THICKNESS_SHARE),
    );
    const minStretch = thinLimit * LINE_MIN_STRETCH;

    // A slice belongs to a line when the group is thin there, in one piece,
    // and in line with the slice before it. Letters break one of these.
    const isLineSlice = (i: number) => {
      if (counts[i] === 0 || counts[i] > lineLimit || lasts[i] - firsts[i] + 1 !== counts[i]) {
        return false;
      }

      if (i === 0 || counts[i - 1] === 0) {
        return true;
      }

      return Math.abs(firsts[i] + lasts[i] - firsts[i - 1] - lasts[i - 1]) <= 2;
    };

    if (!erase) {
      let lineSlices = 0;

      for (let i = 0; i < counts.length; i++) {
        if (isLineSlice(i)) lineSlices++;
      }

      return lineSlices / counts.length;
    }

    let start = -1;

    for (let i = 0; i <= counts.length; i++) {
      const thin = i < counts.length && isLineSlice(i);

      if (thin && start < 0) {
        start = i;
      } else if (!thin && start >= 0) {
        if (i - start >= minStretch) {
          for (let outer = outerStart + start; outer < outerStart + i; outer++) {
            for (let inner = innerStart; inner <= innerEnd; inner++) {
              const p = at(outer, inner);

              if (labels[p] === group.label) marked[p] = 0;
            }
          }
        }

        start = -1;
      }
    }

    return 0;
  };

  let lineCandidates = findGroups(marked, width, height, labels, paper?.inside);
  let erased = false;

  for (const group of lineCandidates) {
    if (group.size >= MIN_GROUP_PIXELS && isLineShaped(group)) {
      eraseLineStretches(group);
      erased = true;
    }
  }

  if (erased) {
    labels.fill(-1);
    lineCandidates = findGroups(marked, width, height, labels, paper?.inside);
  }

  // What is left of the printed lines is dropped too: short line-shaped pieces
  // that are made of line slices.
  const groups = lineCandidates.filter(
    (group) =>
      group.size >= MIN_GROUP_PIXELS &&
      !(isLineShaped(group) && eraseLineStretches(group, false) >= LINE_PIECE_SHARE),
  );

  // A group on the photo's edge that spans much of the photo is the page's
  // edge, the table or a shadow, never part of the stamp. A large stamp that
  // reaches the edge is told apart by its shape: about as wide as it is tall,
  // and mostly hollow (a ring, a frame around letters), where an edge or a
  // table is long or solid.
  const isFrame = (group: Group) => {
    const groupWidth = group.maxX - group.minX + 1;
    const groupHeight = group.maxY - group.minY + 1;

    if (!group.touchesBorder || (groupWidth <= areaWidth * FRAME_SHARE && groupHeight <= areaHeight * FRAME_SHARE)) {
      return false;
    }

    const isStampShaped =
      Math.max(groupWidth, groupHeight) <= Math.min(groupWidth, groupHeight) * STAMP_MAX_ASPECT &&
      group.size <= groupWidth * groupHeight * STAMP_MAX_FILL;

    return !isStampShaped;
  };

  const largest = (candidates: Group[]) =>
    candidates.reduce<Group | null>((best, group) => (!best || group.size > best.size ? group : best), null);

  // Start from the largest group that doesn't touch the photo's edge. Groups
  // on the edge are usually shadows, the table or the page's edge. A stamp
  // that reaches the sheet's edge touches the skipped edge of the sheet, so it
  // may start the crop too, when it is clearly the largest mark.
  const inner = largest(groups.filter((group) => !group.touchesBorder));
  const atSheetEdge = largest(groups.filter((group) => !group.touchesPhotoEdge && group.touchesBorder && !isFrame(group)));

  const main = atSheetEdge && (!inner || atSheetEdge.size > inner.size * SHEET_EDGE_MAIN_FACTOR) ? atSheetEdge : inner;

  if (!main) {
    return null;
  }

  // Specks (paper grain, leftovers of printed lines) are never large, however
  // small the main group is.
  const minLargeSize = width * height * LARGE_MIN_AREA_SHARE;

  // The crop grows to every group that joins. The core, which decides what
  // counts as near, grows only with sizeable groups, so a trail of specks
  // (paper grain, leftovers of printed lines) can't lead it across the page.
  let { minX, minY, maxX, maxY } = main;
  const core = { minX, minY, maxX, maxY };

  const included = new Set<Group>([main]);

  let changed = true;

  while (changed) {
    changed = false;

    const reach = Math.max(core.maxX - core.minX + 1, core.maxY - core.minY + 1) * NEAR_DISTANCE_SHARE;

    for (const group of groups) {
      if (included.has(group)) {
        continue;
      }

      const isNear =
        group.size >= main.size * NEAR_MIN_SIZE_SHARE &&
        rectDistance(group, core.minX, core.minY, core.maxX, core.maxY) <= reach;

      const isLarge =
        !group.touchesBorder && group.size >= main.size * LARGE_GROUP_SHARE && group.size >= minLargeSize;

      if ((isNear || isLarge) && !isFrame(group)) {
        included.add(group);

        minX = Math.min(minX, group.minX);
        minY = Math.min(minY, group.minY);
        maxX = Math.max(maxX, group.maxX);
        maxY = Math.max(maxY, group.maxY);

        if (isLarge || group.size >= main.size * NEAR_CORE_SHARE) {
          core.minX = Math.min(core.minX, group.minX);
          core.minY = Math.min(core.minY, group.minY);
          core.maxX = Math.max(core.maxX, group.maxX);
          core.maxY = Math.max(core.maxY, group.maxY);

          changed = true;
        }
      }
    }
  }

  // The sheet's edge was skipped. When the stamp reaches it (a stamp at the
  // very edge of the page, or partly off it), widen the crop over the edge so
  // none of the stamp is cut off.
  if (paper) {
    const reach = paper.margin + 1;

    if (minX - reach <= paper.minX) minX = Math.max(0, minX - reach);
    if (minY - reach <= paper.minY) minY = Math.max(0, minY - reach);
    if (maxX + reach >= paper.maxX) maxX = Math.min(width - 1, maxX + reach);
    if (maxY + reach >= paper.maxY) maxY = Math.min(height - 1, maxY + reach);
  }

  const rect = padRect(minX, minY, maxX, maxY, width, height);

  return isWorthCropping(rect, width, height) ? rect : null;
};
