/** Rust's `str::lines`: split at `\n`, a `\r` before it dropped, no empty last line. */
export function rustLines(text: string): string[] {
	if (text === "") return [];
	const lines = text.split("\n");
	if (text.endsWith("\n")) lines.pop();
	return lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}
