// Every person in this many pools, where the run says (vitest.config.ts).
import { env } from "cloudflare:workers";
import { __usePoolSlots } from "../src/pool.ts";

const slots = Number((env as { POOL_SLOTS?: string }).POOL_SLOTS || 0);
if (slots > 0) __usePoolSlots(slots);
