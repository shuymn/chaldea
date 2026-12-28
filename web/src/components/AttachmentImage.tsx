import { ImageViewer } from "@earendil-works/elanor-react";
import { Image } from "lucide-react";

import { useAttachmentViewer } from "../attach/context";
import type { AttachmentPicture } from "../attach/picture";
import { attachmentUrl } from "../state/files";
import type { Attachment } from "../state/protocol";

const maxThumbnail = { width: 320, height: 240 };

type MessageImageProps = {
  attachment: Attachment;
  pictures: readonly AttachmentPicture[];
  index: number;
};

export function MessageImage({ attachment, pictures, index }: MessageImageProps) {
  const { id, name, width, height } = attachment;
  const scale =
    width && height && Math.min(1, maxThumbnail.width / width, maxThumbnail.height / height);
  return (
    <ImageViewer.Trigger
      handle={useAttachmentViewer()}
      pictures={pictures}
      index={index}
      className="message-image"
      aria-label={`Preview ${name}`}
    >
      <img
        src={attachmentUrl(id)}
        alt={name}
        style={scale ? { inlineSize: width * scale, aspectRatio: width / height } : undefined}
      />
    </ImageViewer.Trigger>
  );
}

export function AttachmentSummary({ attachment }: { attachment: Attachment }) {
  return (
    <span className="attachment-summary">
      <Image size={12} aria-hidden />
      <span className="truncate">{attachment.name}</span>
    </span>
  );
}
