/**
 * Finds the stamp in a photo, so the signer usually doesn't have to mark it.
 *
 * A sheet of paper shows as a large smooth area of one colour; ink shows as
 * darker spots inside its outline. Each smooth area is a candidate sheet, and
 * the one holding the most ink is taken. The frame is the ink with a margin.
 * Long thin marks that run across most of the sheet (ruled lines) are not ink.
 *
 * The answer says whether it is sure. It is unsure (and the signer should
 * check the frame) when no sheet holds ink, when two sheets hold about as
 * much, or when the ink reaches the sheet's or the photo's edge, where part of
 * it may be missing.
 */
import {
  cleanStampImage,
  connectedAreas,
  convexHull,
  findInkBounds,
  hullDepth,
  insideHull,
  weightedBlur,
} from './signature-image-flatten';

/** The photo is searched on a copy with this many pixels on its longer side. */
const WORK_SIDE = 512;
/** Neighbouring pixels of one sheet differ by less than this (sum over RGB, smoothed copy). */
const SAME_SHEET = 9;
/** Brightness may vary this much (standard deviation, share of brightness) in a smooth area. */
const MAX_TEXTURE = 0.035;
/** A sheet covers at least this share of the photo, and each strip of it this much. */
const MIN_SHEET_SHARE = 0.01;
const MIN_PIECE_SHARE = 0.002;
/** Pieces of one sheet differ in colour by less than this (sum over RGB). */
const SAME_SHEET_COLOUR = 24;
/** Dark marks closer than this to the sheet's outline may be a wavy edge: pixels of the copy, or a share of the sheet. */
const EDGE_DEPTH = 6;
const EDGE_DEPTH_SHARE = 0.04;
/** A pixel this much darker than the sheet around it (any colour channel) is ink. */
const INK_DARKNESS = 0.07;
/** A mark this thin (pixels of the copy) and at least this long (share of the sheet) is a ruled line. */
const LINE_THICKNESS = 2.5;
const LINE_LENGTH = 0.5;
/** The frame's margin around the ink: a share of the ink's size, plus pixels of the copy. */
const MARGIN_SHARE = 0.08;
const MARGIN_PIXELS = 3;
/** The second sheet must hold less than this share of the first one's ink. */
const RUNNER_UP_SHARE = 0.3;
/** The last check cleans the frame grown by this share of its size, on a copy this big. */
const AROUND_SHARE = 0.5;
const AROUND_SIDE = 600;
/** When unsure, the frame is grown by this share of its size on each side. */
const UNSURE_GROW = 0.25;
/** Fewer ink pixels than this (copy pixels) is no stamp. */
const MIN_INK = 12;

export type StampFrame = { x: number; y: number; width: number; height: number };

export type StampSearch = {
  /** Where the stamp is, in the photo's pixels, or null when none was found. */
  frame: StampFrame | null;
  /** True when the frame can be used without the signer checking it. */
  sure: boolean;
};

/** The box around pixels given by index. */
const boxOf = (pixels: number[], w: number) => {
  const box = { x0: w, y0: Infinity, x1: -1, y1: -1 };

  for (const p of pixels) {
    const x = p % w;
    const y = (p - x) / w;

    box.x0 = Math.min(box.x0, x);
    box.y0 = Math.min(box.y0, y);
    box.x1 = Math.max(box.x1, x);
    box.y1 = Math.max(box.y1, y);
  }

  return box;
};

const luminance = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;

/** Mean of each pixel's (2r+1)² window, with the window clipped at the borders. */
const boxMean = (plane: Float32Array, w: number, h: number, r: number) => {
  const sums = new Float64Array((w + 1) * (h + 1));

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      sums[(y + 1) * (w + 1) + x + 1] =
        plane[y * w + x] + sums[y * (w + 1) + x + 1] + sums[(y + 1) * (w + 1) + x] - sums[y * (w + 1) + x];
    }
  }

  return plane.map((_, p) => {
    const x = p % w;
    const y = (p - x) / w;
    const x0 = Math.max(0, x - r);
    const y0 = Math.max(0, y - r);
    const x1 = Math.min(w, x + r + 1);
    const y1 = Math.min(h, y + r + 1);
    const sum = sums[y1 * (w + 1) + x1] - sums[y0 * (w + 1) + x1] - sums[y1 * (w + 1) + x0] + sums[y0 * (w + 1) + x0];

    return sum / ((x1 - x0) * (y1 - y0));
  });
};

/**
 * A last check with the cleaning itself: clean a wider area around the frame
 * and make sure no ink shows outside the frame (a band of ink, more text).
 */
