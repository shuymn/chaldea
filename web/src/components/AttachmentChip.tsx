import { ImageViewer } from "@earendil-works/elanor-react";
import { ImageOff, LoaderCircle, X } from "lucide-react";
import {
  useMemo,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";

import { useAttachmentViewer, useUploads } from "../attach/context";
import { pictureOf } from "../attach/picture";
import { attachmentUrl } from "../state/files";
import type { AttachmentChip, UploadChip } from "../state/protocol";

const keepSelection = (event: SyntheticEvent) => event.preventDefault();
const keepFromPrompt = (event: KeyboardEvent) => event.stopPropagation();

type RemoveButtonProps = { name: string; onRemove: (() => void) | undefined; children: ReactNode };

function RemoveButton({ name, onRemove, children }: RemoveButtonProps) {
  return (
    <button
      type="button"
      className="chip-clear"
      aria-label={`Remove ${name}`}
      title={`Remove ${name}`}
      disabled={!onRemove}
      onPointerDown={keepSelection}
      onMouseDown={keepSelection}
      onKeyDown={keepFromPrompt}
      onClick={() => onRemove?.()}
    >
      {children}
      <X size={12} className="chip-clear-icon" aria-hidden />
    </button>
  );
}

type ChipViewProps<Chip> = { chip: Chip; onRemove: (() => void) | undefined };

export function AttachmentChipView({
  chip: { id, attachment },
  onRemove,
}: ChipViewProps<AttachmentChip>) {
  const viewer = useAttachmentViewer();
  const pictures = useMemo(() => [pictureOf(attachment)], [attachment]);
  return (
    <span className="attachment-chip" data-attachment-chip={id}>
      <RemoveButton name={attachment.name} onRemove={onRemove}>
        <img
          className="attachment-thumbnail chip-icon"
          src={attachmentUrl(attachment.id)}
          alt=""
          draggable={false}
        />
      </RemoveButton>
      <ImageViewer.Trigger
        handle={viewer}
        pictures={pictures}
        index={0}
        className="attachment-open"
        title={`Preview ${attachment.name}`}
        onPointerDown={keepSelection}
        onMouseDown={keepSelection}
        onKeyDown={keepFromPrompt}
      >
        <span className="truncate">{attachment.name}</span>
      </ImageViewer.Trigger>
    </span>
  );
}

export function UploadChipView({
  chip: { id, label, uploadId },
  onRemove,
}: ChipViewProps<UploadChip>) {
  const uploads = useUploads();
  const upload = useSyncExternalStore(uploads.subscribe, () => uploads.get(uploadId));
  const error = upload === undefined ? "Upload was interrupted" : upload.error;
  const failed = error !== null;
  const retryable = upload !== undefined && failed;
  const title = retryable ? `${error}. Click to try again.` : failed ? error : `Uploading ${label}`;
  const name = <span className="truncate">{label}</span>;
  return (
    <span
      className="attachment-chip"
      title={title}
      aria-busy={!failed}
      data-upload-chip={id}
      data-failed={failed || undefined}
    >
      <RemoveButton name={label} onRemove={onRemove}>
        {failed ? (
          <ImageOff size={12} className="chip-icon" aria-hidden />
        ) : (
          <LoaderCircle size={12} className="upload-spinner chip-icon" aria-hidden />
        )}
      </RemoveButton>
      {retryable ? (
        <button
          type="button"
          className="attachment-open"
          title={title}
          onPointerDown={keepSelection}
          onMouseDown={keepSelection}
          onKeyDown={keepFromPrompt}
          onClick={() => uploads.retry(uploadId)}
        >
          {name}
        </button>
      ) : (
        <span className="attachment-open" title={title}>
          {name}
        </span>
      )}
    </span>
  );
}
