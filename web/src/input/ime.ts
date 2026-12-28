const pastCompositionLatchMs = 500;
const futureCompositionLatchMs = 80;

type KeyEvent = Pick<KeyboardEvent, "key" | "keyCode" | "isComposing" | "timeStamp"> & {
  preventDefault(): void;
};

export class ImeGuard {
  #composing = false;
  #latchedEnd: number | null = null;

  get composing(): boolean {
    return this.#composing;
  }

  compositionStarted(): void {
    this.#composing = true;
    this.#latchedEnd = null;
  }

  compositionEnded({ timeStamp }: Pick<Event, "timeStamp">): void {
    this.#composing = false;
    this.#latchedEnd = timeStamp;
  }

  blurred(): void {
    this.#composing = false;
    this.#latchedEnd = null;
  }

  // WebKit fires compositionend before the confirming/cancelling keydown, stamping compositionend after IMK XPC while keydown carries the earlier NSEvent time.
  owns(event: KeyEvent): boolean {
    if (this.#composing || event.isComposing) {
      this.#latchedEnd = null;
      return true;
    }
    const endedAt = this.#latchedEnd;
    this.#latchedEnd = null;
    if (endedAt !== null) {
      const delta = event.timeStamp - endedAt;
      if (
        (event.key === "Enter" || event.key === "Escape") &&
        delta >= -pastCompositionLatchMs &&
        delta <= futureCompositionLatchMs
      ) {
        event.preventDefault();
        return true;
      }
    }
    return event.keyCode === 229;
  }
}
