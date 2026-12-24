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

/** Fills pixels that `inside` picks with ink of the given colour, and returns them. */
const paint = (
  data: Uint8ClampedArray,
  width: number,
  inside: (x: number, y: number) => boolean,
  colour: [number, number, number],
) => {
  const height = data.length / 4 / width;
  const ink: number[] = [];

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (inside(x, y)) {
        data.set(colour, (y * width + x) * 4);
        ink.push(y * width + x);
      }
    }
  }

  return ink;
};

/** Share of the given pixels that stay opaque. */
const opaqueShare = (data: Uint8ClampedArray, pixels: number[]) =>
  pixels.filter((p) => alphaAt(data, p) > 200).length / pixels.length;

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

  it('keeps solid ink of any size, like a filled logo or a wide bar', () => {
    for (const barWidth of [20, 120, 500]) {
      const data = createPaper(800, 400);
      const ink = paint(data, 800, (x, y) => x >= 150 && x < 150 + barWidth && y >= 100 && y < 300, [40, 70, 160]);

      expect(opaqueShare(cleanStampImage(data, 800, 400).data, ink)).toBeGreaterThan(0.99);
    }
  });

  it('keeps a filled block, and clears the paper-coloured letters inside it', () => {
    const data = createPaper(600, 400);
    const isLetter = (x: number, y: number) => y >= 180 && y < 220 && x % 60 < 30 && x >= 150 && x < 450;
    const block = paint(
      data,
      600,
      (x, y) => x >= 100 && x < 500 && y >= 100 && y < 300 && !isLetter(x, y),
      [160, 40, 50],
    );
    const letters = Array.from({ length: 600 * 400 }, (_, p) => p).filter((p) =>
      isLetter(p % 600, Math.floor(p / 600)),
    );
    const result = cleanStampImage(data, 600, 400).data;

    expect(opaqueShare(result, block)).toBeGreaterThan(0.99);
    expect(letters.every((p) => alphaAt(result, p) < 32)).toBe(true);
  });

  it("keeps black and dark grey ink, which has the paper's tint", () => {
    for (const grey of [30, 75]) {
      const data = createPaper(500, 500);
      const ink = paint(data, 500, (x, y) => Math.hypot(x - 250, y - 250) < 160, [grey, grey * 0.98, grey * 0.94]);

      expect(opaqueShare(cleanStampImage(data, 500, 500).data, ink)).toBeGreaterThan(0.99);
    }
  });

  it('keeps very bold lettering', () => {
    const data = createPaper(900, 300);
    const ink = paint(data, 900, (x, y) => y >= 60 && y < 240 && x >= 100 && x < 800 && x % 140 < 70, [90, 30, 110]);

    expect(opaqueShare(cleanStampImage(data, 900, 300).data, ink)).toBeGreaterThan(0.99);
  });

  it('removes a hard shadow that comes in from the edge of the photo, leaving at most a faint line', () => {
    const data = createPaper(600, 400);

    for (let p = 0; p < 600 * 400; p++) {
      if (p % 600 > 400 - Math.floor(p / 600) / 2) {
        for (let c = 0; c < 3; c++) {
          data[p * 4 + c] *= 0.55;
        }
      }
    }

    const ink = drawRing(data, 600, 250, 200, 90);
    const result = cleanStampImage(data, 600, 400).data;
    const isInk = new Set(ink);
    const leftover = Array.from({ length: 600 * 400 }, (_, p) => p).filter(
      (p) => !isInk.has(p) && alphaAt(result, p) > 64,
    );
    const awayFromShadowEdge = leftover.filter((p) => Math.abs((p % 600) - (400 - Math.floor(p / 600) / 2)) > 8);

    expect(leftover.length / (600 * 400)).toBeLessThan(0.02);
    expect(awayFromShadowEdge.length / (600 * 400)).toBeLessThan(0.002);
    expect(opaqueShare(result, ink)).toBeGreaterThan(0.95);
  });

  it('keeps the ink at the bottom of an image whose size is not a round number', () => {
    const data = createPaper(268, 209);
    const ink = paint(data, 268, (x, y) => y >= 185 && y < 195 && x >= 40 && x < 228, [30, 50, 120]);

    expect(opaqueShare(cleanStampImage(data, 268, 209).data, ink)).toBeGreaterThan(0.99);
  });

  it('clears a patterned table (wood grain) along any side of the photo, and keeps the stamp', () => {
    // Each side as a test of a pixel's position.
    const sides = [
      (x: number) => x >= 540,
      (x: number) => 60 > x,
      (_: number, y: number) => 50 > y,
      (_: number, y: number) => y >= 350,
    ];

    for (const isTable of sides) {
      const data = createPaper(600, 400);
      const table = paint(data, 600, isTable, [120, 75, 40]);

      for (const p of table) {
        // Dark grain lines, like a wooden table.
        if ((p % 600) % 9 < 3 || Math.floor(p / 600) % 23 < 2) {
          data.set([60, 35, 18], p * 4);
        }
      }

      const ink = drawRing(data, 600, 300, 200, 80);
      const result = cleanStampImage(data, 600, 400).data;

      expect(table.filter((p) => alphaAt(result, p) > 32).length / table.length).toBeLessThan(0.02);
      expect(opaqueShare(result, ink)).toBeGreaterThan(0.95);
    }
  });

  it('keeps solid ink that runs off the edge of the photo', () => {
    const data = createPaper(600, 400);
    const ink = paint(data, 600, (x, y) => x < 220 && y >= 120 && y < 280, [40, 70, 160]);

    expect(opaqueShare(cleanStampImage(data, 600, 400).data, ink)).toBeGreaterThan(0.99);
  });
  it('keeps a light pen line whole and readable, down to its faintest end', () => {
    const width = 500;
    const height = 400;
    const random = createRandom(7);
    const noise = () => Math.sqrt(-2 * Math.log(random() + 1e-9)) * Math.cos(2 * Math.PI * random()) * 4;
    // A thin teal line, 2-3 pixels wide, that fades from 20% to 6% darker than the paper.
    const line = Array.from({ length: 1000 }, (_, i) => {
      const t = i / 1000;

      return { x: 60 + 380 * t, y: 80 + 260 * t + 60 * Math.sin(t * 14), darkness: 0.2 - 0.14 * t };
    });
    const shade = new Float32Array(width * height);

    for (const { x, y, darkness } of line) {
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const px = Math.round(x) + dx;
          const py = Math.round(y) + dy;
          const cover = Math.max(0, 1 - Math.max(0, Math.hypot(px - x, py - y) - 0.8) / 0.8);

          shade[py * width + px] = Math.max(shade[py * width + px], darkness * cover);
        }
      }
    }

    const data = new Uint8ClampedArray(width * height * 4);

    for (let p = 0; p < width * height; p++) {
      [196, 222, 226].forEach((paper, c) => {
        data[p * 4 + c] = paper * (1 - shade[p] * [1.25, 1, 0.95][c]) + noise();
      });
      data[p * 4 + 3] = 255;
    }

    const result = cleanStampImage(data, width, height).data;
    // How dark a pixel looks on white paper.
    const shown = (p: number) => (result[p * 4 + 3] / 255) * (1 - Math.min(...result.subarray(p * 4, p * 4 + 3)) / 255);
    const readable = line.filter(({ x, y }) =>
      [-1, 0, 1].some((dy) =>
        [-1, 0, 1].some((dx) => shown((Math.round(y) + dy) * width + Math.round(x) + dx) >= 0.12),
      ),
    );
    const nearLine = (p: number) => {
      const x = p % width;
      const y = (p - x) / width;

      return line.some((point) => Math.hypot(point.x - x, point.y - y) <= 5);
    };
    const specks = Array.from({ length: width * height }, (_, p) => p).filter((p) => shown(p) >= 0.12 && !nearLine(p));

    expect(readable.length / line.length).toBeGreaterThan(0.95);
    expect(specks.length).toBe(0);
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

  it('leaves out specks far from the ink, but keeps a line of small letters next to it', () => {
    const data = new Uint8ClampedArray(400 * 400 * 4);
    const mark = (x0: number, y0: number, size: number) => {
      for (let y = y0; y < y0 + size; y++) {
        for (let x = x0; x < x0 + size; x++) {
          data[(y * 400 + x) * 4 + 3] = 255;
        }
      }
    };

    // A solid block, a line of small letters under it, and two specks of noise far away.
    mark(100, 50, 120);
    for (const x of [100, 112, 124, 136, 148]) {
      mark(x, 178, 8);
    }
    mark(380, 380, 2);
    mark(10, 390, 2);

    expect(findInkBounds(data, 400, 400, 0)).toEqual({ x: 100, y: 50, width: 120, height: 136 });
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
