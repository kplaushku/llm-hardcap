const FAILURES = 5;
const COOLDOWN_MS = 30_000;

/** Opens after five failures in a row, then lets one call through every 30 seconds. */
export class Breaker {
  #failures = 0;
  #retryAt = 0;

  /** Milliseconds to wait, 0 if a call can be made. */
  enter(): number {
    if (this.#failures < FAILURES) return 0;
    const wait = Math.max(0, this.#retryAt - Date.now());
    if (wait === 0) this.#retryAt = Date.now() + COOLDOWN_MS;
    return wait;
  }

  leave(): void {
    this.#retryAt = 0;
  }

  succeeded(): void {
    this.#failures = 0;
  }

  failed(): void {
    this.#failures += 1;
    this.#retryAt = Date.now() + COOLDOWN_MS;
  }
}
