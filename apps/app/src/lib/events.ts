/**
 * An event's name as a person reads it. The SDKs' own events are named with
 * a `$` (`$pageview`), which says little to anyone who didn't write one: a
 * title, a picker or a step says "Page view" instead. What is asked, saved,
 * linked to and exported keeps the name as it was sent.
 */

const LABELS: Readonly<Record<string, string>> = {
	$pageview: "Page view",
	$pageleave: "Page leave",
	$screen: "Screen view",
	$autocapture: "Autocapture",
	$rageclick: "Rage click",
	$dead_click: "Dead click",
	$copy_autocapture: "Copied text",
	$heatmap: "Heatmap",
	$exception: "Exception",
	$web_vitals: "Web vitals",
	$identify: "Identify",
	$create_alias: "Alias",
	$groupidentify: "Group identify",
	$set: "Set person properties",
	$feature_flag_called: "Feature flag called",
	$opt_in: "Opted in",
	$opt_out: "Opted out",
	$bot_pageview: "Bot page view",
	$snapshot: "Recording",
	"survey shown": "Survey shown",
	"survey sent": "Survey sent",
	"survey dismissed": "Survey dismissed",
	$ai_generation: "AI generation",
	$ai_trace: "AI trace",
	$ai_span: "AI span",
	"Application Installed": "App installed",
	"Application Opened": "App opened",
	"Application Updated": "App updated",
	"Application Backgrounded": "App backgrounded",
	"Application Became Active": "App became active",
	"Application Deep Link Opened": "Deep link opened",
};

/** The event's label, or its name as sent where it has none: every event a site names itself. */
export const eventLabel = (name: string): string =>
	Object.hasOwn(LABELS, name) ? (LABELS[name] as string) : name;

/** Whether a site named the event itself: none of an SDK's own, which begin with a `$`. */
export const isOwn = (name: string): boolean => !name.startsWith("$") && eventLabel(name) === name;

/** Whether what's typed finds the event, by its label or by its name. */
export function eventMatches(name: string, typed: string): boolean {
	const query = typed.trim().toLowerCase();
	return name.toLowerCase().includes(query) || eventLabel(name).toLowerCase().includes(query);
}
