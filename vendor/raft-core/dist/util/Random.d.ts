/**
 * Random source abstraction used for election timeout jitter and tests.
 */
export interface Random {
    nextInt(min: number, max: number): number;
    nextFloat(): number;
}
/**
 * Deterministic pseudo-random generator for test scenarios.
 */
export declare class SeededRandom implements Random {
    private seed;
    /** Creates generator with initial seed. */
    constructor(seed: number);
    /** Returns next pseudo-random float in [0, 1). */
    nextFloat(): number;
    /**
     * Returns pseudo-random integer in inclusive range [min, max].
     *
     * @throws Error When min >= max.
     */
    nextInt(min: number, max: number): number;
    /** Resets internal seed value. */
    reset(seed: number): void;
    /** Returns current internal seed value. */
    getSeed(): number;
}
/**
 * Production random source backed by Math.random.
 */
export declare class SystemRandom implements Random {
    /**
     * Returns random integer in inclusive range [min, max].
     *
     * @throws Error When min >= max.
     */
    nextInt(min: number, max: number): number;
    /** Returns random float in [0, 1). */
    nextFloat(): number;
}
//# sourceMappingURL=Random.d.ts.map