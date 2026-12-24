import { describe, expect, it } from 'vitest';

import { findStamp } from './signature-image-locate';

/** Deterministic pseudo-random numbers, so the noise is the same on every run. */
const createRandom = (seed: number) => {
  let state = seed;

  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;

    return state / 4294967296;
  };
};

/** A wooden table with grain, filling the photo. */
const createTable = (width: number, height: number) => {
  const random = createRandom(7);
  const data = new Uint8ClampedArray(width * height * 4);

  for (let p = 0; p < width * height; p++) {
    const x = p % width;
    const grain = x % 11 < 3 ? 0.55 : 1;
    const light = grain * (0.85 + random() * 0.3);

    data.set([130 * light, 82 * light, 45 * light, 255], p * 4);
  }

  return data;
};

/** Lays a sheet of light paper on the photo. */
const addSheet = (data: Uint8ClampedArray, width: number, x0: number, y0: number, x1: number, y1: number) => {
  const random = createRandom(11);

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const light = 225 + (random() - 0.5) * 8;

      data.set([light, light * 0.98, light * 0.95], (y * width + x) * 4);
    }
  }
};

/** Draws a ring of blue ink. */
const addRing = (data: Uint8ClampedArray, width: number, cx: number, cy: number, radius: number) => {
  const height = data.length / 4 / width;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (Math.abs(Math.hypot(x - cx, y - cy) - radius) <= 4) {
        data.set([40, 60, 160], (y * width + x) * 4);
      }
    }
  }
};

describe('findStamp', () => {
  it('finds a stamp on a sheet lying on a table, and is sure of it', () => {
    const data = createTable(1000, 750);

    addSheet(data, 1000, 300, 200, 700, 560);
    addRing(data, 1000, 500, 380, 90);

    const { frame, sure } = findStamp(data, 1000, 750);

    expect(sure).toBe(true);
    // Around the whole ring, and inside the sheet.
    expect(frame).toMatchObject({
      x: expect.toSatisfy((x: number) => x >= 300 && x <= 500 - 94),
      y: expect.toSatisfy((y: number) => y <= 380 - 94),
    });

    const { x = 0, y = 0, width = 0, height = 0 } = frame ?? {};

    expect(x + width).toBeGreaterThanOrEqual(500 + 94);
    expect(x + width).toBeLessThanOrEqual(700);
    expect(y + height).toBeGreaterThanOrEqual(380 + 94);
  });

  it('is unsure when the stamp runs off the sheet', () => {
    const data = createTable(1000, 750);

    addSheet(data, 1000, 300, 200, 700, 560);
    addRing(data, 1000, 660, 380, 90);

    expect(findStamp(data, 1000, 750).sure).toBe(false);
  });

  it('is unsure when two sheets both hold ink', () => {
    const data = createTable(1200, 700);

    addSheet(data, 1200, 80, 150, 520, 550);
    addSheet(data, 1200, 680, 150, 1120, 550);
    addRing(data, 1200, 300, 350, 80);
    addRing(data, 1200, 900, 350, 80);

    expect(findStamp(data, 1200, 700).sure).toBe(false);
  });

  it('finds nothing on a blank sheet', () => {
    const data = createTable(800, 600);

    addSheet(data, 800, 200, 150, 600, 450);

    expect(findStamp(data, 800, 600)).toEqual({ frame: null, sure: false });
  });
});
