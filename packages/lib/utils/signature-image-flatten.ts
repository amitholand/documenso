/**
 * Removes the paper from a photo of a stamp, so only the ink is left.
 *
 * This is flat-field correction, as used for scanned documents: estimate the
 * paper's colour at every pixel, divide the photo by it, and treat whatever
 * stays darker than the paper as ink, keeping its colour.
 *
 * The paper is estimated only from pixels that look like paper, on a small
 * copy, and filled in under the ink from the paper around it (normalised
 * convolution), so solid ink of any size is never taken for paper. A pixel
 * looks like paper when it has the paper's tint (a shadow dims the paper but
 * keeps its tint), is not much darker than the paper around it, and is not
 * part of a dark area with a sharp edge (black or grey ink). Outside the
 * page's outline (a desk or table) the estimate follows the photo itself, so
 * that area fades out with the paper. Without enough paper, nothing changes.
 *
 * The function is pure, so it runs the same in the browser and in tests.
 */

/** The paper is estimated on a copy with this many pixels on its longer side. */
const WORK_SIDE = 256;
/** Smoothing of the paper estimate, in pixels of the small copy. */
const PAPER_BLUR_SIGMA = 3;
/** Wider smoothing, to fill in the paper under large areas of ink. */
const PAPER_FILL_SIGMA = 16;
/** Median window for areas that follow their own colour (a desk), in small pixels. */
const MEDIAN_RADIUS = 3;
/** Size of the copy on which a pixel is compared with the paper around it. */
const COARSE_SIDE = 64;

/** A paper pixel is at least this bright compared with the photo's paper... */
const PAPER_MIN_BRIGHTNESS = 0.35;
/** ...and its colour (chromaticity) is at most this far from the paper's. */
const PAPER_MAX_TINT = 0.04;
/** Below this share of the paper's brightness, an area is ink when its edge is sharp... */
const DARK_SHARE = 0.65;
/** ...that is, when brightness jumps by at least this share of the paper's within 4 pixels. */
const SHARP_EDGE = 0.25;
/** A dark area with this share of its outline on the photo's edge is a shadow. */
const SHADOW_EDGE_SHARE = 0.1;
/** With less paper than this (share of the photo), nothing is changed. */
const MIN_PAPER_SHARE = 0.15;
/** Ink on the page is counted this far (pixels of the small copy) inside its outline... */
const INK_DEPTH_INSIDE = 4;
/** ...and off the page a colour that this many of those pixels (or this share) have is ink. */
const MIN_INK_COLOUR = 20;
const INK_COLOUR_SHARE = 0.02;
/** Pieces of paper at least this big (share of the photo) mark out the page. */
const PAPER_PIECE_SHARE = 0.005;

/** Darkness below the paper, relative to it, where ink starts and where it is opaque. */
const INK_START = 0.08;
const INK_FULL = 0.3;
/**
 * A light pen: its darkest ink (this percentile of the pixels, read at least
 * INK_BORDER_SHARE of the size away from the photo's border and the table) is
 * less than LIGHT_INK darker than the paper.
 */
const INK_PERCENTILE = 0.997;
const INK_BORDER_SHARE = 0.03;
const LIGHT_INK = 0.4;
/** A light pen's clear ink is opaque from this share of its darkest ink... */
const LIGHT_INK_FULL = 0.6;
/** ...and is that dark on a 3x3 or 5x5 average too, at least this share of the way. */
const SEED_SHARE = 0.5;
/** Next to clear ink, a pixel is faint ink this many noise levels above the paper, and at least MIN_FAINT_INK. */
const FAINT_INK_NOISE = 3;
const MIN_FAINT_INK = 0.03;
/** Faint ink's share of the pen's darkness is raised to this power, so thin lines read more clearly. */
const FAINT_INK_GAMMA = 0.7;
/** A light pen is darkened towards LIGHT_INK, by at most this factor. */
const MAX_INK_STRETCH = 2.5;
/** Solid ink is deepened by this power, so thin strokes print as dark as before. */
const INK_DEPTH = 1.3;

