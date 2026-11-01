import type { LoadDO, RunDO } from "./worker.ts";

declare global {
	namespace Cloudflare {
		interface Env {
			RUNS: DurableObjectNamespace<RunDO>;
			LOAD: DurableObjectNamespace<LoadDO>;
			LAB_RESULTS: R2Bucket;
			LAB_KEY: string;
			LOAD_SUBREQUESTS?: string;
		}
	}
}
