import { useCitations } from "../cite/context";
import type { Quote } from "../state/protocol";
import { QuoteSummary } from "./QuoteSummary";

type MessageQuotesProps = { sessionId: string; quotes: readonly Quote[] };

export function MessageQuotes({ sessionId, quotes }: MessageQuotesProps) {
  const citations = useCitations();
  return quotes.map((quote, index) => (
    <button
      // oxlint-disable-next-line react/no-array-index-key -- Sent quotes never reorder and may repeat.
      key={index}
      type="button"
      className="message-quote"
      aria-label={`Show quote from ${quote.title}`}
      onClick={() => citations.jump(sessionId, quote)}
    >
      <QuoteSummary quote={quote} />
      {quote.comment.trim() !== "" && (
        <span className="message-quote-comment">{quote.comment}</span>
      )}
    </button>
  ));
}
