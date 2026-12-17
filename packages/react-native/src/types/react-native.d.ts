/*
 * The part of React Native this package uses, declared here so that the
 * repository need not install React Native to check it. The app's own React
 * Native is what runs; nothing here is published.
 */

declare module "react-native" {
	export const AppState: {
		readonly currentState: string | null;
		addEventListener(type: "change", listener: (state: string) => void): { remove(): void };
	};
	export const Platform: {
		readonly OS: "ios" | "android" | "macos" | "windows" | "web";
		readonly Version: string | number;
		readonly constants?: { readonly Release?: string; readonly systemName?: string };
	};
	export const Dimensions: {
		get(dimension: "window" | "screen"): { width: number; height: number };
	};
	export const Linking: {
		getInitialURL(): Promise<string | null>;
	};
}
