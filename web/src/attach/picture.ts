import { attachmentUrl } from "../state/files";
import type { Attachment } from "../state/protocol";

const unknownSize = { width: 1024, height: 768 };

export type AttachmentPicture = {
  id: string;
  src: string;
  alt: string;
  width: number;
  height: number;
};

export function pictureOf({ id, name, width, height }: Attachment): AttachmentPicture {
  const size = width && height ? { width, height } : unknownSize;
  return { id, src: attachmentUrl(id), alt: name, ...size };
}
