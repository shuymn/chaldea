import { Info } from "lucide-react";

import type { NoticeSegment } from "../state/transcript";

export function TurnNotice({ notice }: { notice: NoticeSegment }) {
  return (
    <div className="turn-notice" role="note" data-severity={notice.severity}>
      <Info size={12} aria-hidden />
      <p className="turn-notice-text">
        <span>{notice.title}</span>
        {notice.description && (
          <span className="turn-notice-description"> — {notice.description}</span>
        )}
      </p>
    </div>
  );
}
