/**
 * Removes the paper from a photo of a stamp, so only the stamp's ink is left
 * on a transparent background.
 *
 * A photographed stamp sits on paper that is never pure white: it is grey,
 * cream or shaded. Placed in a signed PDF, that paper shows as a tinted box
 * around the stamp, and when the PDF is printed and scanned the box turns
 * into grey haze or dots that swallow the stamp.
 *
 * For each pixel, the paper's own colour around it is estimated, and the
 * pixel is compared with it:
 * - where it matches the paper, it becomes fully transparent,
 * - where it is clearly darker or more coloured than the paper (the ink), it
 *   is kept opaque, in the ink's own colour relative to white paper,
 * - in between (the soft edges of the ink), it is partly transparent, so the
 *   stamp's edges stay smooth.
 *
 * Over white, every pixel that is kept looks as it would on white paper.
 *
 * The stamp's colours and detail are kept: only the paper is removed. Images
 * that already have a transparent background are returned unchanged.
 */

import { hasTransparentBackground } from './signature-image-crop';

/**
 * The paper is estimated in square blocks of this share of the image's
 * shorter side (at least MIN_BLOCK_PIXELS), from the pixels of each block that
 * are at least as bright as PAPER_PERCENTILE of them.
 */
const BLOCK_SHARE = 1 / 24;
const MIN_BLOCK_PIXELS = 8;
const PAPER_PERCENTILE = 0.6;

/**
 * A block darker than this share of the brightest paper in the photo is
 * taken to be covered by ink, not shaded paper.
 */
const MIN_SHADED_PAPER = 0.5;

/**
 * A block where the ink covers most of the paper reads too dark. Its estimate
 * is replaced by the brightest of its neighbours, this many blocks around.
 */
const PAPER_SPREAD_BLOCKS = 1;

/**
 * How far a pixel is from the paper, from 0 (the paper) to 1 (black): its
 * largest drop below the paper in any channel, relative to the paper's
 * brightness. Up to INK_START above
 * the paper's own spread (its grain and camera noise) the pixel is paper; at
 * INK_START + INK_RAMP and beyond it is ink.
 */
const INK_START = 0.08;
const INK_RAMP = 0.22;

/**
 * Ink is deepened by this power (1 keeps it as it is): on white paper, thin
 * strokes lose the darkness that the grey photo paper around them used to
 * add once the page is printed and scanned.
 */
const INK_DEPTH = 1.3;

/**
 * The paper's spread is measured as this many times the median deviation of
 * the pixels that are closest to the paper.
 */
const NOISE_FACTOR = 3;

/**
 * When the paper's spread is larger than this, the photo shows more than
 * paper around the stamp, and it is returned unchanged.
 */
const MAX_NOISE = 0.18;

/**
 * When the paper can't be told apart (the image is mostly ink, or almost
 * nothing differs from the paper), the image is returned unchanged.
 */
const MAX_INK_SHARE = 0.6;

/**
 * A shadow or a fold that is neither paper nor ink is left half clear, in
 * wide patches. Faded ink is half clear too, but in strokes, with clear paper
 * close by. A half-clear pixel is in a wide patch when nearly all of the
 * square around it (HAZE_WINDOW_SHARE of the image's shorter side, at least
 * MIN_HAZE_WINDOW pixels) is half clear too. When such pixels are more than
 * MAX_HAZE_RATIO of the solid ink, the photo is returned unchanged rather than
 * printing the shadow as a grey smear.
 */
const MAX_HAZE_RATIO = 0.3;
const HAZE_LOW = 0.1;
const HAZE_HIGH = 0.85;
const HAZE_WINDOW_SHARE = 1 / 40;
const MIN_HAZE_WINDOW = 9;
const WIDE_HAZE_FILL = 0.8;
const MIN_PAPER_BRIGHTNESS = 60;

export type StampBackgroundResult = {
  data: Uint8ClampedArray;
  /** False when the image was returned unchanged. */
  changed: boolean;
  /**
   * True when the photo was left unchanged because its background couldn't be
   * cleaned (a busy background, a heavy shadow, very dark paper), so another
   * photo would likely come out better. False when it needed no cleaning.
   */
  notCleanable?: boolean;
};

