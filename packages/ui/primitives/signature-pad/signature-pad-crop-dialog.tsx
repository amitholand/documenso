import 'react-image-crop/dist/ReactCrop.css';

import { Trans } from '@lingui/react/macro';
import { RotateCwIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { type PercentCrop, ReactCrop } from 'react-image-crop';

import { Button } from '../button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../dialog';
import { rotateStampPhoto, type StampCrop, type StampRotation } from './signature-image-processing';

const WHOLE_PHOTO: PercentCrop = { unit: '%', x: 0, y: 0, width: 100, height: 100 };

export type StampCropResult = {
  /** The photo, turned as the signer chose. */
  photo: HTMLCanvasElement;
  /** The part the signer marked, in the photo's pixels, or null for all of it. */
  crop: StampCrop | null;
};

export type SignaturePadCropDialogProps = {
  photo: HTMLCanvasElement | null;
  onDone: (result: StampCropResult) => void;
  /** Called when the signer closes the dialog (X, Escape or tapping outside). */
  onCancel: () => void;
};

/**
 * Lets the signer mark the stamp on their photo and turn it upright. The frame
 * starts around the whole photo, so continuing without touching it is safe.
 */
export const SignaturePadCropDialog = ({ photo, onDone, onCancel }: SignaturePadCropDialogProps) => {
  const [rotation, setRotation] = useState<StampRotation>(0);
  const [crop, setCrop] = useState<PercentCrop>(WHOLE_PHOTO);

  useEffect(() => {
    setRotation(0);
    setCrop(WHOLE_PHOTO);
  }, [photo]);

  const turned = useMemo(() => (photo ? rotateStampPhoto(photo, rotation) : null), [photo, rotation]);
  const preview = useMemo(() => turned?.toDataURL('image/jpeg', 0.9), [turned]);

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
        <DialogHeader>
          <DialogTitle>
            <Trans>Mark your stamp</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>Drag the frame around the stamp. If everything looks good, tap Continue.</Trans>
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 items-center justify-center overflow-hidden rounded-md bg-muted">
          {preview && (
            <ReactCrop
              crop={crop}
              onChange={(_, percentCrop) => setCrop(percentCrop)}
              keepSelection
              minWidth={24}
              minHeight={24}
            >
              <img src={preview} alt="" className="max-h-[55dvh] w-auto object-contain" />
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
      </DialogContent>
    </Dialog>
  );
};

export default SignaturePadCropDialog;
