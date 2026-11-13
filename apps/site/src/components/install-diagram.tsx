/**
 * What an install makes and how it fits together, every piece named after
 * the deployment: the name's part of each label is drawn in the accent, so
 * the prefix shows itself as it is typed. Events run down the page, from
 * the sites to the bucket; what serves beside them sits under it.
 */

import {
	ArchiveIcon,
	BrowsersIcon,
	CubeIcon,
	KeyIcon,
	LightningIcon,
	PaperPlaneTiltIcon,
	PipeIcon,
	TrayIcon,
	UserCircleIcon,
} from "@phosphor-icons/react/ssr";
import type { ReactNode } from "react";

/** The pieces' names, as features/start/install.ts's partsOf makes them. */
export interface InstallParts {
	worker: string;
	auth: string;
	database: string;
	streams: readonly string[];
	bucket: string;
	ingestQueue: string;
	urgentQueue: string;
	ingestDeadLetters: string;
	queue: string;
	destinationsDeadLetters: string;
	daily: string;
	tablesToken: string;
	analyticsToken: string;
	token: string;
}

/** A name, its prefix in the accent and the rest as it is. */
function Named({ name, prefix }: { name: string; prefix: string }) {
	const own = name.startsWith(prefix) && prefix !== "";
	return (
		<span className="font-mono text-small wrap-anywhere">
			{own ? (
				<>
					<span className="text-accent-ink">{prefix}</span>
					{name.slice(prefix.length)}
				</>
			) : (
				name
			)}
		</span>
	);
}

function Node({
	icon,
	kind,
	name,
	prefix,
	does,
	outside = false,
}: {
	icon: ReactNode;
	kind: string;
	/** Its name, or its names, one a line. */
	name?: string | readonly string[];
	prefix: string;
	/** What it does, in a line. */
	does: string;
	/** Not made by the install: drawn dashed and quieter. */
	outside?: boolean;
}) {
	return (
		<div
			className={
				outside
					? "flex items-start gap-space-m rounded-corner border border-dashed border-line-strong px-space-m py-space-s"
					: "flex items-start gap-space-m rounded-corner border border-line bg-page px-space-m py-space-s"
			}
		>
			<span className="mt-0.5 flex text-muted" aria-hidden="true">
				{icon}
			</span>
			<span className="grid min-w-0 gap-space-2xs">
				<span className="font-mono text-micro font-medium uppercase tracking-label text-muted">
					{kind}
				</span>
				{name !== undefined && (
					<span className="grid">
						{[name].flat().map((one) => (
							<Named key={one} name={one} prefix={prefix} />
						))}
					</span>
				)}
				<span className="text-small text-muted">{does}</span>
			</span>
		</div>
	);
}

/** A link between two pieces, down the page, saying what passes along it. */
function Flow({ label }: { label: string }) {
	return (
		<div className="flex items-center gap-space-s ps-space-l" aria-hidden="true">
			<span className="install-flow" />
			<span className="font-mono text-micro text-muted">{label}</span>
		</div>
	);
}

/**
 * On a narrow screen, where the scene across the page (install-scene) won't
 * fit, the same pieces as a list in the form.
 */
export function InstallDiagram({ prefix, parts }: { prefix: string; parts: InstallParts }) {
	const icon = (Icon: typeof CubeIcon) => <Icon size={18} weight="duotone" />;
	return (
		<figure
			className="m-0 grid gap-space-m split:hidden"
			aria-label={`What installing ${prefix} makes`}
		>
			<div className="grid">
				<Node
					outside
					icon={icon(BrowsersIcon)}
					kind="Your sites"
					prefix={prefix}
					does="Plovent's client in each page, added later"
				/>
				<Flow label="events" />
				<Node
					icon={icon(LightningIcon)}
					kind="Worker"
					name={parts.worker}
					prefix={prefix}
					does="Takes events; answers the dashboard, the API and your agent"
				/>
				<Flow label="in batches" />
				<Node
					icon={icon(TrayIcon)}
					kind="Queues"
					name={[parts.ingestQueue, parts.urgentQueue, parts.ingestDeadLetters]}
					prefix={prefix}
					does="Hold events on their way in, exceptions ahead of the rest; the last keeps any that fail"
				/>
				<Flow label="as they arrive" />
				<Node
					icon={icon(PipeIcon)}
					kind="Pipelines streams"
					name={parts.streams}
					prefix={prefix.replaceAll("-", "_")}
					does="One per table"
				/>
				<Flow label="every five minutes" />
				<Node
					icon={icon(ArchiveIcon)}
					kind="R2 bucket"
					name={parts.bucket}
					prefix={prefix}
					does="Iceberg tables, yours to read with anything"
				/>
			</div>
			<figcaption className="font-mono text-micro font-medium uppercase tracking-label text-muted">
				Beside it
			</figcaption>
			<div className="grid gap-space-s">
				<Node
					icon={icon(UserCircleIcon)}
					kind="Worker and D1"
					name={parts.auth}
					prefix={prefix}
					does="Signs you and your agent in"
				/>
				<Node
					icon={icon(PaperPlaneTiltIcon)}
					kind="Queues"
					name={[parts.queue, parts.destinationsDeadLetters]}
					prefix={prefix}
					does="Send alerts and webhooks; the second keeps any that fail"
				/>
				<Node
					icon={icon(CubeIcon)}
					kind="Container"
					name={parts.daily}
					prefix={prefix}
					does="Compacts the tables daily, carries out erasures"
				/>
				<Node
					icon={icon(KeyIcon)}
					kind="API tokens"
					name={[parts.tablesToken, parts.analyticsToken, parts.token]}
					prefix={prefix}
					does="Write and read the tables; read the account's analytics; redeploy these two Workers, nothing else"
				/>
			</div>
		</figure>
	);
}
