import type { IChaosEngine } from '../interfaces/index.js';
import type { ChaosFault } from '../interfaces/types.js';

let faultCounter = 0;

export class InMemoryChaosEngine implements IChaosEngine {
  private active: Map<string, ChaosFault> = new Map();
  private history: ChaosFault[] = [];

  /**
   * Copy a fault at the boundary, including its nested config. The engine keeps
   * its own records; a caller that later edits the object it injected must not
   * be able to rewrite what the history says was injected.
   */
  private _copy(fault: ChaosFault): ChaosFault {
    return fault.config === undefined ? { ...fault } : { ...fault, config: { ...fault.config } };
  }

  async inject(fault: ChaosFault): Promise<string> {
    const id = `fault-${++faultCounter}-${Date.now()}`;
    this.active.set(id, this._copy(fault));
    this.history.push(this._copy(fault));
    return id;
  }

  async resolve(faultId: string): Promise<void> {
    this.active.delete(faultId);
  }

  getActiveFaults(): ChaosFault[] {
    return Array.from(this.active.values(), (fault) => this._copy(fault));
  }

  getHistory(): ChaosFault[] {
    return this.history.map((fault) => this._copy(fault));
  }
}
