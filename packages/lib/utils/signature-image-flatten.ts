/**
 * Removes the paper from a photo of a stamp, so only the ink is left on a
 * transparent background.
 *
 * This is the usual flat-field correction used for scanned documents: the
 * paper's colour is estimated everywhere from a small, smoothed copy of the
 * photo (a median filter removes the ink, a blur removes the grain), and each
 * pixel is divided by it. What stays darker than the paper is ink. Its
 * darkness becomes its opacity, and its own colour is kept.
 *
 * The function is pure, so it runs the same in the browser and in tests.
 */

/** The paper is estimated on a copy this many times smaller. */
const PAPER_SCALE = 8;
/** Median filter over the small copy, in pixels (removes the ink). */
const PAPER_MEDIAN_RADIUS = 3;
/** Blur over the small copy (removes grain and JPEG blocks). */
const PAPER_BLUR_SIGMA = 3;

/**
 * Darkness below the paper, relative to it, where ink starts to show and
 * where it is fully opaque.
 */
const INK_START = 0.08;
const INK_FULL = 0.3;

/**
 * Solid ink is deepened by this power, so thin strokes don't print lighter on
 * white than they did on the grey paper of the photo.
 */
const INK_DEPTH = 1.3;

/**
 * A clean result has its ink in a few large marks. Shadows, a table or a
 * busy background leave many tiny marks around them. More tiny marks than
 * this, per million pixels, means the photo didn't come out clean.
 */
const MAX_STRAY_MARKS_PER_MEGAPIXEL = 300;
/** A mark smaller than this share of the largest one counts as tiny. */
const STRAY_MARK_SHARE = 0.02;

const MIN_SIDE = 16;

/** Opacity below which a pixel is too faint to show in print. */
const VISIBLE_ALPHA = 32;

export type StampImageCleanup = {
  /** The image with the paper made transparent, or the input when unchanged. */
  data: Uint8ClampedArray;
  /** False when the image was left as it is. */
  changed: boolean;
  /** True when the result still carries marks of shadow or background. */
  needsBetterPhoto: boolean;
  /** Tiny stray marks per million pixels: 0 for a clean result. */
  strayMarkDensity: number;
};

/**
 * Whether an image already has a transparent background (more than 1% of its
 * pixels see-through), like a drawn signature or a prepared PNG.
 */
export const hasTransparentBackground = (data: Uint8ClampedArray) => {
  const pixels = data.length / 4;
  let transparent = 0;

  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 250) {
      transparent++;
    }
  }

  return pixels > 0 && transparent / pixels > 0.01;
};

const median = (values: Float32Array, count: number) => {
  const window = values.subarray(0, count).sort();

  return window[count >> 1];
};

