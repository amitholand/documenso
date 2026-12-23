import { describe, expect, it } from 'vitest';

import { cleanStampImage, findInkBounds, hasTransparentBackground } from './signature-image-flatten';

/** Deterministic pseudo-random numbers, so the noise is the same on every run. */
const createRandom = (seed: number) => {
  let state = seed;

  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;

    return state / 4294967296;
  };
};

/** A photo of grey-cream paper with grain, optionally shaded from left to right. */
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

/** Draws a ring of blue ink, like a round stamp, and returns its pixels. */
const drawRing = (data: Uint8ClampedArray, width: number, cx: number, cy: number, radius: number, strength = 0.8) => {
  const height = data.length / 4 / width;
  const ink: number[] = [];

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (Math.abs(Math.hypot(x - cx, y - cy) - radius) <= 3) {
        const i = (y * width + x) * 4;

        data[i] = data[i] * (1 - strength) + 30 * strength;
        data[i + 1] = data[i + 1] * (1 - strength) + 60 * strength;
        data[i + 2] = data[i + 2] * (1 - strength) + 170 * strength;
        ink.push(y * width + x);
      }
    }
  }

  return ink;
};

const alphaAt = (data: Uint8ClampedArray, pixel: number) => data[pixel * 4 + 3];

describe('cleanStampImage', () => {
  it('makes the paper transparent and keeps the ink opaque', () => {
    const data = createPaper(240, 160);
    const ink = drawRing(data, 240, 120, 80, 50);
    const result = cleanStampImage(data, 240, 160);

    expect(result.changed).toBe(true);
    // Paper far from the ring.
    expect(alphaAt(result.data, 10 * 240 + 10)).toBe(0);
    expect(alphaAt(result.data, 80 * 240 + 120)).toBe(0);
    // Most of the ring stays fully opaque.
    expect(ink.filter((p) => alphaAt(result.data, p) === 255).length / ink.length).toBeGreaterThan(0.9);
  });

  it('keeps the colour of the ink, and never makes it lighter', () => {
    const data = createPaper(240, 160);
    const ink = drawRing(data, 240, 120, 80, 50);
    const result = cleanStampImage(data, 240, 160);

    for (const p of ink.filter((q) => alphaAt(result.data, q) === 255)) {
      const i = p * 4;

      expect(result.data[i + 2]).toBeGreaterThan(result.data[i]);
      expect(result.data[i]).toBeLessThanOrEqual(data[i]);
      expect(result.data[i + 2]).toBeLessThanOrEqual(data[i + 2]);
    }
  });

  it('removes paper that is shaded across the photo', () => {
    const data = createPaper(300, 200, 0.5);

    drawRing(data, 300, 150, 100, 60);

    const result = cleanStampImage(data, 300, 200);
    let leftover = 0;

    for (let y = 0; y < 200; y++) {
      for (let x = 0; x < 300; x++) {
        const offRing = Math.abs(Math.hypot(x - 150, y - 100) - 60) > 8;

        if (offRing && alphaAt(result.data, y * 300 + x) > 40) {
          leftover++;
        }
      }
    }

    expect(leftover / (300 * 200)).toBeLessThan(0.01);
  });

  it('keeps a faded stamp', () => {
    const data = createPaper(240, 160);
    const ink = drawRing(data, 240, 120, 80, 50, 0.5);
    const result = cleanStampImage(data, 240, 160);

    expect(result.changed).toBe(true);
    expect(ink.filter((p) => alphaAt(result.data, p) > 128).length / ink.length).toBeGreaterThan(0.9);
  });

  it('never changes the image it is given', () => {
    const data = createPaper(120, 80);

    drawRing(data, 120, 60, 40, 25);

    const copy = Uint8ClampedArray.from(data);

    cleanStampImage(data, 120, 80);

    expect(data).toEqual(copy);
  });

  it('leaves an image that already has a transparent background as it is', () => {
    const data = new Uint8ClampedArray(64 * 64 * 4);

    data.fill(255);

    for (let i = 3; i < data.length; i += 8) {
      data[i] = 0;
    }

    const result = cleanStampImage(data, 64, 64);

    expect(result.changed).toBe(false);
    expect(result.data).toBe(data);
  });

  it('leaves a photo of blank paper and very small images as they are', () => {
    expect(cleanStampImage(createPaper(120, 80), 120, 80).changed).toBe(false);
    expect(cleanStampImage(createPaper(10, 10), 10, 10).changed).toBe(false);
  });

  it('finds no problem with a clean stamp', () => {
    const data = createPaper(240, 160);

    drawRing(data, 240, 120, 80, 50);

    const result = cleanStampImage(data, 240, 160);

    expect(result.needsBetterPhoto).toBe(false);
    expect(result.strayMarkDensity).toBe(0);
  });

  it('notices the marks a busy background leaves', () => {
    const width = 300;
    const height = 200;
    const random = createRandom(11);
    const data = new Uint8ClampedArray(width * height * 4);

    // A speckled, carpet-like surface with a stamp on it.
    for (let p = 0; p < width * height; p++) {
      const v = random() < 0.15 ? 60 + random() * 60 : 200;

      data[p * 4] = v;
      data[p * 4 + 1] = v * 0.97;
      data[p * 4 + 2] = v * 0.93;
      data[p * 4 + 3] = 255;
    }

    drawRing(data, width, 150, 100, 60);

    const result = cleanStampImage(data, width, height);

    expect(result.needsBetterPhoto).toBe(true);
  });
});

describe('findInkBounds', () => {
  it('trims to the visible ink with a margin, without cutting it', () => {
    const data = new Uint8ClampedArray(100 * 80 * 4);

    for (let y = 30; y < 50; y++) {
      for (let x = 40; x < 70; x++) {
        data[(y * 100 + x) * 4 + 3] = 255;
      }
    }

    const box = findInkBounds(data, 100, 80, 0.1);

    expect(box).toEqual({ x: 37, y: 27, width: 36, height: 26 });
  });

  it('ignores marks too faint to print, and returns null when nothing shows', () => {
    const data = new Uint8ClampedArray(20 * 20 * 4);

    data[(5 * 20 + 5) * 4 + 3] = 10;

    expect(findInkBounds(data, 20, 20)).toBeNull();
  });
});

describe('hasTransparentBackground', () => {
  it('tells see-through images from opaque photos', () => {
    const opaque = new Uint8ClampedArray(10 * 10 * 4).fill(255);
    const seeThrough = Uint8ClampedArray.from(opaque);

    seeThrough[3] = 0;
    seeThrough[7] = 0;

    expect(hasTransparentBackground(opaque)).toBe(false);
    expect(hasTransparentBackground(seeThrough)).toBe(true);
  });
});
