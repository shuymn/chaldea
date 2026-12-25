type Entry = {
  value: unknown;
  revision: number;
  sending?: Promise<void> | undefined;
  timer?: ReturnType<typeof setTimeout>;
};

export class WriteBehind {
  readonly #entries = new Map<string, Entry>();
  readonly #send: (key: string, value: unknown) => Promise<void>;
  readonly #delay: number;

  constructor(send: (key: string, value: unknown) => Promise<void>, delay: number) {
    this.#send = send;
    this.#delay = delay;
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  set(key: string, value: unknown): void {
    const entry = this.#entries.get(key) ?? { value, revision: 0 };
    entry.value = value;
    entry.revision++;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => void this.#flush(key), this.#delay);
    this.#entries.set(key, entry);
  }

  retry(): void {
    for (const key of this.#entries.keys()) {
      void this.#flush(key);
    }
  }

  sendNow(): void {
    for (const [key, { value }] of this.#entries) {
      this.#send(key, value).catch(() => undefined);
    }
  }

  settle(key: string): Promise<void> {
    return this.#flush(key);
  }

  #flush(key: string): Promise<void> {
    const entry = this.#entries.get(key);
    if (!entry) {
      return Promise.resolve();
    }
    entry.sending ??= this.#drain(key, entry).finally(() => {
      entry.sending = undefined;
    });
    return entry.sending;
  }

  async #drain(key: string, entry: Entry): Promise<void> {
    for (;;) {
      clearTimeout(entry.timer);
      const { value, revision } = entry;
      try {
        await this.#send(key, value);
      } catch {
        return;
      }
      if (entry.revision === revision) {
        this.#entries.delete(key);
        return;
      }
    }
  }
}
