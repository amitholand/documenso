import 'react-image-crop/dist/ReactCrop.css';

import { Trans } from '@lingui/react/macro';
import { CropIcon, RotateCwIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { type PercentCrop, ReactCrop } from 'react-image-crop';

import { Button } from '../button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../dialog';
import {
  type PreparedStampImage,
  rotateStampPhoto,
  type StampCrop,
  type StampRotation,
} from './signature-image-processing';

const WHOLE_PHOTO: PercentCrop = { unit: '%', x: 0, y: 0, width: 100, height: 100 };

export type StampCropResult = {
  /** The photo, turned as the signer chose. */
  photo: HTMLCanvasElement;
  /** The part the signer marked, in the photo's pixels, or null for all of it. */
  crop: StampCrop | null;
  /** The finished stamp, when the signer accepted the one found for them. */
  prepared?: PreparedStampImage;
};

export type SignaturePadCropDialogProps = {
  photo: HTMLCanvasElement | null;
  /** Where the stamp was found, in the photo's pixels: the frame starts there. */
  frame: StampCrop | null;
  /** The finished stamp, when it was found with confidence: shown for a check first. */
  preview: PreparedStampImage | null;
  onDone: (result: StampCropResult) => void;
  /** Called when the signer closes the dialog (X, Escape or tapping outside). */
  onCancel: () => void;
};

const toPercent = (frame: StampCrop | null, photo: HTMLCanvasElement | null): PercentCrop =>
  frame && photo
    ? {
        unit: '%',
        x: (frame.x / photo.width) * 100,
        y: (frame.y / photo.height) * 100,
        width: (frame.width / photo.width) * 100,
        height: (frame.height / photo.height) * 100,
      }
    : WHOLE_PHOTO;

/**
 * Shows the stamp found on the photo for a check, or, when it wasn't found
 * with confidence or the signer wants to fix it, lets them mark the stamp
 * and turn it upright. The frame starts where the stamp was found, or around
 * the whole photo, so continuing without touching it is safe.
 */
export const SignaturePadCropDialog = ({ photo, frame, preview, onDone, onCancel }: SignaturePadCropDialogProps) => {
  const [rotation, setRotation] = useState<StampRotation>(0);
  const [crop, setCrop] = useState<PercentCrop>(() => toPercent(frame, photo));
  const [isReviewing, setIsReviewing] = useState(preview !== null);

  useEffect(() => {
    setRotation(0);
    setCrop(toPercent(frame, photo));
    setIsReviewing(preview !== null);
  }, [photo, frame, preview]);

  const previewUrl = useMemo(() => preview?.image.toDataURL('image/png'), [preview]);

  const turned = useMemo(() => (photo ? rotateStampPhoto(photo, rotation) : null), [photo, rotation]);
  const previewSource = useMemo(() => turned?.toDataURL('image/jpeg', 0.9), [turned]);

  const finish = () => {
    if (!turned) {
      return;
    }

    const isWholePhoto = crop.width >= 99.5 && crop.height >= 99.5;

    onDone({
      photo: turned,
      crop: isWholePhoto
        ? null
        : {
            x: Math.round((crop.x / 100) * turned.width),
            y: Math.round((crop.y / 100) * turned.height),
            width: Math.max(1, Math.round((crop.width / 100) * turned.width)),
            height: Math.max(1, Math.round((crop.height / 100) * turned.height)),
          },
    });
  };

  const rotate = () => {
    setRotation((current) => ((current + 90) % 360) as StampRotation);
    setCrop(WHOLE_PHOTO);
  };

  return (
    // Closing the dialog cancels, as people expect: only Continue uses the photo.
    <Dialog open={photo !== null} onOpenChange={(open) => !open && onCancel()}>
      <DialogContent position="center" className="max-h-[100dvh] grid-rows-[auto_minmax(0,1fr)_auto]">
        {isReviewing && preview && photo ? (
          <>
            <DialogHeader>
              <DialogTitle>
                <Trans>Is this your stamp?</Trans>
              </DialogTitle>
              <DialogDescription>
                <Trans>This is how it will look on the document.</Trans>
              </DialogDescription>
            </DialogHeader>

            <div className="flex min-h-0 items-center justify-center overflow-hidden rounded-md border bg-white p-4">
              <img src={previewUrl} alt="" className="max-h-[50dvh] w-auto object-contain" />
            </div>

            <DialogFooter className="flex-col gap-2 sm:flex-row sm:justify-between">
              <Button type="button" variant="ghost" className="h-11" onClick={() => setIsReviewing(false)}>
                <CropIcon className="me-2 h-4 w-4" aria-hidden="true" />
                <Trans>Fix the crop</Trans>
              </Button>

              <Button
                type="button"
                className="h-12 text-base sm:min-w-40"
                onClick={() => onDone({ photo, crop: frame, prepared: preview })}
              >
                <Trans>Continue</Trans>
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>
                <Trans>Mark your stamp</Trans>
              </DialogTitle>
              <DialogDescription>
                {frame ? (
                  <Trans>Check that the frame is around the stamp, then tap Continue.</Trans>
                ) : (
                  <Trans>Drag the frame around the stamp. If everything looks good, tap Continue.</Trans>
                )}
              </DialogDescription>
            </DialogHeader>

            <div className="flex min-h-0 items-center justify-center overflow-hidden rounded-md bg-muted">
              {previewSource && (
                <ReactCrop
                  crop={crop}
                  onChange={(_, percentCrop) => setCrop(percentCrop)}
                  keepSelection
                  minWidth={24}
                  minHeight={24}
                >
                  <img src={previewSource} alt="" className="max-h-[55dvh] w-auto object-contain" />
                </ReactCrop>
              )}
            </div>

            <DialogFooter className="flex-row gap-2 sm:justify-between">
              <Button type="button" variant="outline" className="h-11" onClick={rotate}>
                <RotateCwIcon className="me-2 h-4 w-4" aria-hidden="true" />
                <Trans>Rotate</Trans>
              </Button>

              <Button type="button" className="h-11 flex-1 sm:flex-none" onClick={finish}>
                <Trans>Continue</Trans>
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
};

export default SignaturePadCropDialog;
