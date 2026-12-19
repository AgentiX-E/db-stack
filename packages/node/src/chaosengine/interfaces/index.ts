import type { FaultType, ChaosFault } from './types.js';

export type { FaultType, ChaosFault };

export interface IChaosEngine {
  /** Inject one fault and return the id that `resolve` accepts. */
  inject(fault: ChaosFault): Promise<string>;
  resolve(faultId: string): Promise<void>;
  getActiveFaults(): ChaosFault[];
  getHistory(): ChaosFault[];
}
