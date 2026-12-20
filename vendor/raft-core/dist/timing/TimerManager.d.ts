import { Clock } from "./Clock";
import { Random } from "../util/Random";
import { Logger } from "../util/Logger";
/**
 * Timing configuration for election and heartbeat scheduling.
 */
export interface TimerConfig {
    /** Minimum election timeout in milliseconds. */
    electionTimeoutMin: number;
    /** Maximum election timeout in milliseconds. */
    electionTimeoutMax: number;
    /** Heartbeat interval in milliseconds. */
    heartbeatInterval: number;
}
/**
 * Timer manager contract for election and heartbeat control.
 */
export interface TimerManagerIInterface {
    startElectionTimer(callback: () => void): void;
    resetElectionTimer(): void;
    stopElectionTimer(): void;
    isElectionTimerActive(): boolean;
    startHeartbeatTimer(callback: () => void): void;
    stopHeartbeatTimer(): void;
    isHeartbeatTimerActive(): boolean;
    stopAllTimers(): void;
    getElectionTimeoutRange(): {
        min: number;
        max: number;
    };
    getHeartbeatInterval(): number;
}
/**
 * Raft timer coordinator for randomized election timeout and periodic heartbeat loop.
 */
export declare class TimerManager implements TimerManagerIInterface {
    private clock;
    private random;
    private logger;
    private config;
    private electionTimer;
    private heartbeatTimer;
    private electionCallback;
    private heartbeatCallback;
    private static readonly minRatio;
    private static readonly maxHeartBeats;
    private heartbeatCount;
    /**
     * Creates a timer manager and validates timing constraints.
     *
     * @param clock Clock abstraction for timer control.
     * @param random Random source used for election timeout jitter.
     * @param logger Logger for callback failures and diagnostics.
     * @param config Election and heartbeat timing configuration.
     * @throws TimerManagerError When configuration is invalid.
     */
    constructor(clock: Clock, random: Random, logger: Logger, config: TimerConfig);
    /**
     * Starts or restarts election timeout with randomized delay.
     *
     * @param callback Callback executed when timeout elapses.
     */
    startElectionTimer(callback: () => void): void;
    /** Restarts election timer using the last provided callback. */
    resetElectionTimer(): void;
    /** Stops active election timer if present. */
    stopElectionTimer(): void;
    /** Returns true when election timer is currently scheduled. */
    isElectionTimerActive(): boolean;
    /**
     * Starts heartbeat schedule and stores callback for recurring execution.
     *
     * @param callback Callback executed on each heartbeat tick.
     */
    startHeartbeatTimer(callback: () => void): void;
    /** Stops heartbeat scheduling and clears callback reference. */
    stopHeartbeatTimer(): void;
    /** Returns true when heartbeat timer is currently scheduled. */
    isHeartbeatTimerActive(): boolean;
    /** Stops all timers and clears timer callbacks. */
    stopAllTimers(): void;
    /** Returns configured election timeout min/max range. */
    getElectionTimeoutRange(): {
        min: number;
        max: number;
    };
    /** Returns configured heartbeat interval in milliseconds. */
    getHeartbeatInterval(): number;
    /**
     * Validates timer configuration against Raft timing constraints.
     *
     * @param config Timing configuration to validate.
     * @throws TimerManagerError When any configured value is invalid.
     */
    private validateConfig;
    /** Returns a randomized election timeout within configured range. */
    private getRandomElectionTimeout;
    /** Schedules the next heartbeat callback invocation. */
    private scheduleNextHeartbeat;
}
//# sourceMappingURL=TimerManager.d.ts.map