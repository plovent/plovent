/**
 * The upload an Xcode or Gradle build runs once `@plovent/react-native`'s
 * config plugin has added it: see `native-build.ts`.
 */

import { buildStep } from "./native-build.ts";

process.exitCode = await buildStep(process.argv.slice(2), {
	env: process.env,
	out: (line) => console.log(line),
	err: (line) => console.error(line),
});
