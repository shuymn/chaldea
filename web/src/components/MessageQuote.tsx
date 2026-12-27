import { useCitations } from "../cite/context";
import type { Quote } from "../state/protocol";
import { QuoteSummary } from "./QuoteSummary";

export function MessageQuote({ sessionId, quote }: { sessionId: string; quote: Quote }) {
  const citations = useCitations();
  return (
    <button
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
  );
}
