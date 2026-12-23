import { describe, expect, it } from 'vitest';

import { removeStampBackground } from './signature-image-background';

/**
 * Deterministic pseudo-random numbers, so the noise is the same on every run.
 */
const createRandom = (seed: number) => {
  let state = seed;

  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;

    return state / 4294967296;
  };
};

/**
 * A photo of grey-cream paper, with grain, optionally shaded from left to
 * right like a photo taken by a window.
 */
const createPaper = (width: number, height: number, shade = 0) => {
  const random = createRandom(3);
  const data = new Uint8ClampedArray(width * height * 4);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const light = (1 - shade + shade * (x / width)) * (190 + (random() - 0.5) * 10);

      data[i] = light;
      data[i + 1] = light * 0.98;
      data[i + 2] = light * 0.94;
      data[i + 3] = 255;
    }
  }

  return data;
};

/**
 * Draws a ring of blue ink, like a round stamp, and returns where it is.
 */
const drawRing = (data: Uint8ClampedArray, width: number, cx: number, cy: number, radius: number) => {
  const height = data.length / 4 / width;
  const ink: number[] = [];

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (Math.abs(Math.hypot(x - cx, y - cy) - radius) <= 3) {
        const i = (y * width + x) * 4;

        data[i] = data[i] * 0.2 + 30 * 0.8;
        data[i + 1] = data[i + 1] * 0.2 + 60 * 0.8;
        data[i + 2] = data[i + 2] * 0.2 + 170 * 0.8;
        ink.push(y * width + x);
      }
    }
  }

  return ink;
};

const alphaAt = (data: Uint8ClampedArray, p: number) => data[p * 4 + 3];

