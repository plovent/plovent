/**
 * The props editor's pieces of markup (API.md §5.67): the site's page in a
 * frame, the editor's two columns, a field's room to grow, and an image's
 * file picker. Each owns its own classes, as the app's components do.
 */

import type { ReactNode, Ref } from "react";

/**
 * The site's own page, framed: sandboxed so it never navigates the app's
 * window, sending no referrer. It keeps its own origin (`allow-same-origin`)
 * so its own cookies and scripts run as on the site: it is another origin's
 * page, which reads nothing of the app's, and the site's Worker lets this
 * origin alone frame it.
 */
export function SiteFrame({
	src,
	title,
	frameRef,
}: {
	src: string;
	title: string;
	frameRef: Ref<HTMLIFrameElement>;
}) {
	return (
		<iframe
			ref={frameRef}
			src={src}
			title={title}
			// Another origin's page: these keep it the site's own, never the app's.
			// oxlint-disable-next-line react/iframe-missing-sandbox
			sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
			referrerPolicy="no-referrer"
			className="site-frame-height w-full rounded-md border border-kumo-line bg-kumo-base"
		/>
	);
}

/** The editor's columns: the page, and the form beside it on a wide screen, below it on a narrow one. */
export function EditorColumns({ children }: { children: ReactNode }) {
	return <div className="col-span-2 grid grid-cols-editor gap-4">{children}</div>;
}

/** A field given the room left in its row. */
export function Grow({ children }: { children: ReactNode }) {
	return <div className="min-w-0 flex-1">{children}</div>;
}

/** An image file picked to upload: PNG, JPEG, WebP or AVIF. */
export function ImageFile({
	id,
	label,
	onFile,
}: {
	id: string;
	label: string;
	onFile: (file: File | null) => void;
}) {
	return (
		<div className="flex flex-col gap-1">
			<label htmlFor={id} className="text-sm text-kumo-default">
				{label}
			</label>
			<input
				id={id}
				type="file"
				accept="image/png,image/jpeg,image/webp,image/avif"
				className="text-sm text-kumo-default"
				onChange={(event) => onFile(event.target.files?.[0] ?? null)}
			/>
		</div>
	);
}
