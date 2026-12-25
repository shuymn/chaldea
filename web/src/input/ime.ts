const latchMilliseconds = 30;

type KeyEvent = Pick<KeyboardEvent, "key" | "keyCode" | "isComposing" | "timeStamp"> & {
  preventDefault(): void;
};

export class ImeGuard {
  #lastCompositionEnd = Number.NEGATIVE_INFINITY;

  compositionEnded({ timeStamp }: Pick<Event, "timeStamp">): void {
    this.#lastCompositionEnd = timeStamp;
  }

  // WebKit can deliver compositionend before the keydown that confirmed or cancelled it.
  owns(event: KeyEvent): boolean {
    if (event.isComposing || event.keyCode === 229) {
      return true;
    }
    if (
      (event.key === "Enter" || event.key === "Escape") &&
      Math.abs(event.timeStamp - this.#lastCompositionEnd) < latchMilliseconds
    ) {
      event.preventDefault();
      return true;
    }
    return false;
  }
}
