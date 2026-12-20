"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TimerManager = void 0;
const Error_1 = require("../util/Error");
/**
 * Raft timer coordinator for randomized election timeout and periodic heartbeat loop.
 */
class TimerManager {
    /**
     * Creates a timer manager and validates timing constraints.
     *
     * @param clock Clock abstraction for timer control.
     * @param random Random source used for election timeout jitter.
     * @param logger Logger for callback failures and diagnostics.
     * @param config Election and heartbeat timing configuration.
     * @throws TimerManagerError When configuration is invalid.
     */
    constructor(clock, random, logger, config) {
        this.clock = clock;
        this.random = random;
        this.logger = logger;
        this.config = config;
        this.electionTimer = null;
        this.heartbeatTimer = null;
        this.electionCallback = null;
        this.heartbeatCallback = null;
        this.heartbeatCount = 0;
        this.validateConfig(config);
    }
    /**
     * Starts or restarts election timeout with randomized delay.
     *
     * @param callback Callback executed when timeout elapses.
     */
    startElectionTimer(callback) {
        this.stopElectionTimer();
        this.electionCallback = callback;
        const timeoutMs = this.getRandomElectionTimeout();
        this.electionTimer = this.clock.setTimeout(() => {
            this.electionTimer = null;
            try {
                this.electionCallback?.();
            }
            catch (error) {
                this.logger.error(`Error in election timer callback`, error);
            }
        }, timeoutMs);
    }
    /** Restarts election timer using the last provided callback. */
    resetElectionTimer() {
        if (!this.electionCallback) {
            return;
        }
        this.startElectionTimer(this.electionCallback);
    }
    /** Stops active election timer if present. */
    stopElectionTimer() {
        if (this.electionTimer !== null) {
            this.clock.clearTimeout(this.electionTimer);
            this.electionTimer = null;
        }
    }
    /** Returns true when election timer is currently scheduled. */
    isElectionTimerActive() {
        return this.electionTimer !== null;
    }
    /**
     * Starts heartbeat schedule and stores callback for recurring execution.
     *
     * @param callback Callback executed on each heartbeat tick.
     */
    startHeartbeatTimer(callback) {
        this.stopHeartbeatTimer();
        this.heartbeatCallback = callback;
        this.heartbeatCount = 0;
        this.scheduleNextHeartbeat();
    }
    /** Stops heartbeat scheduling and clears callback reference. */
    stopHeartbeatTimer() {
        if (this.heartbeatTimer !== null) {
            this.clock.clearTimeout(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
        this.heartbeatCallback = null;
    }
    /** Returns true when heartbeat timer is currently scheduled. */
    isHeartbeatTimerActive() {
        return this.heartbeatTimer !== null;
    }
    /** Stops all timers and clears timer callbacks. */
    stopAllTimers() {
        this.stopElectionTimer();
        this.stopHeartbeatTimer();
        this.electionCallback = null;
        this.heartbeatCallback = null;
        this.heartbeatCount = 0;
    }
    /** Returns configured election timeout min/max range. */
    getElectionTimeoutRange() {
        return {
            min: this.config.electionTimeoutMin,
            max: this.config.electionTimeoutMax
        };
    }
    /** Returns configured heartbeat interval in milliseconds. */
    getHeartbeatInterval() {
        return this.config.heartbeatInterval;
    }
    /**
     * Validates timer configuration against Raft timing constraints.
     *
     * @param config Timing configuration to validate.
     * @throws TimerManagerError When any configured value is invalid.
     */
    validateConfig(config) {
        if (!Number.isInteger(config.electionTimeoutMin) || config.electionTimeoutMin <= 0) {
            throw new Error_1.TimerManagerError(`Invalid electionTimeoutMin: ${config.electionTimeoutMin}. Must be > 0.`);
        }
        if (!Number.isInteger(config.electionTimeoutMax) || config.electionTimeoutMax < config.electionTimeoutMin) {
            throw new Error_1.TimerManagerError(`Invalid election timeout range: max (${config.electionTimeoutMax}) must be >= min (${config.electionTimeoutMin}).`);
        }
        if (!Number.isInteger(config.heartbeatInterval) || config.heartbeatInterval <= 0) {
            throw new Error_1.TimerManagerError(`Invalid heartbeatInterval: ${config.heartbeatInterval}. Must be > 0.`);
        }
        if (config.electionTimeoutMin < TimerManager.minRatio * config.heartbeatInterval) {
            throw new Error_1.TimerManagerError(`Election timeout min (${config.electionTimeoutMin}) must be at least ${TimerManager.minRatio} times the heartbeat interval (${config.heartbeatInterval}).`);
        }
        /* can never happen
        if (config.electionTimeoutMax < TimerManager.minRatio * config.heartbeatInterval) {
            throw new TimerManagerError(`Election timeout max (${config.electionTimeoutMax}) must be at least ${TimerManager.minRatio} times the heartbeat interval (${config.heartbeatInterval}).`);
        }
        */
    }
    /** Returns a randomized election timeout within configured range. */
    getRandomElectionTimeout() {
        const { min, max } = this.getElectionTimeoutRange();
        return this.random.nextInt(min, max);
    }
    /** Schedules the next heartbeat callback invocation. */
    scheduleNextHeartbeat() {
        /* can never happen
        if (!this.heartbeatCallback) {
            return;
        }
        */
        /*
        if (this.heartbeatCount >= TimerManager.maxHeartBeats) {
            this.logger.warn(`Reached maximum heartbeat count (${TimerManager.maxHeartBeats}). Stopping heartbeat timer to prevent potential issues.`);
            this.stopHeartbeatTimer();
            return;
        }

        this.heartbeatCount++;
        */
        this.heartbeatTimer = this.clock.setTimeout(() => {
            try {
                this.heartbeatCallback?.();
            }
            catch (error) {
                this.logger.error(`Error in heartbeat timer callback`, error);
            }
            finally {
                this.scheduleNextHeartbeat();
            }
        }, this.getHeartbeatInterval());
    }
}
exports.TimerManager = TimerManager;
TimerManager.minRatio = 2;
TimerManager.maxHeartBeats = Number.MAX_SAFE_INTEGER;
//# sourceMappingURL=TimerManager.js.map