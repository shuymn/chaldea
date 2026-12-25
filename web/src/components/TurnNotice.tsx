import { TriangleAlert } from "lucide-react";

import type { NoticeSegment } from "../state/transcript";

export function TurnNotice({ notice }: { notice: NoticeSegment }) {
  return (
    <div className="turn-notice" role="note" data-severity={notice.severity}>
      <TriangleAlert size={14} aria-hidden />
      <div className="turn-notice-text">
        <p>{notice.title}</p>
        {notice.description && <p className="turn-notice-description">{notice.description}</p>}
      </div>
    </div>
  );
}
