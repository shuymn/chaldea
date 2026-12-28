import { hasUploads, sessionDraftKey, storedDraft } from "../state/message";
import type {
  Attachment,
  DaemonEvent,
  LiveFrame,
  QueryResults,
  ServerFrame,
  Session,
  Terminal,
} from "../state/protocol";
import {
  abandonTranscript,
  applyBootstrap,
  applyEarlier,
  applyEvent,
  applyLive,
  applyTranscript,
  awaitTranscript,
  initialState,
  applyTarget,
  targetKey,
  withProbeError,
  withValue,
  type State,
  type Unsaved,
} from "../state/reducer";
import { parseRoute } from "./route";
import { WriteBehind } from "./write-behind";

const frameInterval = 16;
const shortestRetry = 250;
const longestRetry = 5000;
const keepaliveLimit = 60_000;
const commandPath = "./api/commands";
const attachmentPath = "./api/attachments";
const queryPath = "./api/queries";
const hostQueries: ReadonlySet<keyof QueryResults> = new Set([
  "target.probe",
  "discovery.repos",
  "discovery.worktrees",
  "file.read",
] as const);
const hostQuerySlots = 3;
export const noticeDuration = 8000;

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : "The request failed";

type Waiter<T> = { resolve: (value: T) => void; reject: (reason: Error) => void };

export function socketUrl(since: number, page: string): string {
  const url = new URL(`./ws?since=${since}`, page);
  const sessionId = since === 0 ? parseRoute(new URL(page).hash) : null;
  if (sessionId !== null) {
    url.searchParams.set("session", sessionId);
  }
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

async function post(path: string, message: object): Promise<unknown> {
  const body = JSON.stringify(message);
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive: path === commandPath && body.length * 3 < keepaliveLimit,
  });
  return answerOf(response);
}

async function answerOf(response: Response): Promise<unknown> {
  const answer: unknown = await response.json().catch(() => null);
  if (response.ok) {
    return answer;
  }
  const detail =
    typeof answer === "object" && answer !== null && "error" in answer ? answer.error : null;
  throw new Error(typeof detail === "string" ? detail : `Request failed (${response.status})`);
}

const send = (type: string, payload: unknown, requestId: string): Promise<unknown> =>
  post(commandPath, { requestId, type, payload });

class Slots {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(size: number) {
    this.#free = size;
  }

  async use<T>(run: () => Promise<T>): Promise<T> {
    if (this.#free > 0) {
      this.#free--;
    } else {
      await new Promise<void>((resolve) => {
        this.#waiting.push(resolve);
      });
    }
    try {
      return await run();
    } finally {
      const next = this.#waiting.shift();
      if (next) {
        next();
      } else {
        this.#free++;
      }
    }
  }
}

