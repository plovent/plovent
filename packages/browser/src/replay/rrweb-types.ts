/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/replay/types/rrweb-types.ts and
 * types/rrweb.ts, themselves rrweb's own types (MIT, (c) rrweb contributors,
 * https://github.com/rrweb-io/rrweb).
 *
 * Changed for plovent: trimmed to what the recorder reads, an incremental
 * event's data typed loosely by its source, and the record function typed as
 * upstream rrweb 2.1 exports it rather than PostHog's fork of rrweb. As in
 * posthog-js, these are values and types of our own, so that the replay entry
 * never imports rrweb itself: only the lazily loaded recorder does.
 */

export const EventType = {
	DomContentLoaded: 0,
	Load: 1,
	FullSnapshot: 2,
	IncrementalSnapshot: 3,
	Meta: 4,
	Custom: 5,
	Plugin: 6,
} as const;
export type EventType = (typeof EventType)[keyof typeof EventType];

export const IncrementalSource = {
	Mutation: 0,
	MouseMove: 1,
	MouseInteraction: 2,
	Scroll: 3,
	ViewportResize: 4,
	Input: 5,
	TouchMove: 6,
	MediaInteraction: 7,
	StyleSheetRule: 8,
	CanvasMutation: 9,
	Font: 10,
	Log: 11,
	Drag: 12,
	StyleDeclaration: 13,
	Selection: 14,
	AdoptedStyleSheet: 15,
	CustomElement: 16,
} as const;
export type IncrementalSource = (typeof IncrementalSource)[keyof typeof IncrementalSource];

export type blockClass = string | RegExp;
export type maskTextClass = string | RegExp;
export type listenerHandler = () => void;

export interface fullSnapshotEvent {
	type: typeof EventType.FullSnapshot;
	data: { node: unknown; initialOffset: { top: number; left: number } };
}

export interface metaEvent {
	type: typeof EventType.Meta;
	data: { href: string; width: number; height: number };
}

export interface customEvent<T = unknown> {
	type: typeof EventType.Custom;
	data: { tag: string; payload: T; href?: string | undefined };
}

export interface pluginEvent<T = unknown> {
	type: typeof EventType.Plugin;
	data: { plugin: string; payload: T };
}

/** rrweb's mutation: what a `Mutation` incremental snapshot carries. */
export interface mutationCallbackParam {
	texts: Array<{ id: number; value: string | null }>;
	attributes: Array<{ id: number; attributes: Record<string, unknown> }>;
	removes: Array<{ parentId: number; id: number; isShadow?: boolean }>;
	adds: Array<{ parentId: number; nextId: number | null; node: unknown }>;
	isAttachIframe?: true;
}

/** An incremental snapshot: its source says what its data holds. */
export interface incrementalSnapshotEvent {
	type: typeof EventType.IncrementalSnapshot;
	data: { source: IncrementalSource } & Record<string, any>;
}

export interface otherEvent {
	type: typeof EventType.DomContentLoaded | typeof EventType.Load;
	data: unknown;
}

export type eventWithoutTime =
	| otherEvent
	| fullSnapshotEvent
	| incrementalSnapshotEvent
	| metaEvent
	| customEvent
	| pluginEvent;

export type eventWithTime = eventWithoutTime & {
	timestamp: number;
	delay?: number;
};

export interface RecordPlugin<TOptions = unknown> {
	name: string;
	observer?: (
		cb: (...args: Array<unknown>) => void,
		win: Window,
		options: TOptions,
	) => listenerHandler;
	eventProcessor?: <TExtend>(event: eventWithTime) => eventWithTime & TExtend;
	getMirror?: (mirrors: unknown) => void;
	options: TOptions;
}

export type SamplingStrategy = Partial<{
	mousemove: boolean | number;
	mousemoveCallback: number;
	mouseInteraction: boolean | Record<string, boolean | undefined>;
	scroll: number;
	media: number;
	input: "all" | "last";
	canvas: "all" | number;
}>;

/** rrweb's `MaskInputOptions`: which input types `maskAllInputs` covers, or masks alone. */
export type MaskInputOptions = Partial<{
	color: boolean;
	date: boolean;
	"datetime-local": boolean;
	email: boolean;
	month: boolean;
	number: boolean;
	range: boolean;
	search: boolean;
	tel: boolean;
	text: boolean;
	time: boolean;
	url: boolean;
	week: boolean;
	textarea: boolean;
	select: boolean;
	password: boolean;
}>;

export type MaskInputFn = (text: string, element: HTMLElement) => string;
export type MaskTextFn = (text: string, element: HTMLElement | null) => string;

/** rrweb 2.1's record options, as far as the recorder sets them. */
export interface recordOptions {
	emit?: (event: eventWithTime, isCheckout?: boolean) => void;
	checkoutEveryNms?: number;
	blockClass?: blockClass;
	blockSelector?: string;
	ignoreClass?: string;
	ignoreSelector?: string;
	maskTextClass?: maskTextClass;
	maskTextSelector?: string;
	maskAllInputs?: boolean;
	maskInputOptions?: MaskInputOptions;
	maskInputFn?: MaskInputFn;
	maskTextFn?: MaskTextFn;
	slimDOMOptions?: Record<string, boolean> | "all" | true;
	inlineStylesheet?: boolean;
	sampling?: SamplingStrategy;
	recordCanvas?: boolean;
	/** How canvas frames are encoded: rrweb's `dataURLOptions`. */
	dataURLOptions?: { type?: string; quality?: number };
	recordCrossOriginIframes?: boolean;
	recordAfter?: "DOMContentLoaded" | "load";
	collectFonts?: boolean;
	inlineImages?: boolean;
	plugins?: RecordPlugin[];
	errorHandler?: (error: unknown) => void | boolean;
}

/** rrweb's `record`, with the methods the recorder calls on it. */
export interface rrwebRecord {
	(options: recordOptions): listenerHandler | undefined;
	addCustomEvent: (tag: string, payload: unknown) => void;
	takeFullSnapshot: (isCheckout?: boolean) => void;
	mirror: {
		getId(node: Node | undefined | null): number;
		getNode(id: number): Node | null;
	};
}
