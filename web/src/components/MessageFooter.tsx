import { Copy, Quote } from "lucide-react";

import { useDaemon } from "../client/context";
import { hostBridge } from "../host/bridge";
import { formatClock } from "../state/format";

type MessageFooterProps = {
  text: string;
  html?: string | undefined;
  time: string;
  onQuote?: (() => void) | undefined;
};

export function MessageFooter({ text, html, time, onQuote }: MessageFooterProps) {
  const daemon = useDaemon();
  return (
    <div className="message-footer">
      {text !== "" && (
        <>
          <button
            type="button"
            className="message-action"
            aria-label="Copy message"
            onClick={() =>
              hostBridge()
                .copyText(text, html)
                .catch((error: unknown) => daemon.report(error))
            }
          >
            <Copy size={12} aria-hidden />
          </button>
          {onQuote !== undefined && (
            <button
              type="button"
              className="message-action"
              aria-label="Quote message"
              onClick={onQuote}
            >
              <Quote size={12} aria-hidden />
            </button>
          )}
        </>
      )}
      <time dateTime={time}>{formatClock(time)}</time>
    </div>
  );
}