/** More tiny marks than this per million pixels means the result isn't clean. */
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

const luminance = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;

/** Gaussian blur of one or more planes, weighted: blur(value × weight) / blur(weight). */
export const weightedBlur = (planes: Float32Array[], weight: Float32Array, w: number, h: number, sigma: number) => {
  const radius = Math.ceil(3 * sigma);
  const kernel = Array.from({ length: 2 * radius + 1 }, (_, k) => Math.exp(-((k - radius) ** 2) / (2 * sigma ** 2)));
  const pass = (src: Float32Array, horizontal: boolean) => {
    const out = new Float32Array(w * h);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0;

        for (let k = -radius; k <= radius; k++) {
          const xx = horizontal ? Math.min(w - 1, Math.max(0, x + k)) : x;
          const yy = horizontal ? y : Math.min(h - 1, Math.max(0, y + k));

          sum += src[yy * w + xx] * kernel[k + radius];
        }

        out[y * w + x] = sum;
      }
    }

    return out;
  };
  const blur = (src: Float32Array) => pass(pass(src, true), false);
  const weights = blur(weight);

  const values = planes.map((plane) => {
    const weighted = new Float32Array(w * h);

    for (let p = 0; p < w * h; p++) {
      weighted[p] = plane[p] * weight[p];
    }

    return blur(weighted).map((v, p) => (weights[p] > 0 ? v / weights[p] : 0));
  });

  return { values, weights };
};

export const medianFilter = (plane: Float32Array, w: number, h: number, r: number) => {
  const out = new Float32Array(w * h);
  const window = new Float32Array((2 * r + 1) ** 2);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let n = 0;

      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          window[n++] = plane[Math.min(h - 1, Math.max(0, y + dy)) * w + Math.min(w - 1, Math.max(0, x + dx))];
        }
      }

      out[y * w + x] = window.subarray(0, n).sort()[n >> 1];
    }
  }

  return out;
};

/** Median of a plane over a wide window (about a tenth of the photo), at full size. */
const coarseMedian = (plane: Float32Array, w: number, h: number) => {
  const f = Math.max(1, Math.round(Math.max(w, h) / COARSE_SIDE));
  const cw = Math.ceil(w / f);
  const ch = Math.ceil(h / f);
  const coarse = new Float32Array(cw * ch);
  const count = new Float32Array(cw * ch);

  for (let p = 0; p < w * h; p++) {
    const q = Math.floor(Math.floor(p / w) / f) * cw + Math.floor((p % w) / f);

    coarse[q] += plane[p];
    count[q]++;
  }

  const median = medianFilter(
    coarse.map((v, q) => v / count[q]),
    cw,
    ch,
    MEDIAN_RADIUS,
  );

  return plane.map((_, p) => median[Math.floor(Math.floor(p / w) / f) * cw + Math.floor((p % w) / f)]);
};

/** Connected areas of `mask` (8-neighbours), each as its pixels. */
export const connectedAreas = (mask: Uint8Array, w: number, h: number) => {
  const seen = new Uint8Array(w * h);
  const areas: number[][] = [];

  for (let start = 0; start < w * h; start++) {
    if (!mask[start] || seen[start]) {
      continue;
    }

    const area: number[] = [];
    const stack = [start];

    seen[start] = 1;

    while (stack.length > 0) {
      const p = stack.pop() as number;
      const x = p % w;
      const y = (p - x) / w;

      area.push(p);

      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          const q = yy * w + xx;

          if (xx >= 0 && yy >= 0 && xx < w && yy < h && mask[q] && !seen[q]) {
            seen[q] = 1;
            stack.push(q);
          }
        }
      }
    }

    areas.push(area);
  }

  return areas;
};

