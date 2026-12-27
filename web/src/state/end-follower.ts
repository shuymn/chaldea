export const atEnd = 4;

export type Scroller = {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
};

export class EndFollower {
  readonly #scroller: Scroller;
  #position: number;
  #pinned = true;
  #gesturing = false;
  #correction = 0;

  constructor(scroller: Scroller) {
    this.#scroller = scroller;
    this.#position = this.#top();
  }

  get pinned(): boolean {
    return this.#pinned;
  }

  get gesturing(): boolean {
    return this.#gesturing;
  }

  get moved(): boolean {
    return this.#top() !== this.#position;
  }

  sync(): void {
    this.#position = this.#top();
  }

  begin(): void {
    this.#gesturing = true;
  }

  wheel(delta: number): void {
    this.begin();
    if (delta < 0 && this.#top() > 0) {
      this.#pinned = false;
    } else if (delta > 0 && this.#remaining() <= atEnd) {
      this.#pinned = true;
    }
  }

  scrolled(): void {
    const previous = this.#position;
    if (this.#losesCorrection(previous)) {
      this.#scroller.scrollTop += this.#correction;
    }
    const top = this.#top();
    this.#position = top;
    if (top < previous) {
      this.#pinned &&= !this.#gesturing && this.#remaining() <= atEnd;
    } else if (top > previous && this.#remaining() <= atEnd) {
      this.#pinned = true;
    }
  }

  rest(): void {
    this.#gesturing = false;
    this.#correction = 0;
    this.stick();
  }

  pin(): void {
    this.#pinned = true;
    this.rest();
  }

  release(): void {
    this.#pinned = false;
  }

  stick(): void {
    if (this.#pinned && !this.#gesturing) {
      this.#scroller.scrollTop = this.#scroller.scrollHeight;
      this.#position = this.#top();
    }
  }

  moveBy(distance: number): void {
    this.#scroller.scrollTop += distance;
    this.#position = this.#top();
    this.#correction = distance;
  }

  // The scrolling thread of WebKit can answer a write with the place it had before.
  #losesCorrection(previous: number): boolean {
    return (
      this.#gesturing && this.#correction > 0 && previous - this.#top() >= this.#correction / 2
    );
  }

  #end(): number {
    return Math.max(0, this.#scroller.scrollHeight - this.#scroller.clientHeight);
  }

  // WebKit reports positions past either end while it bounces.
  #top(): number {
    return Math.min(Math.max(0, this.#scroller.scrollTop), this.#end());
  }

  #remaining(): number {
    return this.#end() - this.#top();
  }
}
