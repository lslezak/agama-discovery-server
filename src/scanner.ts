import { EventEmitter } from "node:events";
import type { DiscoverySource } from "./discovery/source.js";
import type { Instance } from "./model.js";
import type { Registry } from "./registry.js";

export const DEFAULT_SCAN_MS = 3000;
export const MIN_SCAN_MS = 1000;
export const MAX_SCAN_MS = 30_000;
export const SCAN_RATE_LIMIT_MS = 5000;

export interface ScanResult {
  startedAt: string;
  finishedAt: string;
  cached: boolean;
  instances: Instance[];
}

export interface ScanStarted {
  durationMs: number;
  /** Whoever started the scan (opaque, compared by identity). */
  requester: unknown;
}

export interface ScannerEvents {
  started: [event: ScanStarted];
  finished: [result: ScanResult];
}

export interface ScannerOptions {
  rateLimitMs?: number;
  now?: () => number;
}

/** Validates a requested scan duration (§5.5). Returns an error text or undefined. */
export function checkDuration(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) return "durationMs must be an integer";
  if (value < MIN_SCAN_MS || value > MAX_SCAN_MS) {
    return `durationMs must be between ${MIN_SCAN_MS} and ${MAX_SCAN_MS}`;
  }
  return undefined;
}

interface Running {
  startedMs: number;
  promise: Promise<ScanResult>;
  finish: () => void;
  timers: NodeJS.Timeout[];
}

/** Runs scans (§4.3): one at a time, joined by concurrent requests, rate limited. */
export class Scanner extends EventEmitter<ScannerEvents> {
  private readonly rateLimitMs: number;
  private readonly now: () => number;
  private running: Running | undefined;
  private last: { result: ScanResult; finishedMs: number } | undefined;

  constructor(
    private readonly source: DiscoverySource,
    private readonly registry: Registry,
    options: ScannerOptions = {},
  ) {
    super();
    this.rateLimitMs = options.rateLimitMs ?? SCAN_RATE_LIMIT_MS;
    this.now = options.now ?? Date.now;
  }

  get scanning(): boolean {
    return this.running !== undefined;
  }

  /** End of the last scan, or null before the first one. */
  get lastScan(): string | null {
    return this.last?.result.finishedAt ?? null;
  }

  scan(durationMs: number = DEFAULT_SCAN_MS, requester?: unknown): Promise<ScanResult> {
    if (this.running) return this.running.promise;
    if (this.last && this.now() - this.last.finishedMs < this.rateLimitMs) {
      return Promise.resolve({ ...this.last.result, cached: true });
    }

    const startedMs = this.now();
    const timers: NodeJS.Timeout[] = [];
    let resolve!: (result: ScanResult) => void;
    const promise = new Promise<ScanResult>((r) => (resolve = r));
    const finish = () => {
      if (this.running?.promise !== promise) return;
      for (const t of timers) clearTimeout(t);
      this.running = undefined;
      this.registry.markStaleSince(startedMs);
      const finishedMs = this.now();
      const result: ScanResult = {
        startedAt: new Date(startedMs).toISOString(),
        finishedAt: new Date(finishedMs).toISOString(),
        cached: false,
        instances: this.registry.list(),
      };
      this.last = { result, finishedMs };
      this.emit("finished", result);
      resolve(result);
    };
    this.running = { startedMs, promise, finish, timers };

    this.emit("started", { durationMs, requester });
    this.source.query();
    if (durationMs > 1000) timers.push(setTimeout(() => this.source.query(), 1000));
    timers.push(setTimeout(finish, durationMs));
    return promise;
  }

  /** Ends a running scan now (shutdown). */
  stop(): void {
    this.running?.finish();
  }
}
