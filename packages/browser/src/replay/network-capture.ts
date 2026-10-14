/**
 * Network capture, a part of the recorder of its own (parts.ts): its rrweb
 * plugin and the options it is built from, loaded only where the project or
 * the integrator turns network capture on.
 */

export { buildNetworkRequestOptions } from "./network-config.ts";
export { getRecordNetworkPlugin } from "./network-plugin.ts";
