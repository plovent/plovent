/**
 * rrweb's console plugin (MIT, (c) rrweb contributors), a part of the
 * recorder of its own (parts.ts): loaded only where a project records
 * console logs. Typed here, so that this package's published types name no
 * package of rrweb's: its code is bundled into this one.
 */

import { getRecordConsolePlugin as rrwebConsolePlugin } from "@rrweb/rrweb-plugin-console-record";
import type { RecordPlugin } from "./rrweb-types.ts";

/** rrweb's console plugin, as the recorder installs it. */
export const getRecordConsolePlugin = rrwebConsolePlugin as unknown as (
	options?: Record<string, unknown>,
) => RecordPlugin;
