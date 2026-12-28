import type { RefObject } from "react";

import { isMobile } from "../host/posture";
import { showBeside } from "../host/workbench";
import type { WorkspaceController } from "../host/workspace";
import {
  quoteChipsOf,
  quoteChip,
  readMessage,
  sessionDraftKey,
  withChip,
  withComment,
  withoutChip,
  type Message,
} from "../state/message";
import type { Quote, QuoteChip } from "../state/protocol";
import {
  artifactTab,
  focusPane,
  openTabs,
  tabId,
  type Tab,
  type Workbench,
} from "../state/workbench";
import { painterOf, rangeOf, repaint } from "./highlight";
import { excerptOf, pieceOf, spanOf, textNodes, type Span } from "./text";

export type CiteKind = "message" | "subagent" | "markdown" | "widget" | "file";
export type CiteOrigin = { sourceId: string; kind: CiteKind; title: string; sessionId: string };
export type CiteSource = CiteOrigin & { root: HTMLElement };

export type Picked = { source: CiteSource; quote: Quote };
export type Editing = { sessionId: string; chipId: string; source: CiteSource | null };
export type CitationState = { picked: Picked | null; editing: Editing | null };

export type ComposerHandle = { focus: () => void; insertChip: (chip: QuoteChip) => boolean };
type Composer = RefObject<ComposerHandle | null>;

type ShowSource = (sourceId: string) => boolean;

const pulseDuration = 2000;
const settleDelay = 300;

function quoteOf(source: CiteSource, span: Span, nodes: readonly Text[]): Quote {
  const { sourceId, kind, title } = source;
  return {
    sourceId,
    kind,
    title,
    startOffset: span.start,
    endOffset: span.end,
    excerpt: excerptOf(nodes.map(pieceOf), span),
    comment: "",
  };
}

function tabShowing(
  workbench: Workbench,
  { sessionId, ownerId }: { sessionId: string; ownerId: string },
  { kind, title, sourceId }: Quote,
): Tab | null {
  switch (kind) {
    case "markdown":
    case "widget":
      return artifactTab(ownerId, { artifactId: sourceId, kind, title });
    case "subagent": {
      const [subagentId = ""] = sourceId.split(":", 1);
      const chat: Tab = { kind: "chat", sessionId: subagentId };
      return openTabs(workbench).some((tab) => tabId(tab) === tabId(chat))
        ? chat
        : { kind: "subagents", openSessionId: subagentId };
    }
    case "file": {
      const open = openTabs(workbench).find((tab) => tab.kind === "file" && tab.path === sourceId);
      return open ?? { kind: "file", sessionId, path: sourceId };
    }
    default:
      return null;
  }
}

export function quoteAnchor({ root }: CiteSource, quote: Quote) {
  const frame = root.ownerDocument.defaultView?.frameElement;
  return {
    contextElement: frame ?? root,
    getBoundingClientRect: () => {
      const { x, y, width, height } = (rangeOf(root, quote) ?? root).getBoundingClientRect();
      const origin = frame?.getBoundingClientRect();
      return new DOMRect(x + (origin?.x ?? 0), y + (origin?.y ?? 0), width, height);
    },
  };
}

function citedQuotes(drafts: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(
    Object.entries(drafts).flatMap(([key, draft]) =>
      quoteChipsOf(readMessage(draft)).map(({ id, quote }) => [
        key,
        id,
        quote.sourceId,
        quote.startOffset,
        quote.endOffset,
      ]),
    ),
  );
}