/** Convex hull (counter-clockwise) of pixels given by index, by the monotone chain method. */
export const convexHull = (pixels: number[], w: number) => {
  const points = pixels.map((p) => [p % w, Math.floor(p / w)]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: number[], a: number[], b: number[]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list: number[][]) => {
    const chain: number[][] = [];

    for (const point of list) {
      while (chain.length >= 2 && cross(chain[chain.length - 2], chain[chain.length - 1], point) <= 0) {
        chain.pop();
      }

      chain.push(point);
    }

    return chain.slice(0, -1);
  };

  return [...half(points), ...half([...points].reverse())];
};

/** The value below which a share q of the values (between 0 and 1) lie, to 1/4096. */
const percentile = (values: Float32Array, q: number, keep?: Uint8Array) => {
  const bins = new Uint32Array(4096);
  let count = 0;

  for (let i = 0; i < values.length; i++) {
    if (!keep || keep[i]) {
      bins[Math.min(4095, Math.max(0, Math.floor(values[i] * 4096)))]++;
      count++;
    }
  }

  let seen = 0;

  for (let b = 0; b < 4096; b++) {
    seen += bins[b];

    if (seen > q * (count - 1)) {
      return (b + 0.5) / 4096;
    }
  }

  return 1;
};

/** A mask grown by r pixels in every direction (a square dilation, run along rows then columns). */
const grow = (mask: Uint8Array, w: number, h: number, r: number) => {
  const rows = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);

  for (let y = 0; y < h; y++) {
    let last = -Infinity;

    for (let x = 0; x < w + r; x++) {
      if (x < w && mask[y * w + x]) {
        last = x;
      }

      if (x - r >= 0 && x - r < w) {
        rows[y * w + x - r] = last >= x - 2 * r ? 1 : 0;
      }
    }
  }

  for (let x = 0; x < w; x++) {
    let last = -Infinity;

    for (let y = 0; y < h + r; y++) {
      if (y < h && rows[y * w + x]) {
        last = y;
      }

      if (y - r >= 0 && y - r < h) {
        out[(y - r) * w + x] = last >= y - 2 * r ? 1 : 0;
      }
    }
  }

  return out;
};

/** Mean of each pixel's (2r+1)x(2r+1) window, clipped at the borders: running sums along rows, then columns. */
const boxMean = (plane: Float32Array, w: number, h: number, r: number) => {
  const rows = new Float32Array(w * h);
  const out = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    let sum = 0;

    for (let x = 0; x < w + r; x++) {
      if (x < w) {
        sum += plane[y * w + x];
      }

      if (x - 2 * r - 1 >= 0) {
        sum -= plane[y * w + x - 2 * r - 1];
      }

      if (x - r >= 0) {
        rows[y * w + x - r] = sum / (Math.min(w - 1, x) - Math.max(0, x - 2 * r) + 1);
      }
    }
  }

  for (let x = 0; x < w; x++) {
    let sum = 0;

    for (let y = 0; y < h + r; y++) {
      if (y < h) {
        sum += rows[y * w + x];
      }

      if (y - 2 * r - 1 >= 0) {
        sum -= rows[(y - 2 * r - 1) * w + x];
      }

      if (y - r >= 0) {
        out[(y - r) * w + x] = sum / (Math.min(h - 1, y) - Math.max(0, y - 2 * r) + 1);
      }
    }
  }

  return out;
};

/** How far a point lies inside a convex outline (counter-clockwise), in pixels. */
export const hullDepth = (hull: number[][], x: number, y: number) =>
  Math.min(
    ...hull.map((a, i) => {
      const b = hull[(i + 1) % hull.length];
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;

      return ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])) / length;
    }),
  );

export const insideHull = (hull: number[][], x: number, y: number) =>
  hull.every((a, i) => {
    const b = hull[(i + 1) % hull.length];

    return (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) >= 0;
  });