const noInkAround = (data: Uint8ClampedArray, width: number, height: number, frame: StampFrame) => {
  const grow = AROUND_SHARE * Math.max(frame.width, frame.height);
  const x0 = Math.max(0, Math.floor(frame.x - grow));
  const y0 = Math.max(0, Math.floor(frame.y - grow));
  const x1 = Math.min(width, Math.ceil(frame.x + frame.width + grow));
  const y1 = Math.min(height, Math.ceil(frame.y + frame.height + grow));
  const f = Math.max(1, Math.ceil(Math.max(x1 - x0, y1 - y0) / AROUND_SIDE));
  const w = Math.floor((x1 - x0) / f);
  const h = Math.floor((y1 - y0) / f);
  const area = new Uint8ClampedArray(w * h * 4);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 4; c++) {
        let sum = 0;

        for (let dy = 0; dy < f; dy++) {
          for (let dx = 0; dx < f; dx++) {
            sum += data[((y0 + y * f + dy) * width + x0 + x * f + dx) * 4 + c];
          }
        }

        area[(y * w + x) * 4 + c] = sum / (f * f);
      }
    }
  }

  const cleaned = cleanStampImage(area, w, h);
  const ink = cleaned.changed ? findInkBounds(cleaned.data, w, h, 0) : null;

  if (!ink || cleaned.needsBetterPhoto) {
    return false;
  }

  const slack = 1;

  return (
    x0 + ink.x * f >= frame.x - slack * f &&
    y0 + ink.y * f >= frame.y - slack * f &&
    x0 + (ink.x + ink.width) * f <= frame.x + frame.width + slack * f &&
    y0 + (ink.y + ink.height) * f <= frame.y + frame.height + slack * f
  );
};