export class Citations {
  #state: CitationState = { picked: null, editing: null };
  readonly #workspace: WorkspaceController;
  readonly #listeners = new Set<() => void>();
  readonly #sources = new Set<CiteSource>();
  readonly #composers = new Map<string, Composer>();
  readonly #transcripts = new Set<ShowSource>();
  readonly #painted = new Set<Document>();
  #observer: MutationObserver | undefined;
  #awaited: Quote | null = null;
  #written: string | null = null;
  #following = false;
  #scheduled = false;
  #pulse: Quote | null = null;
  #pulseTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(workspace: WorkspaceController) {
    this.#workspace = workspace;
  }

  readonly getState = (): CitationState => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  register(source: CiteSource): () => void {
    this.#sources.add(source);
    this.#touch();
    if (this.#awaited?.sourceId === source.sourceId) {
      requestAnimationFrame(this.#scroll);
    }
    return () => {
      this.#sources.delete(source);
      this.#touch();
    };
  }

  registerComposer(sessionId: string, composer: Composer): () => void {
    this.#composers.set(sessionId, composer);
    return () => {
      if (this.#composers.get(sessionId) === composer) {
        this.#composers.delete(sessionId);
      }
    };
  }

  registerTranscript(show: ShowSource): () => void {
    this.#transcripts.add(show);
    if (this.#awaited) {
      requestAnimationFrame(this.#scroll);
    }
    return () => this.#transcripts.delete(show);
  }

  holds(sourceId: string): boolean {
    const { picked, editing } = this.#state;
    const kept = [picked?.source.sourceId, editing?.source?.sourceId, this.#awaited?.sourceId];
    const source = this.#sourceOf(sourceId);
    return (
      kept.includes(sourceId) || (source !== undefined && this.#activeQuotes(source).length > 0)
    );
  }

  watch(document: Document): () => void {
    const attachment = new AbortController();
    let pressed = false;
    let settling: ReturnType<typeof setTimeout> | undefined;
    const settle = (delay: number) => {
      clearTimeout(settling);
      settling = setTimeout(() => this.#pick(document), delay);
    };
    const listen = <K extends keyof DocumentEventMap>(
      type: K,
      listener: (event: DocumentEventMap[K]) => void,
    ) => document.addEventListener(type, listener, { signal: attachment.signal, capture: true });
    listen("pointerdown", () => {
      pressed = true;
      if (document !== window.document) {
        this.close(false);
      }
    });
    listen("pointerup", () => {
      pressed = false;
    });
    listen("pointercancel", () => {
      pressed = false;
    });
    listen("mouseup", () => settle(0));
    listen("keyup", ({ key }) => key !== "Escape" && settle(0));
    listen("selectionchange", () => {
      if (document.getSelection()?.isCollapsed !== false) {
        clearTimeout(settling);
        this.#unpick(document);
      } else if (!pressed) {
        settle(settleDelay);
      }
    });
    return () => {
      clearTimeout(settling);
      attachment.abort();
      this.#unpick(document);
    };
  }

  dismiss(): void {
    this.#change({ picked: null });
  }

  cite(): void {
    const { picked } = this.#state;
    if (picked) {
      this.#commit();
      const { source, quote } = picked;
      source.root.ownerDocument.getSelection()?.removeAllRanges();
      const chipId = this.#insert(source.sessionId, quote);
      this.#change({ picked: null, editing: { sessionId: source.sessionId, chipId, source } });
    }
  }

  citeWhole(sourceId: string): void {
    const source = this.#sourceOf(sourceId);
    if (!source) {
      return;
    }
    const nodes = textNodes(source.root);
    const range = source.root.ownerDocument.createRange();
    range.selectNodeContents(source.root);
    const span = spanOf(nodes, range);
    if (span) {
      this.#insert(source.sessionId, quoteOf(source, span, nodes));
      this.#focusComposer(source.sessionId);
    }
  }

  edit(sessionId: string, chip: QuoteChip): void {
    this.#commit();
    this.#change({ picked: null, editing: { sessionId, chipId: chip.id, source: null } });
    this.reveal(sessionId, chip.quote);
  }

  comment(text: string): void {
    this.#written = text;
  }

  #commit(): void {
    const { editing } = this.#state;
    const comment = this.#written;
    this.#written = null;
    if (editing && comment !== null) {
      this.#revise(editing.sessionId, (message) => withComment(message, editing.chipId, comment));
    }
  }

  remove(refocus = true): void {
    const { editing } = this.#state;
    if (editing) {
      this.#written = null;
      this.#revise(editing.sessionId, (message) => withoutChip(message, editing.chipId));
      this.close(refocus);
    }
  }

  close(refocus: boolean): void {
    this.#commit();
    const { editing } = this.#state;
    if (editing) {
      this.#change({ editing: null });
      if (refocus) {
        this.#focusComposer(editing.sessionId);
      }
    }
  }

  resume(sessionId: string): void {
    if (this.#composers.has(sessionId)) {
      this.#focusComposer(sessionId);
    } else {
      this.#workspace.showing(sessionId).openChat(sessionId);
    }
  }

  jump(sessionId: string, quote: Quote): void {
    this.#pulse = quote;
    this.#touch();
    this.reveal(sessionId, quote);
  }

  reveal(sessionId: string, quote: Quote): void {
    const { artifacts } = this.#workspace.daemon.getState();
    const ownerId = artifacts[quote.sourceId]?.sessionId ?? sessionId;
    this.#workspace.showing(sessionId).edit((workbench) => {
      const tab = tabShowing(workbench, { sessionId, ownerId }, quote);
      if (tab === null) {
        return workbench;
      }
      const opened = showBeside(workbench, sessionId, tab);
      return isMobile() ? opened : focusPane(opened, workbench.focusedPaneId);
    });
    this.#awaited = quote;
    requestAnimationFrame(this.#scroll);
  }

  follow(): () => void {
    const { daemon } = this.#workspace;
    let { drafts } = daemon.getState();
    let cited = citedQuotes(drafts);
    const followDrafts = () => {
      const { drafts: current } = daemon.getState();
      if (current !== drafts) {
        drafts = current;
        const previous = cited;
        cited = citedQuotes(drafts);
        if (cited !== previous) {
          this.#schedulePaint();
        }
      }
    };
    const leave = [this.subscribe(() => this.#schedulePaint()), daemon.subscribe(followDrafts)];
    this.#following = true;
    this.#schedulePaint();
    return () => {
      for (const unsubscribe of leave) {
        unsubscribe();
      }
      this.#following = false;
      this.#clear();
    };
  }

  #schedulePaint(): void {
    if (!this.#scheduled) {
      this.#scheduled = true;
      queueMicrotask(() => {
        this.#scheduled = false;
        if (this.#following) {
          this.#paint();
        }
      });
    }
  }

  #paint(): void {
    this.#clear();
    const ranges = new Map<Document, Range[]>();
    this.#observer ??= new MutationObserver(() => this.#paint());
    for (const source of this.#sources) {
      const quotes = this.#activeQuotes(source);
      if (quotes.length === 0) {
        continue;
      }
      const { root } = source;
      this.#observer.observe(root, { childList: true, characterData: true, subtree: true });
      const document = root.ownerDocument;
      const found = quotes.flatMap((quote) => rangeOf(root, quote) ?? []);
      ranges.set(document, [...(ranges.get(document) ?? []), ...found]);
    }
    for (const [document, found] of ranges) {
      repaint(painterOf(document), found);
      this.#painted.add(document);
    }
  }

  #clear(): void {
    this.#observer?.disconnect();
    for (const document of this.#painted) {
      painterOf(document).delete();
    }
    this.#painted.clear();
  }

  #activeQuotes({ sessionId, sourceId }: CiteSource): Quote[] {
    const cited = quoteChipsOf(this.#read(sessionId)).map(({ quote }) => quote);
    return [...cited, ...(this.#pulse ? [this.#pulse] : [])].filter(
      (quote) => quote.sourceId === sourceId,
    );
  }

  #sourceOf(sourceId: string): CiteSource | undefined {
    return [...this.#sources].findLast((source) => source.sourceId === sourceId);
  }

  readonly #scroll = (): void => {
    const quote = this.#awaited;
    const source = quote && this.#sourceOf(quote.sourceId);
    if (!source) {
      if (quote && [...this.#transcripts].some((show) => show(quote.sourceId))) {
        return;
      }
      if (quote?.kind === "message") {
        this.#awaited = null;
        this.#endPulse(0);
      }
      return;
    }
    this.#awaited = null;
    const target = rangeOf(source.root, quote)?.startContainer.parentElement ?? source.root;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ block: "center", behavior: reduced ? "instant" : "smooth" });
    this.#endPulse(pulseDuration);
  };

  #endPulse(delay: number): void {
    clearTimeout(this.#pulseTimer);
    if (this.#pulse) {
      this.#pulseTimer = setTimeout(() => {
        this.#pulse = null;
        this.#touch();
      }, delay);
    }
  }

  #pick(document: Document): void {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      this.#unpick(document);
      return;
    }
    const range = selection.getRangeAt(0);
    const { startContainer, endContainer } = range;
    const source = [startContainer, endContainer]
      .map((node) => [...this.#sources].find(({ root }) => root.contains(node)))
      .find((found) => found !== undefined);
    const nodes = source ? textNodes(source.root) : [];
    const span = spanOf(nodes, range);
    if (source && span) {
      this.#change({ picked: { source, quote: quoteOf(source, span, nodes) } });
    } else {
      this.#unpick(document);
    }
  }

  #unpick(document: Document): void {
    if (this.#state.picked?.source.root.ownerDocument === document) {
      this.#change({ picked: null });
    }
  }

  #insert(sessionId: string, quote: Quote): string {
    const chip = quoteChip(quote);
    if (!this.#composers.get(sessionId)?.current?.insertChip(chip)) {
      this.#revise(sessionId, (message) => withChip(message, chip));
    }
    return chip.id;
  }

  #read(sessionId: string): Message {
    return readMessage(this.#workspace.daemon.getState().drafts[sessionDraftKey(sessionId)]);
  }

  #revise(sessionId: string, change: (message: Message) => Message): void {
    const message = change(this.#read(sessionId));
    this.#workspace.daemon.saveDraft(
      sessionDraftKey(sessionId),
      message.length === 0 ? null : message,
    );
  }

  #focusComposer(sessionId: string): void {
    this.#composers.get(sessionId)?.current?.focus();
  }

  #touch(): void {
    this.#change({});
  }

  #change(changes: Partial<CitationState>): void {
    this.#state = { ...this.#state, ...changes };
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
