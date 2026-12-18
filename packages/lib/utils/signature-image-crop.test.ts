import { describe, expect, it } from 'vitest';

import { findSignatureCropRect, hasTransparentBackground } from './signature-image-crop';

type Rgb = [number, number, number];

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
 * A photo of plain paper: off-white, slightly darker on one side, with noise.
 */
const createPaper = (width: number, height: number, seed = 1) => {
  const random = createRandom(seed);
  const data = new Uint8ClampedArray(width * height * 4);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const light = 170 + 40 * (x / width) + (random() - 0.5) * 12;

      data[i] = light * 0.98;
      data[i + 1] = light * 0.97;
      data[i + 2] = light * 0.93;
      data[i + 3] = 255;
    }
  }

  return data;
};

/**
 * Draws a ring, like the outline of a round stamp, blended over the image.
 */
const drawRing = (
  data: Uint8ClampedArray,
  width: number,
  cx: number,
  cy: number,
  radius: number,
  thickness: number,
  color: Rgb,
  opacity: number,
) => {
  const height = data.length / 4 / width;

  for (let y = Math.max(0, cy - radius - thickness); y <= Math.min(height - 1, cy + radius + thickness); y++) {
    for (let x = Math.max(0, cx - radius - thickness); x <= Math.min(width - 1, cx + radius + thickness); x++) {
      const distance = Math.hypot(x - cx, y - cy);

      if (Math.abs(distance - radius) <= thickness / 2) {
        const i = (y * width + x) * 4;

        data[i] = data[i] * (1 - opacity) + color[0] * opacity;
        data[i + 1] = data[i + 1] * (1 - opacity) + color[1] * opacity;
        data[i + 2] = data[i + 2] * (1 - opacity) + color[2] * opacity;
      }
    }
  }
};

const BLUE: Rgb = [40, 60, 170];
const RED: Rgb = [190, 40, 45];

const contains = (
  rect: { x: number; y: number; width: number; height: number },
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
) => rect.x <= minX && rect.y <= minY && rect.x + rect.width - 1 >= maxX && rect.y + rect.height - 1 >= maxY;

/**
 * A photo of a sheet of lined paper lying on a textured carpet, with faint
 * blue ruled lines broken up by the light (slope tilts them, as in a photo
 * taken at a slight angle), and a small dark text stamp near its top right.
 */
const createSheetOnCarpet = (width: number, height: number, slope: number, stampAtEdge = false) => {
  const random = createRandom(7);
  const data = new Uint8ClampedArray(width * height * 4);

  const sheet = { minX: 60, minY: 300, maxX: width - 60, maxY: height - 180 };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const onSheet = x >= sheet.minX && x <= sheet.maxX && y >= sheet.minY && y <= sheet.maxY;

      // Carpet: grey with strong grain. Sheet: bright with a little noise.
      const light = onSheet ? 225 + (random() - 0.5) * 10 : 135 + (random() - 0.5) * 70;

      data[i] = light;
      data[i + 1] = light * 0.98;
      data[i + 2] = onSheet ? light : light * 0.9;
      data[i + 3] = 255;
    }
  }

  // Ruled lines every 36 pixels, faint blue, with gaps where the light hits.
  for (let line = sheet.minY + 60; line < sheet.maxY - 10; line += 36) {
    for (let x = sheet.minX + 5; x < sheet.maxX - 5; x++) {
      if (Math.floor(x / 70) % 3 === 2) {
        continue;
      }

      const y = Math.round(line + (x - sheet.minX) * slope);

      for (let dy = 0; dy < 3; dy++) {
        const i = ((y + dy) * width + x) * 4;

        data[i] = 150;
        data[i + 1] = 175;
        data[i + 2] = 215;
      }
    }
  }

  // The stamp: two rows of small dark letters.
  // Near the top right, or right against the sheet's right edge.
  const stampLeft = stampAtEdge ? sheet.maxX - 120 : width - 280;
  const stamp = { minX: stampLeft, minY: sheet.minY + 70, maxX: stampLeft + 120, maxY: sheet.minY + 106 };

  for (let row = 0; row < 2; row++) {
    for (let letter = 0; letter < 10; letter++) {
      const lx = stamp.minX + letter * 12;
      const ly = stamp.minY + row * 22;

      for (let y = ly; y < ly + 14; y++) {
        for (let x = lx; x < lx + 8; x++) {
          if ((x + y) % 3 !== 0) {
            const i = (y * width + x) * 4;

            data[i] = 45;
            data[i + 1] = 45;
            data[i + 2] = 55;
          }
        }
      }
    }
  }

  return { data, stamp };
};

