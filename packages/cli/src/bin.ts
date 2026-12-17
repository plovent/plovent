#!/usr/bin/env node
/** `plovent-cli`, the package's command: see `cli.ts`. */

import { run } from "./cli.ts";

process.exitCode = await run(process.argv.slice(2), {
	cwd: process.cwd(),
	env: process.env,
	out: (line) => console.log(line),
	err: (line) => console.error(line),
});
