import { EventEmitter } from "node:events";
import type { Observation } from "../model.js";

export interface SourceState {
  ready: boolean;
  /** Why the source is not ready, for people (§5.3). */
  problem?: string;
}

export interface SourceEvents {
  observation: [observation: Observation];
  /** The service instance (by name) withdrew its announcement. */
  goodbye: [name: string];
  state: [state: SourceState];
}

/** A discovery source: mDNS (§4) or the fake file (§9.3). */
export abstract class DiscoverySource extends EventEmitter<SourceEvents> {
  abstract readonly kind: "mdns" | "fake";
  private currentState: SourceState = { ready: false };

  get state(): SourceState {
    return this.currentState;
  }

  /** Starts listening. Resolves once the first setup attempt is done. */
  abstract start(): Promise<void>;
  abstract stop(): Promise<void>;
  /** Sends the browse query once (scans, §4.3). */
  abstract query(): void;

  protected setState(state: SourceState): void {
    if (state.ready === this.currentState.ready && state.problem === this.currentState.problem) return;
    this.currentState = state;
    this.emit("state", state);
  }
}