/** The paper's colour at every pixel, three channels a pixel. */
const estimatePaper = (data: Uint8ClampedArray, width: number, height: number) => {
  const w = Math.max(1, Math.floor(width / PAPER_SCALE));
  const h = Math.max(1, Math.floor(height / PAPER_SCALE));
  const stepX = width / w;
  const stepY = height / h;

  const small = [new Float32Array(w * h), new Float32Array(w * h), new Float32Array(w * h)];

  // Box-average down to the small copy.
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * stepY);
    const y1 = Math.floor((y + 1) * stepY);

    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * stepX);
      const x1 = Math.floor((x + 1) * stepX);
      const sum = [0, 0, 0];

      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * width + xx) * 4;

          sum[0] += data[i];
          sum[1] += data[i + 1];
          sum[2] += data[i + 2];
        }
      }

      const count = (y1 - y0) * (x1 - x0);

      for (let c = 0; c < 3; c++) {
        small[c][y * w + x] = sum[c] / count;
      }
    }
  }

  const r = PAPER_MEDIAN_RADIUS;
  const window = new Float32Array((2 * r + 1) ** 2);
  const blurRadius = Math.ceil(3 * PAPER_BLUR_SIGMA);
  const kernel = Array.from({ length: 2 * blurRadius + 1 }, (_, k) =>
    Math.exp(-((k - blurRadius) ** 2) / (2 * PAPER_BLUR_SIGMA ** 2)),
  );
  const kernelSum = kernel.reduce((a, b) => a + b, 0);
  const clampX = (x: number) => Math.min(w - 1, Math.max(0, x));
  const clampY = (y: number) => Math.min(h - 1, Math.max(0, y));

  const paperSmall = small.map((channel) => {
    // Median: removes the ink, which is smaller than the window.
    const med = new Float32Array(w * h);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let n = 0;

        for (let dy = -r; dy <= r; dy++) {
          for (let dx = -r; dx <= r; dx++) {
            window[n++] = channel[clampY(y + dy) * w + clampX(x + dx)];
          }
        }

        med[y * w + x] = median(window, n);
      }
    }

    // Gaussian blur, horizontally then vertically.
    const across = new Float32Array(w * h);
    const out = new Float32Array(w * h);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0;

        for (let k = -blurRadius; k <= blurRadius; k++) {
          sum += med[y * w + clampX(x + k)] * kernel[k + blurRadius];
        }

        across[y * w + x] = sum / kernelSum;
      }
    }

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0;

        for (let k = -blurRadius; k <= blurRadius; k++) {
          sum += across[clampY(y + k) * w + x] * kernel[k + blurRadius];
        }

        out[y * w + x] = sum / kernelSum;
      }
    }

    return out;
  });

  // Scale back up, bilinearly.
  const paper = new Float32Array(width * height * 3);

  for (let y = 0; y < height; y++) {
    const fy = Math.min(h - 1, Math.max(0, (y + 0.5) / stepY - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(h - 1, y0 + 1);
    const ty = fy - y0;

    for (let x = 0; x < width; x++) {
      const fx = Math.min(w - 1, Math.max(0, (x + 0.5) / stepX - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(w - 1, x0 + 1);
      const tx = fx - x0;

      for (let c = 0; c < 3; c++) {
        const p = paperSmall[c];
        const top = p[y0 * w + x0] * (1 - tx) + p[y0 * w + x1] * tx;
        const bottom = p[y1 * w + x0] * (1 - tx) + p[y1 * w + x1] * tx;

        paper[(y * width + x) * 3 + c] = top * (1 - ty) + bottom * ty;
      }
    }
  }

  return paper;
};

/**
 * Counts the tiny opaque marks, compared with the size of the image. Ink
 * forms a few large marks; a shadow or a busy background leaves many tiny
 * ones.
 */
const countStrayMarks = (alpha: Uint8Array, width: number, height: number) => {
  const seen = new Uint8Array(width * height);
  const stack: number[] = [];
  const areas: number[] = [];

  for (let start = 0; start < alpha.length; start++) {
    if (alpha[start] <= 127 || seen[start]) {
      continue;
    }

    let area = 0;

    seen[start] = 1;
    stack.push(start);

    while (stack.length > 0) {
      const p = stack.pop() as number;
      const x = p % width;
      const y = (p - x) / width;

      area++;

      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          const q = yy * width + xx;

          if (xx >= 0 && yy >= 0 && xx < width && yy < height && alpha[q] > 127 && !seen[q]) {
            seen[q] = 1;
            stack.push(q);
          }
        }
      }
    }

    areas.push(area);
  }

  const largest = Math.max(0, ...areas);

  return areas.filter((area) => area < STRAY_MARK_SHARE * largest).length;
};

export const cleanStampImage = (data: Uint8ClampedArray, width: number, height: number): StampImageCleanup => {
  const unchanged: StampImageCleanup = { data, changed: false, needsBetterPhoto: false, strayMarkDensity: 0 };

  if (width < MIN_SIDE || height < MIN_SIDE || hasTransparentBackground(data)) {
    return unchanged;
  }

  const paper = estimatePaper(data, width, height);
  const out = new Uint8ClampedArray(data.length);
  const alpha = new Uint8Array(width * height);
  let solid = 0;

  for (let p = 0; p < width * height; p++) {
    const i = p * 4;
    let darkness = 0;

    for (let c = 0; c < 3; c++) {
      darkness = Math.max(darkness, 1 - Math.min(1, data[i + c] / Math.max(1, paper[p * 3 + c])));
    }

    const t = Math.min(1, Math.max(0, (darkness - INK_START) / (INK_FULL - INK_START)));
    const a = t * t * (3 - 2 * t);

    for (let c = 0; c < 3; c++) {
      const original = data[i + c];
      const onWhite = Math.min(255, (original / Math.max(1, paper[p * 3 + c])) * 255);

      // Solid ink keeps the darkness it has in the photo; its soft edges fade
      // to how they would look on white paper.
      const target = onWhite - a * Math.max(0, onWhite - original);
      const deeper = 255 * (target / 255) ** INK_DEPTH;

      // The colour that gives exactly that over white at this opacity.
      out[i + c] = a > 0 ? 255 - (255 - deeper) / a : 255;
    }

    alpha[p] = Math.round(a * 255);
    out[i + 3] = alpha[p];

    if (alpha[p] > 127) {
      solid++;
    }
  }

  if (solid === 0) {
    return unchanged;
  }

  const strayMarkDensity = countStrayMarks(alpha, width, height) / ((width * height) / 1e6);

  return {
    data: out,
    changed: true,
    needsBetterPhoto: strayMarkDensity > MAX_STRAY_MARKS_PER_MEGAPIXEL,
    strayMarkDensity,
  };
};

/**
 * The box around the visible ink, with a margin, or null when there is none.
 * Trimming only removes (nearly) transparent pixels, so it can't cut ink.
 */
export const findInkBounds = (data: Uint8ClampedArray, width: number, height: number, margin = 0.04) => {
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > VISIBLE_ALPHA) {
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x);
        y1 = Math.max(y1, y);
      }
    }
  }

  if (x1 < 0) {
    return null;
  }

  const pad = Math.round(margin * Math.max(x1 - x0, y1 - y0));
  const x = Math.max(0, x0 - pad);
  const y = Math.max(0, y0 - pad);

  return { x, y, width: Math.min(width, x1 + pad + 1) - x, height: Math.min(height, y1 + pad + 1) - y };
};
