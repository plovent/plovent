/*
 * `Blob`, as the core built into this package sees it. The core measures each
 * event with `new Blob([json]).size`; React Native's own Blob hands its parts
 * to native code and keeps them there until it is collected, for every event.
 * This one counts a string's UTF-8 bytes in JavaScript. The build gives the
 * core this in place of the global (esbuild's `inject`, scripts/build.mjs);
 * on a device the core uses a Blob for nothing else, as there is no
 * `sendBeacon` and no `CompressionStream` to send one with.
 */

const utf8Length = (text: string): number => {
	let bytes = 0;
	for (let at = 0; at < text.length; at++) {
		const code = text.charCodeAt(at);
		if (code < 0x80) bytes += 1;
		else if (code < 0x800) bytes += 2;
		else if (code >= 0xd800 && code <= 0xdbff && (text.charCodeAt(at + 1) & 0xfc00) === 0xdc00) {
			bytes += 4;
			at++;
		} else bytes += 3;
	}
	return bytes;
};

const partLength = (part: unknown): number => {
	if (typeof part === "string") return utf8Length(part);
	if (part instanceof ArrayBuffer) return part.byteLength;
	if (ArrayBuffer.isView(part)) return part.byteLength;
	if (part instanceof SizedBlob) return part.size;
	return utf8Length(String(part));
};

class SizedBlob {
	readonly size: number;
	readonly type: string;

	constructor(parts: readonly unknown[] = [], options?: { type?: string }) {
		let size = 0;
		for (const part of parts) size += partLength(part);
		this.size = size;
		this.type = options?.type ?? "";
	}
}

export { SizedBlob as Blob };