export const findStamp = (data: Uint8ClampedArray, width: number, height: number): StampSearch => {
  const none: StampSearch = { frame: null, sure: false };
  const scale = Math.min(1, WORK_SIDE / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));

  if (w < 16 || h < 16) {
    return none;
  }

  // A small copy, box-averaged, then lightly smoothed.
  const raw = [new Float32Array(w * h), new Float32Array(w * h), new Float32Array(w * h)];
  const count = new Float32Array(w * h);

  for (let y = 0; y < height; y++) {
    const sy = Math.floor((y * h) / height) * w;

    for (let x = 0; x < width; x++) {
      const p = sy + Math.floor((x * w) / width);

      for (let c = 0; c < 3; c++) {
        raw[c][p] += data[(y * width + x) * 4 + c];
      }

      count[p]++;
    }
  }

  const small = raw.map((plane) => plane.map((v, p) => v / count[p]));
  const soft = small.map((plane) => boxMean(plane, w, h, 1));

  // Smooth pixels: little texture around them.
  const lum = Float32Array.from({ length: w * h }, (_, p) => luminance(small[0][p], small[1][p], small[2][p]));
  const mean = boxMean(lum, w, h, 2);
  const meanOfSquares = boxMean(
    lum.map((v) => v * v),
    w,
    h,
    2,
  );
  const isSmooth = Uint8Array.from(lum, (_, p) =>
    Math.sqrt(Math.max(0, meanOfSquares[p] - mean[p] ** 2)) <= MAX_TEXTURE * Math.max(1, mean[p]) ? 1 : 0,
  );

  // Smooth areas of one colour (shading may change it slowly).
  const sheetOf = new Int32Array(w * h).fill(-1);
  const sheets: number[][] = [];

  for (let start = 0; start < w * h; start++) {
    if (!isSmooth[start] || sheetOf[start] >= 0) {
      continue;
    }

    const sheet: number[] = [];
    const stack = [start];

    sheetOf[start] = sheets.length;

    while (stack.length > 0) {
      const p = stack.pop() as number;
      const x = p % w;
      const y = (p - x) / w;

      sheet.push(p);

      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const xx = x + dx;
        const yy = y + dy;
        const q = yy * w + xx;

        if (
          xx >= 0 &&
          yy >= 0 &&
          xx < w &&
          yy < h &&
          isSmooth[q] &&
          sheetOf[q] < 0 &&
          Math.abs(soft[0][p] - soft[0][q]) + Math.abs(soft[1][p] - soft[1][q]) + Math.abs(soft[2][p] - soft[2][q]) <
            SAME_SHEET
        ) {
          sheetOf[q] = sheets.length;
          stack.push(q);
        }
      }
    }

    sheets.push(sheet);
  }

  // Ruled lines or a band of ink can split a sheet into pieces: pieces of
  // one colour are one sheet.
  const pieces = sheets
    .filter((sheet) => sheet.length >= MIN_PIECE_SHARE * w * h)
    .map((sheet) => {
      const colour = small.map((plane) => sheet.reduce((sum, p) => sum + plane[p], 0) / sheet.length);

      return { sheet, colour };
    });
  const group = pieces.map((_, i) => i);
  const root = (i: number): number => (group[i] === i ? i : (group[i] = root(group[i])));

  for (let i = 0; i < pieces.length; i++) {
    for (let j = i + 1; j < pieces.length; j++) {
      const a = pieces[i];
      const b = pieces[j];
      const sameColour = a.colour.reduce((sum, v, c) => sum + Math.abs(v - b.colour[c]), 0) < SAME_SHEET_COLOUR;

      if (sameColour) {
        group[root(i)] = root(j);
      }
    }
  }

  const merged = new Map<number, number[]>();

  pieces.forEach((piece, i) => merged.set(root(i), (merged.get(root(i)) ?? []).concat(piece.sheet)));

  // For each sheet: the ink it encloses, and any dark mark that reaches its
  // edge from inside (part of that mark may lie beyond the sheet).
  const found = [...merged.values()]
    .filter((sheet) => sheet.length >= MIN_SHEET_SHARE * w * h)
    .map((sheet) => {
      const onSheet = new Uint8Array(w * h);

      for (const p of sheet) {
        onSheet[p] = 1;
      }

      const hull = convexHull(sheet, w);
      const isInside = Uint8Array.from({ length: w * h }, (_, p) =>
        insideHull(hull, p % w, Math.floor(p / w)) ? 1 : 0,
      );
      const paper = weightedBlur(small, Float32Array.from(onSheet), w, h, 8).values;
      const isDark = (p: number) => small.some((plane, c) => 1 - plane[p] / Math.max(1, paper[c][p]) >= INK_DARKNESS);
      const enclosedInk = new Uint8Array(w * h);
      const reachingInk = new Uint8Array(w * h);

      for (const area of connectedAreas(
        onSheet.map((v) => 1 - v),
        w,
        h,
      )) {
        const enclosed = area.every((p) => {
          const x = p % w;
          const y = (p - x) / w;

          return isInside[p] && x > 0 && y > 0 && x < w - 1 && y < h - 1;
        });

        for (const p of area) {
          if (isInside[p] && isDark(p)) {
            (enclosed ? enclosedInk : reachingInk)[p] = 1;
          }
        }
      }

      const outline = boxOf(sheet, w);
      const sheetSize = Math.max(outline.x1 - outline.x0, outline.y1 - outline.y0) + 1;
      const notRuledLines = (mark: number[]) => {
        const box = boxOf(mark, w);
        const length = Math.max(box.x1 - box.x0, box.y1 - box.y0) + 1;

        return !(length >= LINE_LENGTH * sheetSize && mark.length / length <= LINE_THICKNESS);
      };
      const ink = connectedAreas(enclosedInk, w, h).filter(notRuledLines).flat();
      // Dark marks deeper inside than a wavy edge of the sheet would reach.
      const reaching = connectedAreas(reachingInk, w, h)
        .filter(notRuledLines)
        .flat()
        .filter(
          (p) => hullDepth(hull, p % w, Math.floor(p / w)) > Math.max(EDGE_DEPTH, EDGE_DEPTH_SHARE * sheetSize),
        ).length;

      return { ink, reaching };
    })
    .filter(({ ink }) => ink.length >= MIN_INK)
    // A sheet with nothing reaching its edge first, then the most ink.
    .sort((a, b) => Number(a.reaching >= MIN_INK) - Number(b.reaching >= MIN_INK) || b.ink.length - a.ink.length);

  if (found.length === 0) {
    return none;
  }

  const [best, runnerUp] = found;
  const ink = boxOf(best.ink, w);
  const pad = MARGIN_PIXELS + MARGIN_SHARE * Math.max(ink.x1 - ink.x0, ink.y1 - ink.y0);
  const x0 = Math.max(0, Math.floor((ink.x0 - pad) / scale));
  const y0 = Math.max(0, Math.floor((ink.y0 - pad) / scale));
  const x1 = Math.min(width, Math.ceil((ink.x1 + 1 + pad) / scale));
  const y1 = Math.min(height, Math.ceil((ink.y1 + 1 + pad) / scale));

  // Nothing dark may reach the sheet's edge from inside, the ink must stay
  // clear of the photo's edge, and no other sheet may hold as much ink.
  const clear = 2;
  const awayFromEdges =
    best.reaching < MIN_INK && ink.x0 > clear && ink.y0 > clear && w - 1 - ink.x1 > clear && h - 1 - ink.y1 > clear;
  const alone = !runnerUp || runnerUp.ink.length < RUNNER_UP_SHARE * best.ink.length;

  const frame = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };

  if (awayFromEdges && alone && noInkAround(data, width, height, frame)) {
    return { frame, sure: true };
  }

  // Unsure: a wider frame, so that the signer is less likely to cut ink.
  const grow = UNSURE_GROW * Math.max(frame.width, frame.height);
  const ux0 = Math.max(0, Math.floor(frame.x - grow));
  const uy0 = Math.max(0, Math.floor(frame.y - grow));
  const ux1 = Math.min(width, Math.ceil(frame.x + frame.width + grow));
  const uy1 = Math.min(height, Math.ceil(frame.y + frame.height + grow));

  return { frame: { x: ux0, y: uy0, width: ux1 - ux0, height: uy1 - uy0 }, sure: false };
};
