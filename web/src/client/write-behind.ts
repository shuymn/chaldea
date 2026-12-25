type Entry = {
  value: unknown;
  revision: number;
  sending: boolean;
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
    const entry = this.#entries.get(key) ?? { value, revision: 0, sending: false };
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

  async #flush(key: string): Promise<void> {
    const entry = this.#entries.get(key);
    if (!entry || entry.sending) {
      return;
    }
    clearTimeout(entry.timer);
    const { value, revision } = entry;
    entry.sending = true;
    try {
      await this.#send(key, value);
    } catch {
      entry.sending = false;
      return;
    }
    entry.sending = false;
    if (entry.revision === revision) {
      this.#entries.delete(key);
    } else {
      await this.#flush(key);
    }
  }
}
