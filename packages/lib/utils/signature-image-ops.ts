/**
 * Small image operations shared by the stamp cleanup and the stamp locator.
 * Planes are Float32Arrays of one channel, row by row; masks are Uint8Arrays
 * of 0 and 1. All are pure, so they run the same in the browser and in tests.
 */

/** Brightness of a colour (ITU-R BT.601 weights). */
export const luminance = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;

/**
 * A small copy of RGBA data, box-averaged so that every pixel of the photo
 * counts: three planes (R, G, B) of w by h.
 */
export const downscale = (data: Uint8ClampedArray, width: number, height: number, w: number, h: number) => {
  const planes = [new Float32Array(w * h), new Float32Array(w * h), new Float32Array(w * h)];
  const count = new Float32Array(w * h);

  for (let y = 0; y < height; y++) {
    const sy = Math.floor((y * h) / height) * w;

    for (let x = 0; x < width; x++) {
      const p = sy + Math.floor((x * w) / width);

      for (let c = 0; c < 3; c++) {
        planes[c][p] += data[(y * width + x) * 4 + c];
      }

      count[p]++;
    }
  }

  for (const plane of planes) {
    for (let p = 0; p < w * h; p++) {
      plane[p] /= count[p];
    }
  }

  return planes;
};

/** The box around pixels given by index. */
export const boxOf = (pixels: number[], w: number) => {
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
export const percentile = (values: Float32Array, q: number, keep?: Uint8Array) => {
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
export const grow = (mask: Uint8Array, w: number, h: number, r: number) => {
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
export const boxMean = (plane: Float32Array, w: number, h: number, r: number) => {
  const rows = new Float64Array(w * h);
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
