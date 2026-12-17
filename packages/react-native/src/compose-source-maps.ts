/**
 * The composer an Xcode build runs once `@plovent/react-native`'s config
 * plugin has named it in `COMPOSE_SOURCEMAP_PATH`: see `native-build.ts`.
 */

import { composeSourceMaps } from "./native-build.ts";

process.exitCode = await composeSourceMaps(process.argv.slice(2), {
	env: process.env,
	out: (line) => console.log(line),
	err: (line) => console.error(line),
});
