/**
 * Every optional part of the recorder, loaded, as the replay entry hands them
 * to a recorder once a recording uses them (src/replay/parts.ts), for tests
 * that make a recorder themselves.
 */

import * as consoleCapture from "../../src/replay/console-capture.ts";
import * as gzip from "../../src/replay/fflate-gzip.ts";
import * as jsonLd from "../../src/replay/json-ld.ts";
import * as network from "../../src/replay/network-capture.ts";
import type { PartsHost } from "../../src/replay/parts.ts";
import * as triggerGroups from "../../src/replay/trigger-groups.ts";

export const ALL_PARTS: PartsHost = {
	loaded: { console: consoleCapture, gzip, jsonLd, network, triggerGroups },
};
