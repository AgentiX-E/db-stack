"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SeededRandom = exports.MockClock = exports.MockTransport = void 0;
/**
 * Testing-only utilities exported by raft-core.
 */
var MockTransport_1 = require("./transport/MockTransport");
Object.defineProperty(exports, "MockTransport", { enumerable: true, get: function () { return MockTransport_1.MockTransport; } });
var Clock_1 = require("./timing/Clock");
Object.defineProperty(exports, "MockClock", { enumerable: true, get: function () { return Clock_1.MockClock; } });
var Random_1 = require("./util/Random");
Object.defineProperty(exports, "SeededRandom", { enumerable: true, get: function () { return Random_1.SeededRandom; } });
//# sourceMappingURL=testing.js.map