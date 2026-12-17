/*
 * The library the client reports itself as. The core this package builds in
 * from `@plovent/browser`'s source takes this module in place of the
 * browser's own `version.ts` (scripts/build.mjs, and vitest.config.ts for its
 * tests), so each event says `$lib: "plovent-react-native"` and this
 * package's version, and the browser's own bundles are left as they are.
 */

declare const __PLOVENT_REACT_NATIVE_VERSION__: string;

export const LIBRARY_NAME = "plovent-react-native";

export const version =
	typeof __PLOVENT_REACT_NATIVE_VERSION__ === "string" ? __PLOVENT_REACT_NATIVE_VERSION__ : "0.0.0";