/** The paper's colour at every pixel (three channels a pixel), or null without paper. */
const estimatePaper = (data: Uint8ClampedArray, width: number, height: number) => {
  // A small copy, box-averaged.
  const scale = Math.min(1, WORK_SIDE / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const small = [new Float32Array(w * h), new Float32Array(w * h), new Float32Array(w * h)];
  const count = new Float32Array(w * h);

  for (let y = 0; y < height; y++) {
    const sy = Math.floor((y * h) / height) * w;

    for (let x = 0; x < width; x++) {
      const p = sy + Math.floor((x * w) / width);

      for (let c = 0; c < 3; c++) {
        small[c][p] += data[(y * width + x) * 4 + c];
      }

      count[p]++;
    }
  }

  for (const plane of small) {
    for (let p = 0; p < w * h; p++) {
      plane[p] /= count[p];
    }
  }

  // The photo's paper colour: the median of its brightest fifth.
  const lum = Float32Array.from({ length: w * h }, (_, p) => luminance(small[0][p], small[1][p], small[2][p]));
  const bright = Array.from(lum.keys())
    .sort((a, b) => lum[b] - lum[a])
    .slice(0, Math.max(1, Math.floor((w * h) / 5)));
  const reference = small.map((plane) => bright.map((p) => plane[p]).sort((a, b) => a - b)[bright.length >> 1]);
  const referenceSum = reference[0] + reference[1] + reference[2];
  const referenceLum = luminance(reference[0], reference[1], reference[2]);

  // Paper pixels: about the paper's colour, not much darker than the paper
  // (a shadow dims the paper but keeps its colour; ink changes it or is far
  // darker), and no darker than the paper around them (thin strokes).
  const localLum = coarseMedian(lum, w, h);
  const looksLikePaper = new Float32Array(w * h);

  for (let p = 0; p < w * h; p++) {
    const sum = small[0][p] + small[1][p] + small[2][p];
    const tint =
      sum > 0
        ? Math.abs(small[0][p] / sum - reference[0] / referenceSum) +
          Math.abs(small[1][p] / sum - reference[1] / referenceSum)
        : 1;

    looksLikePaper[p] =
      lum[p] >= PAPER_MIN_BRIGHTNESS * referenceLum && tint <= PAPER_MAX_TINT && lum[p] >= (1 - INK_START) * localLum[p]
        ? 1
        : 0;
  }

  // Dark grey or black ink has the paper's tint too. A shadow fades in softly
  // or comes in from the edge of the photo, while ink has a sharp edge all
  // round: a dark area with a sharp edge, away from the photo's edge, is ink.
  const isPaper = Uint8Array.from(looksLikePaper);
  const isDark = lum.map((v) => (v < DARK_SHARE * referenceLum ? 1 : 0)) as unknown as Uint8Array;
  const lumAt = (x: number, y: number) => lum[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))];

  for (const area of connectedAreas(isDark, w, h)) {
    const steps: number[] = [];
    let onPhotoEdge = 0;

    for (const p of area) {
      const x = p % w;
      const y = (p - x) / w;

      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) {
        onPhotoEdge++;
      }

      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const q = (y + dy) * w + x + dx;

        if (x + dx >= 0 && y + dy >= 0 && x + dx < w && y + dy < h && !isDark[q]) {
          steps.push(lumAt(x + 2 * dx, y + 2 * dy) - lumAt(x - 2 * dx, y - 2 * dy));
        }
      }
    }

    const edge = steps.sort((m, n) => m - n)[steps.length >> 1] ?? 0;

    if (edge >= SHARP_EDGE * referenceLum && onPhotoEdge < SHADOW_EDGE_SHARE * steps.length) {
      for (const p of area) {
        isPaper[p] = 0;
      }
    }
  }

  // Ruled lines can split the paper into strips, so the pieces are added up.
  // Specks (smaller than PAPER_PIECE_SHARE) don't count, and they don't mark
  // out the page below.
  const paperPieces = connectedAreas(isPaper, w, h).filter((area) => area.length >= PAPER_PIECE_SHARE * w * h);

  if (paperPieces.reduce((sum, area) => sum + area.length, 0) < MIN_PAPER_SHARE * w * h) {
    return null;
  }

  // Paper everywhere, from paper pixels only, filled in under the ink.
  const weight = Float32Array.from(isPaper);
  const near = weightedBlur(small, weight, w, h, PAPER_BLUR_SIGMA);
  const far = weightedBlur(small, weight, w, h, PAPER_FILL_SIGMA);
  // Close to paper, the fine estimate; under large areas of ink, the wide one.
  const paperSmall = small.map((_, c) =>
    near.values[c].map((v, p) => (near.weights[p] >= 0.5 ? v : far.weights[p] > 0 ? far.values[c][p] : reference[c])),
  );

  // Off the page (outside the outline of the pieces of paper) there is no
  // ink, only a desk or table: there the estimate follows the photo's own
  // colour, so that area fades out with the paper.
  const hull = convexHull(paperPieces.flat(), w);
  const isInside = Uint8Array.from({ length: w * h }, (_, p) => (insideHull(hull, p % w, Math.floor(p / w)) ? 1 : 0));
  const own = small.map((plane) => medianFilter(plane, w, h, MEDIAN_RADIUS));

  for (let p = 0; p < w * h; p++) {
    if (!isPaper[p] && !isInside[p]) {
      for (let c = 0; c < 3; c++) {
        paperSmall[c][p] = own[c][p];
      }
    }
  }

  // A patterned surface there, like wood grain, would still leave its dark
  // lines, so the part off the page of an area that runs from the photo's
  // edge is cleared altogether, except pixels with a colour of the ink on the
  // page.
  const notPaper = connectedAreas(isPaper.map((v) => 1 - v) as Uint8Array, w, h);
  const touchesEdge = (area: number[]) =>
    area.some((p) => {
      const x = p % w;
      const y = (p - x) / w;

      return x === 0 || y === 0 || x === w - 1 || y === h - 1;
    });
  // The colours of the ink on the page, away from its outline (where dents
  // of a wavy edge show the table), counted in coarse bins.
  const bin = (p: number) =>
    (Math.floor(small[0][p] / 16) << 8) | (Math.floor(small[1][p] / 16) << 4) | Math.floor(small[2][p] / 16);
  const inkColours = new Map<number, number>();
  let inkPixels = 0;

  for (let p = 0; p < w * h; p++) {
    if (!isPaper[p] && isInside[p] && hullDepth(hull, p % w, Math.floor(p / w)) > INK_DEPTH_INSIDE) {
      inkColours.set(bin(p), (inkColours.get(bin(p)) ?? 0) + 1);
      inkPixels++;
    }
  }

  const hasInkColour = (p: number) => {
    let near = 0;

    for (const dr of [-1, 0, 1]) {
      for (const dg of [-1, 0, 1]) {
        for (const db of [-1, 0, 1]) {
          near += inkColours.get(bin(p) + (dr << 8) + (dg << 4) + db) ?? 0;
        }
      }
    }

    return near >= Math.max(MIN_INK_COLOUR, INK_COLOUR_SHARE * inkPixels);
  };
  const offPageSmall = new Uint8Array(w * h);

  for (const area of notPaper.filter(touchesEdge)) {
    for (const p of area) {
      // Ink that runs off the page has a colour of the ink on it, and stays.
      if (!isInside[p] && !hasInkColour(p)) {
        offPageSmall[p] = 1;
      }
    }
  }

  // One pixel wider, for the dark rim where the paper's edge meets the table.
  const offPageWide = offPageSmall.map((v, p) => {
    const x = p % w;
    const y = (p - x) / w;

    return v ||
      (x > 0 && offPageSmall[p - 1]) ||
      (x < w - 1 && offPageSmall[p + 1]) ||
      (y > 0 && offPageSmall[p - w]) ||
      (y < h - 1 && offPageSmall[p + w])
      ? 1
      : 0;
  });
  const offPage = new Uint8Array(width * height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      offPage[y * width + x] = offPageWide[Math.floor((y * h) / height) * w + Math.floor((x * w) / width)];
    }
  }

  const smooth = weightedBlur(paperSmall, new Float32Array(w * h).fill(1), w, h, 1).values;

  // Back to full size, bilinearly.
  const paper = new Float32Array(width * height * 3);

  for (let y = 0; y < height; y++) {
    const fy = Math.min(h - 1, Math.max(0, ((y + 0.5) * h) / height - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(h - 1, y0 + 1);
    const ty = fy - y0;

    for (let x = 0; x < width; x++) {
      const fx = Math.min(w - 1, Math.max(0, ((x + 0.5) * w) / width - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(w - 1, x0 + 1);
      const tx = fx - x0;

      for (let c = 0; c < 3; c++) {
        const s = smooth[c];
        const top = s[y0 * w + x0] * (1 - tx) + s[y0 * w + x1] * tx;
        const bottom = s[y1 * w + x0] * (1 - tx) + s[y1 * w + x1] * tx;

        paper[(y * width + x) * 3 + c] = top * (1 - ty) + bottom * ty;
      }
    }
  }

  return { paper, offPage };
};

export const cleanStampImage = (data: Uint8ClampedArray, width: number, height: number): StampImageCleanup => {
  const unchanged: StampImageCleanup = { data, changed: false, needsBetterPhoto: false, strayMarkDensity: 0 };

  if (width < MIN_SIDE || height < MIN_SIDE || hasTransparentBackground(data)) {
    return unchanged;
  }

  const estimate = estimatePaper(data, width, height);

  if (!estimate) {
    return unchanged;
  }

  const { paper, offPage } = estimate;

  const out = new Uint8ClampedArray(data.length);
  const solid = new Uint8Array(width * height);

  // How much darker than the paper each pixel is (its darkest channel).
  const darkness = new Float32Array(width * height);

  for (let p = 0; p < width * height; p++) {
    for (let c = 0; c < 3; c++) {
      darkness[p] = Math.max(darkness[p], 1 - Math.min(1, data[p * 4 + c] / Math.max(1, paper[p * 3 + c])));
    }
  }

  // How faint ink may be depends on the camera noise, measured robustly
  // (median absolute deviation) on 3x3 and 5x5 averages of the darkness, so
  // that thin strokes of small photos count as much as wide ones.
  const faintAt = (r: number) => {
    const mean = boxMean(darkness, width, height, r);
    const median = percentile(mean, 0.5);
    const spread = new Float32Array(mean.length);

    for (let p = 0; p < mean.length; p++) {
      spread[p] = Math.abs(mean[p] - median);
    }

    const threshold = Math.max(MIN_FAINT_INK, median + FAINT_INK_NOISE * 1.4826 * percentile(spread, 0.5));

    return { mean, threshold };
  };
  const scales = [faintAt(1), faintAt(2)];
  const isFaintInk = (p: number) => scales.some(({ mean, threshold }) => mean[p] >= threshold);
  const isClearInk = (p: number, upTo: number) => scales.some(({ mean }) => mean[p] >= SEED_SHARE * upTo);

  // How dark the darkest ink is, read away from the photo's border and from
  // the table, whose edges are often darker than any ink.
  const away = Math.max(2, Math.round(INK_BORDER_SHARE * Math.min(width, height)));
  const nearTable = grow(offPage, width, height, away);
  const awayFromTable = new Uint8Array(width * height);
  let awayCount = 0;

  for (let y = away; y < height - away; y++) {
    for (let x = away; x < width - away; x++) {
      if (!nearTable[y * width + x]) {
        awayFromTable[y * width + x] = 1;
        awayCount++;
      }
    }
  }

  const inkContrast = awayCount > 0 ? percentile(darkness, INK_PERCENTILE, awayFromTable) : 1;
  const lightInk = inkContrast < LIGHT_INK;
  // For a light pen, how dark clear ink is is read from the pen itself.
  const full = lightInk ? Math.min(INK_FULL, Math.max(INK_START + 0.04, LIGHT_INK_FULL * inkContrast)) : INK_FULL;
  // A light pen is stretched darker (a levels adjustment), so it reads clearly on white.
  const stretch = Math.min(MAX_INK_STRETCH, Math.max(1, LIGHT_INK / Math.max(inkContrast, 1e-3)));
  const fade = (d: number, p: number, upTo: number) => {
    const t = offPage[p] ? 0 : Math.min(1, Math.max(0, (d - INK_START) / (upTo - INK_START)));

    return t * t * (3 - 2 * t);
  };
  // Marks not joined to clear ink keep the usual fade, so camera noise doesn't
  // turn into specks next to a light pen.
  const opacity = darkness.map((d, p) => fade(d, p, INK_FULL));

  // Hysteresis, as in edge detection: a faint pixel joined to clear ink is
  // ink too, so light pen strokes don't fall apart.
  const stack: number[] = [];
  const joined = new Uint8Array(width * height);
  // For each joined pixel, the clear ink pixel it was reached from.
  const source = new Int32Array(width * height).fill(-1);

  // Only for a light pen: dark ink holds together, and there the joining would
  // only widen the faint lines that shadows leave. Clear ink is dark on the
  // 5x5 average too, which a noisy pixel alone is not.
  for (let p = 0; lightInk && p < width * height; p++) {
    if (fade(darkness[p], p, full) >= 0.5 && isClearInk(p, full)) {
      opacity[p] = fade(darkness[p], p, full);
      joined[p] = 1;
      source[p] = p;
      stack.push(p);
    }
  }

  while (stack.length > 0) {
    const p = stack.pop() as number;
    const x = p % width;
    const y = (p - x) / width;

    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx;
        const yy = y + dy;
        const q = yy * width + xx;

        if (xx >= 0 && yy >= 0 && xx < width && yy < height && !joined[q] && !offPage[q] && isFaintInk(q)) {
          joined[q] = 1;
          source[q] = source[p];
          stack.push(q);
        }
      }
    }
  }

  for (let p = 0; p < width * height; p++) {
    const i = p * 4;
    // Faint ink joined to clear ink takes the colour of that ink, and is as
    // opaque as it is dark next to it: how much of the pixel the pen covered.
    const from = source[p] >= 0 && source[p] !== p ? source[p] : p;
    const weight = from === p ? opacity[p] : 1;
    const coverage =
      from === p ? 1 : Math.min(1, scales[0].mean[p] / Math.max(darkness[from], 1e-3)) ** FAINT_INK_GAMMA;
    const alpha = from === p ? weight : coverage;

    for (let c = 0; c < 3; c++) {
      const original = data[from * 4 + c];
      const onWhite = Math.min(255, (original / Math.max(1, paper[from * 3 + c])) * 255);
      // Solid ink keeps its darkness from the photo; soft edges fade to white paper.
      const mixed = onWhite - weight * Math.max(0, onWhite - original);
      const target = joined[p] ? Math.max(0, 255 - stretch * (255 - mixed)) : mixed;
      const deeper = 255 * (target / 255) ** INK_DEPTH;

      // The colour that gives exactly that over white at this opacity (faint
      // joined ink keeps the colour of its clear ink, and only fades).
      out[i + c] = alpha > 0 ? 255 - (255 - deeper) / (from === p ? alpha : 1) : 255;
    }

    out[i + 3] = Math.round(alpha * 255);
    solid[p] = out[i + 3] > 127 ? 1 : 0;
  }

  // Ink forms a few large marks; shadows and busy backgrounds leave many tiny ones.
  const marks = connectedAreas(solid, width, height).map((area) => area.length);

  if (marks.length === 0) {
    return unchanged;
  }

  const largest = Math.max(...marks);
  const stray = marks.filter((size) => size < STRAY_MARK_SHARE * largest).length;
  const strayMarkDensity = stray / ((width * height) / 1e6);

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
