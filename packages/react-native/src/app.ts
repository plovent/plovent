/*
 * What each event says of the app and the device, under the names
 * posthog-react-native 5.x sends (its `native-deps.tsx` `getAppProperties`):
 * the app's name, id, version and build from `expo-application`; the
 * device's maker and model and the OS from `expo-device`, else the OS from
 * React Native's `Platform`; the locale and time zone from
 * `expo-localization`. A device is `"Mobile"`, as there. The release an error
 * is filed under is found from `$app_namespace`, `$app_version` and
 * `$app_build`.
 */

export interface ExpoApplicationLike {
	readonly applicationName?: string | null;
	readonly applicationId?: string | null;
	readonly nativeApplicationVersion?: string | null;
	readonly nativeBuildVersion?: string | null;
}

export interface ExpoDeviceLike {
	readonly manufacturer?: string | null;
	readonly modelName?: string | null;
	readonly osName?: string | null;
	readonly osVersion?: string | null;
	readonly isDevice?: boolean;
}

export interface ExpoLocalizationLike {
	getLocales?(): ReadonlyArray<{ languageTag?: string | null }>;
	getCalendars?(): ReadonlyArray<{ timeZone?: string | null }>;
}

export interface AppModules {
	application?: ExpoApplicationLike | undefined;
	device?: ExpoDeviceLike | undefined;
	localization?: ExpoLocalizationLike | undefined;
}

/** The part of React Native's `Platform` read here. */
export interface PlatformLike {
	readonly OS: string;
	readonly Version?: string | number;
	readonly constants?: { readonly Release?: string; readonly systemName?: string };
}

const set = (into: Record<string, unknown>, key: string, value: unknown) => {
	if (value !== undefined && value !== null && value !== "") into[key] = value;
};

const attempt = <T>(read: () => T): T | undefined => {
	try {
		return read();
	} catch {
		return undefined;
	}
};

export function appProperties(
	modules: AppModules,
	platform: PlatformLike,
): Record<string, unknown> {
	const properties: Record<string, unknown> = { $device_type: "Mobile" };
	const { application, device, localization } = modules;
	if (application) {
		set(properties, "$app_build", application.nativeBuildVersion);
		set(properties, "$app_name", application.applicationName);
		set(properties, "$app_namespace", application.applicationId);
		set(properties, "$app_version", application.nativeApplicationVersion);
	}
	if (device) {
		set(properties, "$device_manufacturer", device.manufacturer);
		set(properties, "$device_name", device.modelName);
		set(properties, "$os_name", platform.OS === "android" ? "Android" : device.osName);
		set(properties, "$os_version", device.osVersion);
		if (typeof device.isDevice === "boolean") properties.$is_emulator = !device.isDevice;
	}
	if (properties.$os_name === undefined) {
		const version = platform.Version === undefined ? undefined : String(platform.Version);
		if (platform.OS === "android") {
			set(properties, "$os_name", "Android");
			set(properties, "$os_version", platform.constants?.Release ?? version);
		} else if (platform.OS === "ios") {
			set(properties, "$os_name", platform.constants?.systemName ?? "iOS");
			set(properties, "$os_version", version);
		}
	}
	if (localization) {
		set(
			properties,
			"$locale",
			attempt(() => localization.getLocales?.()[0]?.languageTag),
		);
		set(
			properties,
			"$timezone",
			attempt(() => localization.getCalendars?.()[0]?.timeZone),
		);
	}
	if (properties.$timezone === undefined) {
		set(
			properties,
			"$timezone",
			attempt(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
		);
	}
	return properties;
}
