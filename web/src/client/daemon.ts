import type { DaemonEvent, QueryResults, ServerFrame, Session } from "../state/protocol";
import {
  applyBootstrap,
  applyEvent,
  initialState,
  withTarget,
  withValue,
  type State,
  type Unsaved,
} from "../state/reducer";
import { WriteBehind } from "./write-behind";

const frameInterval = 16;
const shortestRetry = 250;
const longestRetry = 5000;
const keepaliveLimit = 60_000;

type Waiter<T> = { resolve: (value: T) => void; reject: (reason: Error) => void };

export function socketUrl(since: number, page: string): string {
  const url = new URL(`./ws?since=${since}`, page);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

async function post(type: string, payload: unknown, requestId: string): Promise<void> {
  const body = JSON.stringify({ requestId, type, payload });
  const response = await fetch("./api/commands", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive: body.length * 3 < keepaliveLimit,
  });
  if (!response.ok) {
    const failure: unknown = await response.json().catch(() => null);
    const detail =
      typeof failure === "object" && failure !== null && "error" in failure ? failure.error : null;
    throw new Error(typeof detail === "string" ? detail : `Request failed (${response.status})`);
  }
}

export class DaemonClient {
  #state = initialState;
  readonly #listeners = new Set<() => void>();
  #incoming: DaemonEvent[] = [];
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #retryDelay = shortestRetry;
  readonly #queries = new Map<string, Waiter<unknown>>();
  readonly #creations = new Map<string, Waiter<Session>>();
  readonly #drafts = new WriteBehind(
    (key, payload) => post("draft.save", { key, payload }, crypto.randomUUID()),
    300,
  );
  readonly #preferences = new WriteBehind(
    (key, value) => post("preferences.save", { key, value }, crypto.randomUUID()),
    0,
  );
  readonly #unsaved: Unsaved = { drafts: this.#drafts, preferences: this.#preferences };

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

  async command(type: string, payload: unknown): Promise<void> {
    await post(type, payload, crypto.randomUUID());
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
    this.#update({
      ...this.#state,
      notice: error instanceof Error ? error.message : "The request failed",
    });
  }

  dismissNotice(): void {
    this.#update({ ...this.#state, notice: null });
  }

  query<K extends keyof QueryResults>(type: K, payload: unknown): Promise<QueryResults[K]> {
    return this.#request(this.#queries as Map<string, Waiter<QueryResults[K]>>, type, payload);
  }

  createSession(payload: unknown): Promise<Session> {
    return this.#request(this.#creations, "session.create", payload);
  }

  async probe(target: string): Promise<void> {
    if (this.#state.probing.includes(target)) {
      return;
    }
    this.#update({ ...this.#state, probing: [...this.#state.probing, target] });
    try {
      const info = await this.query("target.probe", { host: "", target });
      this.#update({ ...this.#state, targets: withTarget(this.#state.targets, info) });
    } catch (error) {
      this.report(error);
    } finally {
      const probing = this.#state.probing.filter((id) => id !== target);
      this.#update({ ...this.#state, probing });
    }
  }

  saveDraft(key: string, payload: unknown): void {
    this.#drafts.set(key, payload);
    this.#update({ ...this.#state, drafts: withValue(this.#state.drafts, key, payload) });
  }

  savePreference(key: string, value: unknown): void {
    this.#preferences.set(key, value);
    this.#update({ ...this.#state, preferences: withValue(this.#state.preferences, key, value) });
  }

  #request<T>(waiters: Map<string, Waiter<T>>, type: string, payload: unknown): Promise<T> {
    const requestId = crypto.randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    waiters.set(requestId, { resolve, reject });
    post(type, payload, requestId).catch((error: unknown) => {
      waiters.delete(requestId);
      reject(error instanceof Error ? error : new Error("The request failed"));
    });
    return promise;
  }

  #update(state: State): void {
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
    socket.addEventListener("message", ({ data }: MessageEvent<string>) =>
      this.#receive(JSON.parse(data) as ServerFrame),
    );
    socket.addEventListener("close", () => {
      this.#flush();
      this.#update({ ...this.#state, connection: "lost" });
      for (const { reject } of this.#queries.values()) {
        reject(new Error("The connection was lost"));
      }
      this.#queries.clear();
      setTimeout(() => this.#connect(), this.#retryDelay);
      this.#retryDelay = Math.min(this.#retryDelay * 2, longestRetry);
    });
  }

  #receive(frame: ServerFrame): void {
    switch (frame.type) {
      case "bootstrap":
        this.#retryDelay = shortestRetry;
        this.#update(applyBootstrap(this.#state, frame, this.#unsaved));
        this.#drafts.retry();
        this.#preferences.retry();
        return;
      case "event":
        this.#incoming.push(frame.event);
        this.#flushTimer ??= setTimeout(() => this.#flush(), frameInterval);
        return;
      case "query.result": {
        const waiter = this.#queries.get(frame.requestId);
        this.#queries.delete(frame.requestId);
        if (frame.error) {
          waiter?.reject(new Error(frame.error));
        } else {
          waiter?.resolve(frame.data);
        }
      }
    }
  }

  #flush(): void {
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    const events = this.#incoming;
    this.#incoming = [];
    let state = this.#state;
    for (const event of events) {
      state = applyEvent(state, event, this.#unsaved);
    }
    this.#update(state);
    for (const event of events) {
      if (event.kind === "session/created") {
        const { requestId, session } = event.payload;
        this.#creations.get(requestId)?.resolve(session);
        this.#creations.delete(requestId);
      }
    }
  }
}