describe('findSignatureCropRect', () => {
  it('crops a small stamp in a large photo to the stamp with a margin', () => {
    const width = 800;
    const height = 600;
    const data = createPaper(width, height);

    drawRing(data, width, 400, 300, 40, 4, BLUE, 0.8);

    const rect = findSignatureCropRect(data, width, height);

    expect(rect).not.toBeNull();
    expect(contains(rect!, 358, 258, 442, 342)).toBe(true);
    expect(rect!.width).toBeLessThan(width / 4);
    expect(rect!.height).toBeLessThan(height / 3);
  });

  it('never changes the image pixels', () => {
    const width = 400;
    const height = 300;
    const data = createPaper(width, height);

    drawRing(data, width, 200, 150, 30, 3, RED, 0.8);

    const before = data.slice();

    findSignatureCropRect(data, width, height);

    expect(data).toEqual(before);
  });

  it('keeps a signature that sits beside the stamp', () => {
    const width = 800;
    const height = 600;
    const data = createPaper(width, height);

    drawRing(data, width, 300, 300, 40, 4, BLUE, 0.8);

    // A separate stroke well to the right of the stamp.
    for (let x = 450; x <= 560; x++) {
      const y = Math.round(300 + 15 * Math.sin(x / 8));

      for (let dy = -1; dy <= 1; dy++) {
        const i = ((y + dy) * width + x) * 4;

        data[i] = 30;
        data[i + 1] = 35;
        data[i + 2] = 80;
      }
    }

    const rect = findSignatureCropRect(data, width, height);

    expect(rect).not.toBeNull();
    expect(contains(rect!, 258, 258, 560, 342)).toBe(true);
  });

  it('finds a faint coloured stamp', () => {
    const width = 800;
    const height = 600;
    const data = createPaper(width, height);

    drawRing(data, width, 400, 300, 40, 4, [110, 50, 150], 0.45);

    const rect = findSignatureCropRect(data, width, height);

    expect(rect).not.toBeNull();
    expect(contains(rect!, 358, 258, 442, 342)).toBe(true);
  });

  it('ignores the lines of ruled paper', () => {
    const width = 800;
    const height = 600;
    const data = createPaper(width, height);

    for (let y = 40; y < height; y += 40) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;

        data[i] = 140;
        data[i + 1] = 155;
        data[i + 2] = 190;
      }
    }

    drawRing(data, width, 400, 300, 40, 4, BLUE, 0.8);

    const rect = findSignatureCropRect(data, width, height);

    expect(rect).not.toBeNull();
    expect(rect!.width).toBeLessThan(width / 4);
  });

  it('ignores a dark table along the edge of the photo', () => {
    const width = 800;
    const height = 600;
    const data = createPaper(width, height);

    // A dark table along the left side, with a slanted page edge.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < 80 + y / 10; x++) {
        const i = (y * width + x) * 4;

        data[i] = 50;
        data[i + 1] = 42;
        data[i + 2] = 35;
      }
    }

    drawRing(data, width, 450, 300, 40, 4, BLUE, 0.8);

    const rect = findSignatureCropRect(data, width, height);

    expect(rect).not.toBeNull();
    expect(contains(rect!, 408, 258, 492, 342)).toBe(true);
    expect(rect!.x).toBeGreaterThan(200);
  });

  it('keeps the image as it is when nothing stands out', () => {
    const width = 800;
    const height = 600;

    expect(findSignatureCropRect(createPaper(width, height), width, height)).toBeNull();
  });

  it('keeps the image as it is when the stamp already fills it', () => {
    const width = 300;
    const height = 300;
    const data = createPaper(width, height);

    drawRing(data, width, 150, 150, 130, 8, BLUE, 0.8);

    expect(findSignatureCropRect(data, width, height)).toBeNull();
  });

  it('keeps the image as it is when most of it stands out', () => {
    const width = 400;
    const height = 300;
    const data = createPaper(width, height);

    // A busy high-contrast pattern all over the photo.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if ((Math.floor(x / 3) + Math.floor(y / 3)) % 2 === 0) {
          const i = (y * width + x) * 4;

          data[i] = 20;
          data[i + 1] = 20;
          data[i + 2] = 20;
        }
      }
    }

    expect(findSignatureCropRect(data, width, height)).toBeNull();
  });

  it('keeps very small images as they are', () => {
    expect(findSignatureCropRect(new Uint8ClampedArray(4 * 4 * 4).fill(255), 4, 4)).toBeNull();
  });

  it('crops an image with a transparent background to its visible pixels', () => {
    const width = 400;
    const height = 300;
    const data = new Uint8ClampedArray(width * height * 4);

    for (let y = 130; y <= 170; y++) {
      for (let x = 180; x <= 220; x++) {
        const i = (y * width + x) * 4;

        data[i + 2] = 200;
        data[i + 3] = 255;
      }
    }

    expect(hasTransparentBackground(data)).toBe(true);

    const rect = findSignatureCropRect(data, width, height);

    expect(rect).not.toBeNull();
    expect(contains(rect!, 180, 130, 220, 170)).toBe(true);
    expect(rect!.width).toBeLessThan(60);
  });
  it('finds a small stamp on a sheet of lined paper lying on a carpet', () => {
    const width = 768;
    const height = 1024;
    const { data, stamp } = createSheetOnCarpet(width, height, 0);

    const rect = findSignatureCropRect(data, width, height);

    expect(rect).not.toBeNull();
    expect(contains(rect!, stamp.minX, stamp.minY, stamp.maxX, stamp.maxY)).toBe(true);
    expect(rect!.width).toBeLessThan(width / 3);
    expect(rect!.height).toBeLessThan(height / 8);
  });

  it('ignores ruled lines that are slightly slanted in the photo', () => {
    const width = 768;
    const height = 1024;
    const { data, stamp } = createSheetOnCarpet(width, height, 0.06);

    const rect = findSignatureCropRect(data, width, height);

    expect(rect).not.toBeNull();
    expect(contains(rect!, stamp.minX, stamp.minY, stamp.maxX, stamp.maxY)).toBe(true);
    expect(rect!.width).toBeLessThan(width / 3);
    expect(rect!.height).toBeLessThan(height / 6);
  });
  it('keeps all of a stamp that reaches the edge of the sheet', () => {
    const width = 768;
    const height = 1024;
    const { data, stamp } = createSheetOnCarpet(width, height, 0, true);

    const rect = findSignatureCropRect(data, width, height);

    expect(rect).not.toBeNull();
    expect(contains(rect!, stamp.minX, stamp.minY, stamp.maxX, stamp.maxY)).toBe(true);
    expect(rect!.width).toBeLessThan(width / 3);
  });

  it('keeps the frame of a rectangular stamp under light that fades across the photo', () => {
    const width = 800;
    const height = 600;
    const data = createPaper(width, height);

    // Light falling off strongly towards the left of the photo.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const shade = 0.55 + 0.45 * (x / width);

        data[i] *= shade;
        data[i + 1] *= shade;
        data[i + 2] *= shade;
      }
    }

    // A rectangular stamp: a thin frame around two rows of letters.
    const frame = { minX: 470, minY: 380, maxX: 690, maxY: 480 };

    for (let y = frame.minY; y <= frame.maxY; y++) {
      for (let x = frame.minX; x <= frame.maxX; x++) {
        const onFrame = x - frame.minX < 4 || frame.maxX - x < 4 || y - frame.minY < 4 || frame.maxY - y < 4;
        const onLetter =
          x > frame.minX + 30 &&
          x < frame.maxX - 30 &&
          ((y > frame.minY + 25 && y < frame.minY + 45) || (y > frame.minY + 60 && y < frame.minY + 75)) &&
          Math.floor(x / 9) % 2 === 0;

        if (onFrame || onLetter) {
          const i = (y * width + x) * 4;

          data[i] = 110;
          data[i + 1] = 50;
          data[i + 2] = 150;
        }
      }
    }

    const rect = findSignatureCropRect(data, width, height);

    expect(rect).not.toBeNull();
    expect(contains(rect!, frame.minX, frame.minY, frame.maxX, frame.maxY)).toBe(true);
  });
});
