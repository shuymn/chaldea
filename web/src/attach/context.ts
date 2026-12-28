import type { ImageViewerHandle } from "@earendil-works/elanor-react";
import { createContext, use } from "react";

import type { AttachmentPicture } from "./picture";
import type { Uploads } from "./uploads";

type AttachmentViewerHandle = ImageViewerHandle<AttachmentPicture>;

export const UploadsContext = createContext<Uploads | null>(null);
export const AttachmentViewerContext = createContext<AttachmentViewerHandle | null>(null);

export function useUploads(): Uploads {
  const uploads = use(UploadsContext);
  if (!uploads) {
    throw new Error("missing UploadsContext");
  }
  return uploads;
}

export function useAttachmentViewer(): AttachmentViewerHandle {
  const viewer = use(AttachmentViewerContext);
  if (!viewer) {
    throw new Error("missing AttachmentViewerContext");
  }
  return viewer;
}
