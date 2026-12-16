export interface EnqueueOptions {
  retries?: number;
  signal?: AbortSignal;
}

export class AsyncQueue {
  private readonly maxConcurrency: number;

  constructor(opts: { maxConcurrency: number }) {
    if (!Number.isInteger(opts.maxConcurrency) || opts.maxConcurrency < 1) {
      throw new Error('maxConcurrency must be >= 1');
    }
    this.maxConcurrency = opts.maxConcurrency;
  }

  async add<T>(fn: () => Promise<T>, _opts?: EnqueueOptions): Promise<T> {
    // BUG: ignores maxConcurrency, retries, and AbortSignal
    void this.maxConcurrency;
    return fn();
  }
}