export class DaemonClient {
  #state = initialState;
  readonly #listeners = new Set<() => void>();
  #incoming: (DaemonEvent | LiveFrame)[] = [];
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #noticeTimer: ReturnType<typeof setTimeout> | undefined;
  #socket: WebSocket | undefined;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #retryDelay = shortestRetry;
  readonly #hostQueries = new Slots(hostQuerySlots);
  readonly #inFlight = new Map<string, Promise<unknown>>();
  readonly #loading = new Map<string, Promise<void>>();
  readonly #creations = new Map<string, Waiter<Session>>();
  readonly #terminals = new Map<string, Waiter<Terminal>>();
  readonly #drafts = new WriteBehind(async (key, payload) => {
    await send("draft.save", { key, payload: storedDraft(payload) }, crypto.randomUUID());
    this.#flush();
  }, 300);
  readonly #preferences = new WriteBehind(async (key, value) => {
    await send("preferences.save", { key, value }, crypto.randomUUID());
  }, 0);
  readonly #unsaved: Unsaved = {
    drafts: {
      has: (key) => this.#drafts.has(key) || hasUploads(this.#state.drafts[key]),
    },
    preferences: this.#preferences,
  };

  readonly getState = (): State => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  start(): void {
    this.#connect();
    window.addEventListener("pagehide", () => {
      this.#drafts.sendNow();
      this.#preferences.sendNow();
    });
  }

  readonly resync = (): void => {
    clearTimeout(this.#retryTimer);
    this.#retryDelay = shortestRetry;
    this.#flush();
    const replaced = this.#socket;
    this.#connect();
    replaced?.close();
  };

  async command(type: string, payload: unknown): Promise<void> {
    await send(type, payload, crypto.randomUUID());
  }

  async attempt(type: string, payload: unknown): Promise<boolean> {
    try {
      await this.command(type, payload);
      return true;
    } catch (error) {
      this.report(error);
      return false;
    }
  }

  report(error: unknown): void {
    clearTimeout(this.#noticeTimer);
    this.#noticeTimer = undefined;
    this.#update({
      ...this.#state,
      notice: messageOf(error),
    });
  }

  dismissNotice(): void {
    this.#update({ ...this.#state, notice: null });
  }

  query<K extends keyof QueryResults>(type: K, payload: unknown): Promise<QueryResults[K]> {
    const key = JSON.stringify([type, payload]);
    const existing = this.#inFlight.get(key) as Promise<QueryResults[K]> | undefined;
    if (existing) {
      return existing;
    }
    const ask = async () => {
      const answer = (await post(queryPath, { type, payload })) as { data: QueryResults[K] };
      this.#flush();
      return answer.data;
    };
    const promise = (hostQueries.has(type) ? this.#hostQueries.use(ask) : ask()).finally(() =>
      this.#inFlight.delete(key),
    );
    this.#inFlight.set(key, promise);
    return promise;
  }

  createSession(payload: unknown): Promise<Session> {
    return this.#request(this.#creations, "session.create", payload);
  }

  createTerminal(sessionId: string): Promise<Terminal> {
    return this.#request(this.#terminals, "terminal.create", { sessionId });
  }

  ensureTranscript(sessionId: string): Promise<void> {
    if (this.#state.transcripts[sessionId]?.loaded) {
      return Promise.resolve();
    }
    return this.#loadOnce(sessionId, async () => {
      this.#flush();
      this.#update(awaitTranscript(this.#state, sessionId));
      try {
        const page = await this.query("session.transcript", { sessionId });
        this.#update(applyTranscript(this.#state, page));
      } catch (error) {
        this.#update(abandonTranscript(this.#state, sessionId));
        this.report(error);
      }
    });
  }

  loadEarlierTranscript(sessionId: string): Promise<void> {
    const transcript = this.#state.transcripts[sessionId];
    if (!transcript?.hasEarlier) {
      return Promise.resolve();
    }
    const { beforeSeq } = transcript;
    return this.#loadOnce(sessionId, async () => {
      try {
        const page = await this.query("session.transcript", { sessionId, beforeSeq });
        this.#update(applyEarlier(this.#state, beforeSeq, page));
      } catch (error) {
        this.report(error);
      }
    });
  }

  #loadOnce(sessionId: string, load: () => Promise<void>): Promise<void> {
    const pending = this.#loading.get(sessionId);
    if (pending) {
      return pending;
    }
    const loading = load().finally(() => this.#loading.delete(sessionId));
    this.#loading.set(sessionId, loading);
    return loading;
  }

  async probe(host: string, target: string): Promise<void> {
    const key = targetKey(host, target);
    if (this.#state.probing.includes(key)) {
      return;
    }
    const retried = withProbeError(this.#state, host, target, null);
    this.#update({ ...retried, probing: [...retried.probing, key] });
    try {
      const info = await this.query("target.probe", { host, target });
      this.#update(applyTarget(this.#state, info));
    } catch (error) {
      this.#update(withProbeError(this.#state, host, target, messageOf(error)));
      this.report(error);
    } finally {
      const probing = this.#state.probing.filter((probed) => probed !== key);
      this.#update({ ...this.#state, probing });
    }
  }

  recordTerminalActivity(terminalId: string): void {
    const { terminalActivity } = this.#state;
    const count = (terminalActivity[terminalId] ?? 0) + 1;
    this.#update({
      ...this.#state,
      terminalActivity: { ...terminalActivity, [terminalId]: count },
    });
  }

  async upload(file: File): Promise<Attachment> {
    const response = await fetch(`${attachmentPath}?name=${encodeURIComponent(file.name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    });
    const { attachment } = (await answerOf(response)) as { attachment: Attachment };
    return attachment;
  }

  saveDraft(key: string, payload: unknown): void {
    this.#drafts.set(key, payload);
    this.#update({ ...this.#state, drafts: withValue(this.#state.drafts, key, payload) });
  }

  settleDraft(key: string): Promise<void> {
    return this.#drafts.settle(key);
  }

  savePreference(key: string, value: unknown): void {
    this.#preferences.set(key, value);
    this.#update({ ...this.#state, preferences: withValue(this.#state.preferences, key, value) });
  }

  #request<T>(waiters: Map<string, Waiter<T>>, type: string, payload: unknown): Promise<T> {
    const requestId = crypto.randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    waiters.set(requestId, { resolve, reject });
    send(type, payload, requestId).catch((error: unknown) => {
      waiters.delete(requestId);
      reject(error instanceof Error ? error : new Error("The request failed"));
    });
    return promise;
  }

  #update(state: State): void {
    if (state.notice === null) {
      clearTimeout(this.#noticeTimer);
      this.#noticeTimer = undefined;
    } else if (state.notice !== this.#state.notice || this.#noticeTimer === undefined) {
      clearTimeout(this.#noticeTimer);
      this.#noticeTimer = setTimeout(() => this.dismissNotice(), noticeDuration);
    }
    if (state === this.#state) {
      return;
    }
    this.#state = state;
    for (const listener of this.#listeners) {
      listener();
    }
  }

  #connect(): void {
    const socket = new WebSocket(socketUrl(this.#state.lastSeq, window.location.href));
    this.#socket = socket;
    socket.addEventListener("message", ({ data }: MessageEvent<string>) => {
      if (this.#socket === socket) {
        this.#receive(JSON.parse(data) as ServerFrame);
      }
    });
    socket.addEventListener("close", () => {
      if (this.#socket !== socket) {
        return;
      }
      this.#flush();
      this.#update({ ...this.#state, connection: "lost" });
      this.#retryTimer = setTimeout(() => this.#connect(), this.#retryDelay);
      this.#retryDelay = Math.min(this.#retryDelay * 2, longestRetry);
      window.host?.daemonDisconnected?.();
    });
  }

  #receive(frame: ServerFrame): void {
    switch (frame.type) {
      case "bootstrap":
        this.#retryDelay = shortestRetry;
        this.#update(applyBootstrap(this.#state, frame, this.#unsaved));
        this.#drafts.retry();
        this.#preferences.retry();
        window.host?.daemonConnected?.();
        return;
      case "event":
        this.#enqueue([frame.event]);
        return;
      case "events":
        this.#enqueue(frame.events);
        return;
      case "live":
        this.#enqueue([frame]);
        return;
    }
  }

  #enqueue(updates: (DaemonEvent | LiveFrame)[]): void {
    this.#incoming.push(...updates);
    this.#flushTimer ??= setTimeout(() => this.#flush(), frameInterval);
  }

  #flush(): void {
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    const updates = this.#incoming;
    this.#incoming = [];
    let state = this.#state;
    for (const update of updates) {
      const { drafts } = state;
      state =
        "type" in update ? applyLive(state, update) : applyEvent(state, update, this.#unsaved);
      if (update.kind === "session/queue.updated" && state.drafts !== drafts) {
        const key = sessionDraftKey(update.sessionId);
        if (this.#unsaved.drafts.has(key)) {
          this.#drafts.set(key, state.drafts[key]);
        }
      }
    }
    this.#update(state);
    for (const update of updates) {
      if (update.kind === "session/created") {
        const { requestId, session } = update.payload;
        this.#creations.get(requestId)?.resolve(session);
        this.#creations.delete(requestId);
      } else if (update.kind === "terminal/created") {
        const { requestId, terminal } = update.payload;
        this.#terminals.get(requestId)?.resolve(terminal);
        this.#terminals.delete(requestId);
      }
    }
  }
}
