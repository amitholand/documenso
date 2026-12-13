import { DocumentDataType } from '@prisma/client';
import { match } from 'ts-pattern';

import { getStorageProvider } from './providers';

// Fork: upstream removed this helper as unused, but deleting orphaned document data still needs it.

export type DeleteFileOptions = {
  type: DocumentDataType;
  data: string;
};

export const deleteFile = async ({ type, data }: DeleteFileOptions) => {
  return await match(type)
    .with(DocumentDataType.S3_PATH, async () => getStorageProvider().deleteFile(data))
    .otherwise(() => {
      return;
    });
};
