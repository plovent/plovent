#!/usr/bin/env node
/**
 * `plovent`, in a site that has `@plovent/astro`: `@plovent/vite`'s command
 * (`plovent types`, `plovent brand …`; its `cli.ts`), named by this package
 * too, as a package manager links only the commands of the packages a site
 * itself names, and an Astro site names this one alone.
 */

import { run } from "@plovent/vite/cli";

process.exitCode = await run(process.argv.slice(2), {
	cwd: process.cwd(),
	env: process.env,
	out: (line) => console.log(line),
	err: (line) => console.error(line),
});
