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
  #guarding = false;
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

  get guarding(): boolean {
    return this.#guarding;
  }

  get moved(): boolean {
    return this.#top() !== this.#position;
  }

  sync(): void {
    this.#position = this.#top();
  }

  begin(): void {
    this.#gesturing = true;
    this.#guarding = true;
  }

  wheel(delta: number): void {
    this.begin();
    if (delta < 0 && this.#top() > 0) {
      this.#pinned = false;
    } else if (delta > 0 && this.#remaining() <= atEnd) {
      this.#pinned = true;
    }
  }

  scrolled(): boolean {
    const previous = this.#position;
    if (this.#losesCorrection(previous)) {
      this.#scroller.scrollTop += this.#correction;
    } else {
      this.#correction = 0;
    }
    const top = this.#top();
    this.#position = top;
    if (top < previous) {
      this.#pinned &&= !this.#gesturing && this.#remaining() <= atEnd;
    } else if (top > previous && this.#remaining() <= atEnd) {
      this.#pinned = true;
    }
    return top !== previous;
  }

  rest(): void {
    this.#gesturing = false;
    this.#correction = 0;
    this.stick();
  }

  unguard(): void {
    this.#guarding = false;
    this.#correction = 0;
  }

  pin(): void {
    this.#pinned = true;
    this.unguard();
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
    this.#correction = this.#guarding ? distance : 0;
  }

  // The scrolling thread of WebKit can answer a write with the place it had before.
  #losesCorrection(previous: number): boolean {
    return this.#correction > 0 && previous - this.#top() >= this.#correction / 2;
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
