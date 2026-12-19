import type { IMemoryGuard } from '../interfaces/index.js';
import type { MemoryStats } from '../interfaces/types.js';

/** The four host readings the guard reports, in the shape the host produces. */
type MemoryUsage = Pick<NodeJS.MemoryUsage, 'heapUsed' | 'heapTotal' | 'external' | 'rss'>;

export class InMemoryMemoryGuard implements IMemoryGuard {
  private threshold = 0.9;
  private readonly readUsage: () => MemoryUsage;

  constructor(readUsage: () => MemoryUsage = () => process.memoryUsage()) {
    this.readUsage = readUsage;
  }

  configure(threshold: number): void {
    this.threshold = threshold;
  }

  getStats(): MemoryStats {
    const usage = this.readUsage();
    return {
      heapUsed: usage.heapUsed,
      heapTotal: usage.heapTotal,
      external: usage.external,
      rss: usage.rss,
      threshold: this.threshold,
    };
  }

  isHealthy(): boolean {
    const stats = this.getStats();
    const ratio = stats.heapTotal > 0 ? stats.heapUsed / stats.heapTotal : 0;
    return ratio < this.threshold;
  }

  async protect<T>(fn: () => Promise<T>): Promise<T | null> {
    if (!this.isHealthy()) {
      return null;
    }
    return fn();
  }
}
