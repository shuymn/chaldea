import { IconButton, ImageViewer } from "@earendil-works/elanor-react";
import { Download } from "lucide-react";
import { useState } from "react";

import { useAttachmentViewer } from "../attach/context";
import type { AttachmentPicture } from "../attach/picture";
import { useBackLayer } from "../host/mobile";
import { attachmentUrl } from "../state/files";

function DownloadLink() {
  const { picture } = ImageViewer.usePicture<AttachmentPicture>();
  const label = `Download ${picture.alt}`;
  return (
    <IconButton
      nativeButton={false}
      render={<a href={attachmentUrl(picture.id, true)} download={picture.alt} />}
      aria-label={label}
      title={label}
    >
      <Download size={16} aria-hidden />
    </IconButton>
  );
}

export function AttachmentViewer() {
  const viewer = useAttachmentViewer();
  const [open, setOpen] = useState(false);
  useBackLayer(open, viewer.close);
  return (
    <ImageViewer.Root handle={viewer} onOpenChange={setOpen}>
      <ImageViewer.Popup className="attachment-viewer" zoom={{}}>
        <ImageViewer.Picture />
        <ImageViewer.Previous />
        <ImageViewer.Next />
        <ImageViewer.Count className="attachment-count" />
        <ImageViewer.Actions>
          <DownloadLink />
        </ImageViewer.Actions>
        <ImageViewer.Close />
        <ImageViewer.Zoom>
          <ImageViewer.ZoomOut />
          <ImageViewer.ZoomLevel />
          <ImageViewer.ZoomIn />
          <ImageViewer.ZoomReset />
        </ImageViewer.Zoom>
      </ImageViewer.Popup>
    </ImageViewer.Root>
  );
}
