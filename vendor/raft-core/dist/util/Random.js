"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SystemRandom = exports.SeededRandom = void 0;
/**
 * Deterministic pseudo-random generator for test scenarios.
 */
class SeededRandom {
    /** Creates generator with initial seed. */
    constructor(seed) {
        this.seed = seed;
    }
    /** Returns next pseudo-random float in [0, 1). */
    nextFloat() {
        const a = 1664525; // LCG
        const c = 1013904223;
        const m = 2 ** 32;
        this.seed = (a * this.seed + c) % m;
        return this.seed / m;
    }
    /**
     * Returns pseudo-random integer in inclusive range [min, max].
     *
     * @throws Error When min >= max.
     */
    nextInt(min, max) {
        if (min >= max) {
            throw new Error("min must be less than max");
        }
        const range = max - min + 1;
        return min + Math.floor(this.nextFloat() * range);
    }
    /** Resets internal seed value. */
    reset(seed) {
        this.seed = seed;
    }
    /** Returns current internal seed value. */
    getSeed() {
        return this.seed;
    }
}
exports.SeededRandom = SeededRandom;
/**
 * Production random source backed by Math.random.
 */
class SystemRandom {
    /**
     * Returns random integer in inclusive range [min, max].
     *
     * @throws Error When min >= max.
     */
    nextInt(min, max) {
        if (min >= max) {
            throw new Error("min must be less than max");
        }
        const range = max - min + 1;
        return min + Math.floor(Math.random() * range);
    }
    /** Returns random float in [0, 1). */
    nextFloat() {
        return Math.random();
    }
}
exports.SystemRandom = SystemRandom;
//# sourceMappingURL=Random.js.map