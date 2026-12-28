import { mapDraft, withLanded, type Message } from "../state/message";
import type { Attachment, UploadChip } from "../state/protocol";
import type { State } from "../state/reducer";

type Host = {
  getState: () => Pick<State, "drafts">;
  saveDraft: (key: string, payload: unknown) => void;
  upload: (file: File) => Promise<Attachment>;
};
export type Upload = { file: File; error: string | null };

export class Uploads {
  readonly #host: Host;
  readonly #prepare: (file: File) => Promise<File>;
  readonly #pending = new Map<string, Upload>();
  readonly #landed = new Map<string, Attachment>();
  readonly #listeners = new Set<() => void>();

  constructor(host: Host, prepare: (file: File) => Promise<File>) {
    this.#host = host;
    this.#prepare = prepare;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  get(uploadId: string): Upload | undefined {
    return this.#pending.get(uploadId);
  }

  start(files: readonly File[]): UploadChip[] {
    return files.map((file) => {
      const uploadId = crypto.randomUUID();
      void this.#run(uploadId, file);
      return { id: uploadId, label: file.name || "image", uploadId };
    });
  }

  retry(uploadId: string): void {
    const upload = this.#pending.get(uploadId);
    if (upload && upload.error !== null) {
      void this.#run(uploadId, upload.file);
    }
  }

  settled(message: Message): Message {
    return withLanded(message, this.#landed);
  }

  async #run(uploadId: string, file: File): Promise<void> {
    this.#track(uploadId, { file, error: null });
    try {
      const attachment = await this.#host.upload(await this.#prepare(file));
      this.#pending.delete(uploadId);
      this.#landed.set(uploadId, attachment);
      this.#settleDrafts();
    } catch (error) {
      const text = error instanceof Error ? error.message : "The image could not be uploaded";
      this.#track(uploadId, { file, error: text });
    }
  }

  #settleDrafts(): void {
    for (const [key, draft] of Object.entries(this.#host.getState().drafts)) {
      const settled = mapDraft(draft, (message) => this.settled(message));
      if (settled !== draft) {
        this.#host.saveDraft(key, settled);
      }
    }
  }

  #track(uploadId: string, upload: Upload): void {
    this.#pending.set(uploadId, upload);
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