/**
 * Estimates the paper's colour for every pixel, per channel.
 */
const estimatePaper = (data: Uint8ClampedArray, width: number, height: number) => {
  const block = Math.max(MIN_BLOCK_PIXELS, Math.round(Math.min(width, height) * BLOCK_SHARE));
  const columns = Math.ceil(width / block);
  const rows = Math.ceil(height / block);

  // Per block: the colour of its brightest pixels (those at or above the
  // brightness that PAPER_PERCENTILE of its pixels reach). Choosing the
  // pixels by brightness, not each channel on its own, keeps the ink's strong
  // channel (the blue of a blue stamp) out of the paper's colour.
  const blockPaper = new Float32Array(columns * rows * 3);
  const histogram = new Uint32Array(256);
  const channelHistogram = new Uint32Array(256 * 3);

  const brightnessAt = (i: number) => Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);

  for (let by = 0; by < rows; by++) {
    for (let bx = 0; bx < columns; bx++) {
      histogram.fill(0);

      const x0 = bx * block;
      const y0 = by * block;
      const x1 = Math.min(width, x0 + block);
      const y1 = Math.min(height, y0 + block);
      let count = 0;

      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          histogram[brightnessAt((y * width + x) * 4)]++;
          count++;
        }
      }

      let seen = 0;
      let threshold = 0;

      for (; threshold < 255; threshold++) {
        seen += histogram[threshold];

        if (seen >= count * PAPER_PERCENTILE) {
          break;
        }
      }

      // The median of each channel over those pixels: it ignores the few
      // that photo compression tinted with the ink's colour.
      channelHistogram.fill(0);

      let n = 0;

      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * width + x) * 4;

          if (brightnessAt(i) >= threshold) {
            channelHistogram[data[i]]++;
            channelHistogram[256 + data[i + 1]]++;
            channelHistogram[512 + data[i + 2]]++;
            n++;
          }
        }
      }

      for (let c = 0; c < 3; c++) {
        let below = 0;
        let value = 0;

        for (; value < 255; value++) {
          below += channelHistogram[c * 256 + value];

          if (below >= n / 2) {
            break;
          }
        }

        blockPaper[(by * columns + bx) * 3 + c] = value;
      }
    }
  }

  // A block far darker than the brightest paper in the photo is covered by
  // ink (a solid part of the stamp), not shaded paper: fill it from the
  // nearest blocks that do show paper.
  const blockBrightness = (k: number) =>
    0.299 * blockPaper[k * 3] + 0.587 * blockPaper[k * 3 + 1] + 0.114 * blockPaper[k * 3 + 2];

  let brightest = 0;

  for (let k = 0; k < columns * rows; k++) {
    brightest = Math.max(brightest, blockBrightness(k));
  }

  const valid = new Uint8Array(columns * rows);

  for (let k = 0; k < columns * rows; k++) {
    valid[k] = blockBrightness(k) >= brightest * MIN_SHADED_PAPER ? 1 : 0;
  }

  for (let pass = 0; pass < columns + rows; pass++) {
    let filled = false;
    const next = valid.slice();

    for (let by = 0; by < rows; by++) {
      for (let bx = 0; bx < columns; bx++) {
        const k = by * columns + bx;

        if (valid[k] === 1) {
          continue;
        }

        const sum = [0, 0, 0];
        let n = 0;

        for (const [nx, ny] of [
          [bx - 1, by],
          [bx + 1, by],
          [bx, by - 1],
          [bx, by + 1],
        ]) {
          if (nx >= 0 && ny >= 0 && nx < columns && ny < rows && valid[ny * columns + nx] === 1) {
            for (let c = 0; c < 3; c++) sum[c] += blockPaper[(ny * columns + nx) * 3 + c];
            n++;
          }
        }

        if (n > 0) {
          for (let c = 0; c < 3; c++) blockPaper[k * 3 + c] = sum[c] / n;
          next[k] = 1;
          filled = true;
        }
      }
    }

    valid.set(next);

    if (!filled) {
      break;
    }
  }

  // Blocks the ink covers in part read too dark: take the brightest block
  // nearby, judged by the blocks' brightness.
  const spread = new Float32Array(blockPaper.length);

  for (let by = 0; by < rows; by++) {
    for (let bx = 0; bx < columns; bx++) {
      let best = -1;
      let bestBrightness = -1;

      for (let ny = Math.max(0, by - PAPER_SPREAD_BLOCKS); ny <= Math.min(rows - 1, by + PAPER_SPREAD_BLOCKS); ny++) {
        for (
          let nx = Math.max(0, bx - PAPER_SPREAD_BLOCKS);
          nx <= Math.min(columns - 1, bx + PAPER_SPREAD_BLOCKS);
          nx++
        ) {
          const n = (ny * columns + nx) * 3;
          const brightness = blockPaper[n] + blockPaper[n + 1] + blockPaper[n + 2];

          if (brightness > bestBrightness) {
            bestBrightness = brightness;
            best = n;
          }
        }
      }

      const own = (by * columns + bx) * 3;

      for (let c = 0; c < 3; c++) {
        spread[own + c] = blockPaper[best + c];
      }
    }
  }

  // Smooth the estimate over each block's neighbours, so shadows fade
  // gradually instead of showing block edges.
  const smooth = new Float32Array(spread.length);

  for (let by = 0; by < rows; by++) {
    for (let bx = 0; bx < columns; bx++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        let n = 0;

        for (let ny = Math.max(0, by - 1); ny <= Math.min(rows - 1, by + 1); ny++) {
          for (let nx = Math.max(0, bx - 1); nx <= Math.min(columns - 1, bx + 1); nx++) {
            sum += spread[(ny * columns + nx) * 3 + c];
            n++;
          }
        }

        smooth[(by * columns + bx) * 3 + c] = sum / n;
      }
    }
  }

  // Interpolate between block centres for every pixel.
  const paper = new Float32Array(width * height * 3);

  for (let y = 0; y < height; y++) {
    const fy = Math.min(rows - 1, Math.max(0, (y + 0.5) / block - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(rows - 1, y0 + 1);
    const ty = fy - y0;

    for (let x = 0; x < width; x++) {
      const fx = Math.min(columns - 1, Math.max(0, (x + 0.5) / block - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(columns - 1, x0 + 1);
      const tx = fx - x0;

      for (let c = 0; c < 3; c++) {
        const a = smooth[(y0 * columns + x0) * 3 + c];
        const b = smooth[(y0 * columns + x1) * 3 + c];
        const d = smooth[(y1 * columns + x0) * 3 + c];
        const e = smooth[(y1 * columns + x1) * 3 + c];

        paper[(y * width + x) * 3 + c] = (a * (1 - tx) + b * tx) * (1 - ty) + (d * (1 - tx) + e * tx) * ty;
      }
    }
  }

  return paper;
};

/**
 * Whether the transparency left behind looks like a shadow: wide patches of
 * half-clear pixels, many compared with the solid ink.
 */
const hasShadowHaze = (alphas: Float32Array, width: number, height: number) => {
  const pixelCount = width * height;
  const radius = Math.floor(Math.max(MIN_HAZE_WINDOW, Math.min(width, height) * HAZE_WINDOW_SHARE) / 2);

  // A summed-area table of the half-clear pixels, so each square is counted
  // in constant time.
  const sums = new Uint32Array((width + 1) * (height + 1));
  let solid = 0;

  for (let y = 0; y < height; y++) {
    let row = 0;

    for (let x = 0; x < width; x++) {
      const alpha = alphas[y * width + x];

      if (alpha > HAZE_HIGH) {
        solid++;
      } else if (alpha > HAZE_LOW) {
        row++;
      }

      sums[(y + 1) * (width + 1) + x + 1] = sums[y * (width + 1) + x + 1] + row;
    }
  }

  let wideHaze = 0;

  for (let p = 0; p < pixelCount; p++) {
    const alpha = alphas[p];

    if (alpha <= HAZE_LOW || alpha > HAZE_HIGH) {
      continue;
    }

    const x = p % width;
    const y = (p - x) / width;
    const x0 = Math.max(0, x - radius);
    const x1 = Math.min(width, x + radius + 1);
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    const count =
      sums[y1 * (width + 1) + x1] -
      sums[y0 * (width + 1) + x1] -
      sums[y1 * (width + 1) + x0] +
      sums[y0 * (width + 1) + x0];

    if (count >= WIDE_HAZE_FILL * (x1 - x0) * (y1 - y0)) {
      wideHaze++;
    }
  }

  return wideHaze > MAX_HAZE_RATIO * solid;
};

/**
 * Returns the image with its paper made transparent, or the image unchanged
 * when the paper can't be told apart from the stamp.
 */
export const removeStampBackground = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
): StampBackgroundResult => {
  const pixelCount = width * height;

  if (width < 8 || height < 8 || hasTransparentBackground(data)) {
    return { data, changed: false };
  }

  const paper = estimatePaper(data, width, height);

  // How far each pixel is from the paper, and each channel relative to it.
  const distance = new Float32Array(pixelCount);
  let paperBrightness = 0;

  for (let p = 0; p < pixelCount; p++) {
    const i = p * 4;
    const j = p * 3;
    const brightness = Math.max(1, 0.299 * paper[j] + 0.587 * paper[j + 1] + 0.114 * paper[j + 2]);
    let deficit = 0;

    // The largest drop below the paper in any channel, relative to the
    // paper's brightness. Measured against brightness rather than each
    // channel, so a weak channel (the blue of yellow paper) doesn't turn its
    // noise into false ink.
    for (let c = 0; c < 3; c++) {
      deficit = Math.max(deficit, paper[j + c] - data[i + c]);
    }

    distance[p] = Math.min(1, deficit / brightness);
    paperBrightness += brightness;
  }

  paperBrightness /= pixelCount;

  if (paperBrightness < MIN_PAPER_BRIGHTNESS) {
    return { data, changed: false, notCleanable: true };
  }

  // The paper's own spread: the median of the lower half of distances, plus
  // a multiple of their median deviation.
  const sorted = Float32Array.from(distance).sort();
  const median = sorted[Math.floor(pixelCount / 2)];
  const deviations = new Float32Array(Math.floor(pixelCount / 2));

  for (let k = 0; k < deviations.length; k++) {
    deviations[k] = Math.abs(sorted[k] - median);
  }

  deviations.sort();

  const noise = median + NOISE_FACTOR * deviations[Math.floor(deviations.length / 2)];

  // A busy background (a carpet or a table in the photo, heavy grain) would
  // push the threshold up and wipe out faint ink with it.
  if (noise > MAX_NOISE) {
    return { data, changed: false, notCleanable: true };
  }

  const start = Math.max(INK_START, noise);
  const full = start + INK_RAMP;

  const out = new Uint8ClampedArray(data.length);
  let inkPixels = 0;
  const alphas = new Float32Array(pixelCount);

  for (let p = 0; p < pixelCount; p++) {
    const i = p * 4;
    const j = p * 3;
    const t = Math.min(1, Math.max(0, (distance[p] - start) / (full - start)));

    // Smoothstep, so the edges of the ink fade softly.
    const alpha = t * t * (3 - 2 * t);

    if (alpha >= 1) {
      inkPixels++;
    }

    alphas[p] = alpha;

    for (let c = 0; c < 3; c++) {
      // The pixel's colour as it would look on white paper, and the colour
      // that gives exactly that over white at this transparency.
      const onWhite = Math.min(255, (data[i + c] / Math.max(1, paper[j + c])) * 255);

      // Ink keeps the darkness it has in the photo, so it doesn't print
      // lighter than before; its soft edges blend towards the white-paper
      // look, so no grey rim of the old paper is left around it.
      const target = onWhite - alpha * Math.max(0, onWhite - data[i + c]);

      // A little deeper, so thin strokes survive printing and scanning on
      // white paper as well as they did on the darker photo paper. The
      // colour's hue stays the same.
      const deeper = 255 * Math.pow(target / 255, INK_DEPTH);

      out[i + c] = alpha > 0 ? 255 - (255 - deeper) / alpha : 255;
    }

    out[i + 3] = Math.round(alpha * 255);
  }

  if (inkPixels === 0 || inkPixels / pixelCount > MAX_INK_SHARE) {
    return { data, changed: false };
  }

  if (hasShadowHaze(alphas, width, height)) {
    return { data, changed: false, notCleanable: true };
  }

  return { data: out, changed: true };
};
