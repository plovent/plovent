import type { IconNode } from "lucide";
import {
	ArrowLeftRight,
	Atom,
	BellRing,
	BookOpen,
	Bot,
	Bug,
	ChartLine,
	CloudUpload,
	Code,
	Compass,
	Database,
	Download,
	Flag,
	Flame,
	FlaskConical,
	FlaskRound,
	Frame,
	Gauge,
	HardDrive,
	Layers,
	LayoutTemplate,
	Link,
	MonitorPlay,
	Mountain,
	MousePointerClick,
	Orbit,
	PanelTop,
	PanelsTopLeft,
	Rocket,
	Route,
	ScanEye,
	Search,
	Server,
	ShieldCheck,
	ShoppingBag,
	Smartphone,
	Square,
	ToggleRight,
	Triangle,
	Wrench,
	Zap,
} from "lucide";
import { createElement, type ReactNode } from "react";

/**
 * The icons a docs page or folder may name in its frontmatter or meta.json
 * (`icon: BellRing`), Lucide's, as the landing page's are: only these are
 * bundled, and a name not here is refused by the docs' test, so a page is
 * never drawn without one.
 */
export const DOCS_ICONS: Readonly<Record<string, IconNode>> = {
	ArrowLeftRight,
	Atom,
	BellRing,
	BookOpen,
	Bot,
	Bug,
	ChartLine,
	CloudUpload,
	Code,
	Compass,
	Database,
	Download,
	Flag,
	Flame,
	FlaskConical,
	FlaskRound,
	Frame,
	Gauge,
	HardDrive,
	Layers,
	LayoutTemplate,
	Link,
	MonitorPlay,
	Mountain,
	MousePointerClick,
	Orbit,
	PanelTop,
	PanelsTopLeft,
	Rocket,
	Route,
	ScanEye,
	Search,
	Server,
	ShieldCheck,
	ShoppingBag,
	Smartphone,
	Square,
	ToggleRight,
	Triangle,
	Wrench,
	Zap,
};

/** A Lucide icon as an inline SVG, drawn in the text's colour at the sidebar's size. */
function svgOf(node: IconNode): ReactNode {
	return createElement(
		"svg",
		{
			xmlns: "http://www.w3.org/2000/svg",
			width: 16,
			height: 16,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: "currentColor",
			strokeWidth: 2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			"aria-hidden": true,
		},
		node.map(([tag, attrs], index) => createElement(tag, { key: index, ...attrs })),
	);
}

/** The icon a page or folder names, for Fumadocs' loader; none for a name not in `DOCS_ICONS`. */
export function docsIcon(name: string | undefined): ReactNode {
	const node = name === undefined ? undefined : DOCS_ICONS[name];
	return node ? svgOf(node) : undefined;
}