describe('removeStampBackground', () => {
  it('makes the paper transparent and keeps the ink opaque', () => {
    const width = 300;
    const height = 200;
    const data = createPaper(width, height);
    const ink = drawRing(data, width, 150, 100, 60);

    const result = removeStampBackground(data, width, height);

    expect(result.changed).toBe(true);

    // Paper in the corners and in the middle of the ring is gone.
    for (const p of [0, width - 1, (height - 1) * width, 100 * width + 150, 20 * width + 20]) {
      expect(alphaAt(result.data, p)).toBe(0);
    }

    // The ink is kept, fully opaque.
    const opaqueInk = ink.filter((p) => alphaAt(result.data, p) === 255).length;

    expect(opaqueInk / ink.length).toBeGreaterThan(0.9);
  });

  it('keeps the colour of the ink, and never makes it lighter', () => {
    const width = 300;
    const height = 200;
    const data = createPaper(width, height);
    const ink = drawRing(data, width, 150, 100, 60);
    const before = data.slice();

    const result = removeStampBackground(data, width, height);

    for (const p of ink) {
      const i = p * 4;

      if (result.data[i + 3] !== 255) {
        continue;
      }

      // Still blue: the blue channel stays the strongest.
      expect(result.data[i + 2]).toBeGreaterThan(result.data[i]);
      expect(result.data[i + 2]).toBeGreaterThan(result.data[i + 1]);

      // No lighter than in the photo.
      for (let c = 0; c < 3; c++) {
        expect(result.data[i + c]).toBeLessThan(before[i + c] + 1);
      }
    }
  });

  it('removes paper that is shaded across the photo', () => {
    const width = 300;
    const height = 200;
    const data = createPaper(width, height, 0.4);

    drawRing(data, width, 150, 100, 60);

    const result = removeStampBackground(data, width, height);

    expect(result.changed).toBe(true);

    let leftover = 0;
    let paper = 0;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (Math.abs(Math.hypot(x - 150, y - 100) - 60) > 8) {
          paper++;

          // Faint traces near the ink are allowed; nothing that would print.
          if (alphaAt(result.data, y * width + x) > 40) leftover++;
        }
      }
    }

    expect(leftover / paper).toBeLessThan(0.01);
  });

  it('never changes the image it is given', () => {
    const width = 200;
    const height = 150;
    const data = createPaper(width, height);

    drawRing(data, width, 100, 75, 40);

    const before = data.slice();

    removeStampBackground(data, width, height);

    expect(data).toEqual(before);
  });

  it('leaves an image that already has a transparent background as it is', () => {
    const width = 100;
    const height = 100;
    const data = new Uint8ClampedArray(width * height * 4);

    for (let p = 0; p < 2000; p++) {
      data[p * 4 + 2] = 200;
      data[p * 4 + 3] = 255;
    }

    const result = removeStampBackground(data, width, height);

    expect(result.changed).toBe(false);
    expect(result.data).toBe(data);
  });

  it('leaves a photo of blank paper as it is', () => {
    const width = 200;
    const height = 150;

    expect(removeStampBackground(createPaper(width, height), width, height).changed).toBe(false);
  });

  it('leaves an image that is mostly ink as it is', () => {
    const width = 100;
    const height = 100;
    const data = createPaper(width, height);

    for (let y = 0; y < 80; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;

        data[i] = 20;
        data[i + 1] = 30;
        data[i + 2] = 90;
      }
    }

    expect(removeStampBackground(data, width, height).changed).toBe(false);
  });

  it('never leaves a hand shadow as a grey smear', () => {
    const width = 300;
    const height = 200;
    const data = createPaper(width, height);

    // A soft-edged shadow of a hand over the lower half of the photo.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const edge = Math.min(1, Math.max(0, (y - 90 - 20 * Math.sin(x / 40)) / 30));
        const dim = 1 - 0.45 * edge;

        data[i] *= dim;
        data[i + 1] *= dim;
        data[i + 2] *= dim * 0.97;
      }
    }

    drawRing(data, width, 150, 60, 35);

    const result = removeStampBackground(data, width, height);

    if (result.changed) {
      // What is left half clear is ink edges, not wide patches of shadow.
      let half = 0;
      let solid = 0;

      for (let p = 0; p < width * height; p++) {
        const alpha = result.data[p * 4 + 3];

        if (alpha > 217) {
          solid++;
        } else if (alpha > 25) {
          half++;
        }
      }

      expect(half).toBeLessThan(solid);
    }
  });

  it('keeps a faded stamp', () => {
    const width = 240;
    const height = 160;
    const data = createPaper(width, height);

    // Light, washed-out blue ink that fades softly at the edges of its
    // strokes, so much of it ends up half clear.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = Math.abs(Math.hypot(x - 120, y - 80) - 50);

        if (off <= 5) {
          const i = (y * width + x) * 4;
          const ink = 0.7 * (1 - off / 6);

          data[i] = data[i] * (1 - ink) + 90 * ink;
          data[i + 1] = data[i + 1] * (1 - ink) + 120 * ink;
          data[i + 2] = data[i + 2] * (1 - ink) + 200 * ink;
        }
      }
    }

    const result = removeStampBackground(data, width, height);

    expect(result.changed).toBe(true);
    // The ring is still there: its pixels are mostly visible.
    let visible = 0;
    let ring = 0;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (Math.abs(Math.hypot(x - 120, y - 80) - 50) <= 2) {
          ring++;

          if (result.data[(y * width + x) * 4 + 3] > 128) {
            visible++;
          }
        }
      }
    }

    expect(visible / ring).toBeGreaterThan(0.9);
  });

  it('says when a photo could not be cleaned, so a retake can be suggested', () => {
    const width = 200;
    const height = 140;
    const random = createRandom(11);
    const data = new Uint8ClampedArray(width * height * 4);

    // A busy, carpet-like background with no clean paper anywhere.
    for (let p = 0; p < width * height; p++) {
      const v = 60 + random() * 160;

      data[p * 4] = v;
      data[p * 4 + 1] = v * 0.95;
      data[p * 4 + 2] = v * 0.9;
      data[p * 4 + 3] = 255;
    }

    drawRing(data, width, 100, 70, 40);

    const result = removeStampBackground(data, width, height);

    expect(result.changed).toBe(false);
    expect(result.notCleanable).toBe(true);
  });

  it('does not suggest a retake for images that need no cleaning', () => {
    const transparent = new Uint8ClampedArray(40 * 40 * 4);
    const blank = createPaper(120, 80);

    expect(removeStampBackground(transparent, 40, 40).notCleanable === true).toBe(false);
    expect(removeStampBackground(blank, 120, 80).notCleanable === true).toBe(false);
  });

  it('does not suggest a retake when the paper was cleaned', () => {
    const data = createPaper(240, 160);

    drawRing(data, 240, 120, 80, 50);

    const result = removeStampBackground(data, 240, 160);

    expect(result.changed).toBe(true);
    expect(result.notCleanable === true).toBe(false);
  });

  it('leaves very small images as they are', () => {
    expect(removeStampBackground(new Uint8ClampedArray(4 * 4 * 4).fill(255), 4, 4).changed).toBe(false);
  });
});
