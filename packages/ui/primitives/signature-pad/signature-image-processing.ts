import { findSignatureCropRect, SIGNATURE_ANALYSIS_MAX_SIDE } from '@documenso/lib/utils/signature-image-crop';

/**
 * Largest side, in pixels, of the cropped image that is kept. Enough for a
 * sharp stamp in any signature field.
 */
const SIGNATURE_OUTPUT_MAX_SIDE = 2048;

/**
 * Crops an uploaded stamp or signature photo to the stamp, so empty paper
 * around it doesn't make it tiny once it is placed in a field.
 *
 * The image's pixels are never changed: colours, faint lines and the paper
 * are kept as photographed. When the stamp can't be found with confidence,
 * the image is returned as it is.
 */
export const prepareUploadedSignatureImage = (image: HTMLImageElement): HTMLImageElement | HTMLCanvasElement => {
  try {
    const analysisScale = Math.min(1, SIGNATURE_ANALYSIS_MAX_SIDE / Math.max(image.width, image.height));

    const analysis = document.createElement('canvas');
    analysis.width = Math.max(1, Math.round(image.width * analysisScale));
    analysis.height = Math.max(1, Math.round(image.height * analysisScale));

    const analysisCtx = analysis.getContext('2d', { willReadFrequently: true });

    if (!analysisCtx) {
      return image;
    }

    analysisCtx.drawImage(image, 0, 0, analysis.width, analysis.height);

    const { data } = analysisCtx.getImageData(0, 0, analysis.width, analysis.height);

    const rect = findSignatureCropRect(data, analysis.width, analysis.height);

    if (!rect) {
      return image;
    }

    // Map the crop back to the original image and cut it at full resolution.
    const sourceX = Math.max(0, Math.floor(rect.x / analysisScale));
    const sourceY = Math.max(0, Math.floor(rect.y / analysisScale));
    const sourceWidth = Math.min(image.width - sourceX, Math.ceil(rect.width / analysisScale));
    const sourceHeight = Math.min(image.height - sourceY, Math.ceil(rect.height / analysisScale));

    const outputScale = Math.min(1, SIGNATURE_OUTPUT_MAX_SIDE / Math.max(sourceWidth, sourceHeight));

    const cropped = document.createElement('canvas');
    cropped.width = Math.max(1, Math.round(sourceWidth * outputScale));
    cropped.height = Math.max(1, Math.round(sourceHeight * outputScale));

    const croppedCtx = cropped.getContext('2d');

    if (!croppedCtx) {
      return image;
    }

    croppedCtx.imageSmoothingEnabled = true;
    croppedCtx.imageSmoothingQuality = 'high';
    croppedCtx.drawImage(image, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, cropped.width, cropped.height);

    return cropped;
  } catch (err) {
    // Never block an upload because of the crop: fall back to the image as it is.
    console.error(err);

    return image;
  }
};
