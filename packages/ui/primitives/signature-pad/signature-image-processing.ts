import { removeStampBackground } from '@documenso/lib/utils/signature-image-background';
import { findSignatureCropRect, SIGNATURE_ANALYSIS_MAX_SIDE } from '@documenso/lib/utils/signature-image-crop';

/**
 * Largest side, in pixels, of the cropped image that is kept. Enough for a
 * sharp stamp in any signature field.
 */
const SIGNATURE_OUTPUT_MAX_SIDE = 2048;

export type PreparedSignatureImage = {
  image: HTMLImageElement | HTMLCanvasElement;
  /**
   * True when the paper around the stamp couldn't be cleaned (a busy
   * background, a heavy shadow), so a new photo would likely come out better.
   */
  needsBetterPhoto: boolean;
};

/**
 * Prepares an uploaded stamp photo for a signature field:
 * - crops it to the stamp, so empty paper around it doesn't make it tiny once
 *   it is placed in a field,
 * - makes the paper around the stamp transparent, so no tinted box of photo
 *   paper is left around it in the PDF, which turns into grey haze or dots
 *   when the signed document is printed and scanned.
 *
 * The stamp's own colours and detail are kept. Each step is skipped when it
 * can't be done with confidence, and on any error the image is returned as it
 * is.
 */
export const prepareUploadedSignatureImage = (image: HTMLImageElement): PreparedSignatureImage => {
  const asIs: PreparedSignatureImage = { image, needsBetterPhoto: false };

  try {
    const analysisScale = Math.min(1, SIGNATURE_ANALYSIS_MAX_SIDE / Math.max(image.width, image.height));

    const analysis = document.createElement('canvas');
    analysis.width = Math.max(1, Math.round(image.width * analysisScale));
    analysis.height = Math.max(1, Math.round(image.height * analysisScale));

    const analysisCtx = analysis.getContext('2d', { willReadFrequently: true });

    if (!analysisCtx) {
      return asIs;
    }

    analysisCtx.drawImage(image, 0, 0, analysis.width, analysis.height);

    const { data } = analysisCtx.getImageData(0, 0, analysis.width, analysis.height);

    const rect = findSignatureCropRect(data, analysis.width, analysis.height);

    // Map the crop back to the original image and cut it at full resolution.
    // Without a crop, the whole image is used.
    const sourceX = rect ? Math.max(0, Math.floor(rect.x / analysisScale)) : 0;
    const sourceY = rect ? Math.max(0, Math.floor(rect.y / analysisScale)) : 0;
    const sourceWidth = rect ? Math.min(image.width - sourceX, Math.ceil(rect.width / analysisScale)) : image.width;
    const sourceHeight = rect ? Math.min(image.height - sourceY, Math.ceil(rect.height / analysisScale)) : image.height;

    const outputScale = Math.min(1, SIGNATURE_OUTPUT_MAX_SIDE / Math.max(sourceWidth, sourceHeight));

    const cropped = document.createElement('canvas');
    cropped.width = Math.max(1, Math.round(sourceWidth * outputScale));
    cropped.height = Math.max(1, Math.round(sourceHeight * outputScale));

    const croppedCtx = cropped.getContext('2d');

    if (!croppedCtx) {
      return asIs;
    }

    croppedCtx.imageSmoothingEnabled = true;
    croppedCtx.imageSmoothingQuality = 'high';
    croppedCtx.drawImage(image, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, cropped.width, cropped.height);

    // Remove the paper around the stamp. When that isn't safe (a busy
    // background, an image that already has a transparent background), the
    // cropped photo is kept as it is.
    let needsBetterPhoto = false;

    try {
      const pixels = croppedCtx.getImageData(0, 0, cropped.width, cropped.height);
      const result = removeStampBackground(pixels.data, cropped.width, cropped.height);

      if (result.changed) {
        pixels.data.set(result.data);
        croppedCtx.putImageData(pixels, 0, 0);
      }

      needsBetterPhoto = result.notCleanable === true;
    } catch (err) {
      console.error(err);
    }

    return { image: cropped, needsBetterPhoto };
  } catch (err) {
    // Never block an upload because of the crop: fall back to the image as it is.
    console.error(err);

    return asIs;
  }
};
