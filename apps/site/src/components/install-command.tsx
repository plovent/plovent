/**
 * Adding a package, in the reader's package manager: a picker of pnpm, bun,
 * npm, yarn and nub beside the command to copy, as obrigado.dev has it. The
 * choice is remembered, and shared by every one on the page
 * (lib/package-managers.ts). The server renders pnpm's, which is also what a
 * reader without scripts gets.
 */

import { Select } from "@base-ui/react/select";
import { CaretDownIcon } from "@phosphor-icons/react/ssr";
import { type CSSProperties, useSyncExternalStore } from "react";

import { cx } from "../lib/cx.ts";
import {
	addDevCommand,
	chooseManager,
	chosenManager,
	DEFAULT_MANAGER,
	isPackageManagerId,
	onManagerChange,
	PACKAGE_MANAGERS,
	type PackageManagerId,
} from "../lib/package-managers.ts";
import { CopyCommand } from "./copy-command.tsx";

/**
 * The managers' marks, from simple-icons (CC0), inlined rather than drawn:
 * a hand-made logo is a claim about someone else's identity. Bun's takes the
 * text's colour, as simple-icons records it without one.
 */
const MARKS: Record<Exclude<PackageManagerId, "nub">, { fill: string; path: string }> = {
	pnpm: {
		fill: "fill-brand-pnpm",
		path: "M0 0v7.5h7.5V0zm8.25 0v7.5h7.498V0zm8.25 0v7.5H24V0zM2 2h3.5v3.5H2zm8.25 0h3.498v3.5H10.25zm8.25 0H22v3.5h-3.5zM8.25 8.25v7.5h7.498v-7.5zm8.25 0v7.5H24v-7.5zm2 2H22v3.5h-3.5zM0 16.5V24h7.5v-7.5zm8.25 0V24h7.498v-7.5zm8.25 0V24H24v-7.5z",
	},
	npm: {
		fill: "fill-brand-npm",
		path: "M1.763 0C.786 0 0 .786 0 1.763v20.474C0 23.214.786 24 1.763 24h20.474c.977 0 1.763-.786 1.763-1.763V1.763C24 .786 23.214 0 22.237 0zM5.13 5.323l13.837.019-.009 13.836h-3.464l.01-10.382h-3.456L12.04 19.17H5.113z",
	},
	yarn: {
		fill: "fill-brand-yarn",
		path: "M12 0C5.375 0 0 5.375 0 12s5.375 12 12 12 12-5.375 12-12S18.625 0 12 0zm.768 4.105c.183 0 .363.053.525.157.125.083.287.185.755 1.154.31-.088.468-.042.551-.019.204.056.366.19.463.375.477.917.542 2.553.334 3.605-.241 1.232-.755 2.029-1.131 2.576.324.329.778.899 1.117 1.825.278.774.31 1.478.273 2.015a5.51 5.51 0 0 0 .602-.329c.593-.366 1.487-.917 2.553-.931.714-.009 1.269.445 1.353 1.103a1.23 1.23 0 0 1-.945 1.362c-.649.158-.95.278-1.821.843-1.232.797-2.539 1.242-3.012 1.39a1.686 1.686 0 0 1-.704.343c-.737.181-3.266.315-3.466.315h-.046c-.783 0-1.214-.241-1.45-.491-.658.329-1.51.19-2.122-.134a1.078 1.078 0 0 1-.58-1.153 1.243 1.243 0 0 1-.153-.195c-.162-.25-.528-.936-.454-1.946.056-.723.556-1.367.88-1.71a5.522 5.522 0 0 1 .408-2.256c.306-.727.885-1.348 1.32-1.737-.32-.537-.644-1.367-.329-2.21.227-.602.412-.936.82-1.08h-.005c.199-.074.389-.153.486-.259a3.418 3.418 0 0 1 2.298-1.103c.037-.093.079-.185.125-.283.31-.658.639-1.029 1.024-1.168a.94.94 0 0 1 .328-.06zm.006.7c-.507.016-1.001 1.519-1.001 1.519s-1.27-.204-2.266.871c-.199.218-.468.334-.746.44-.079.028-.176.023-.417.672-.371.991.625 2.094.625 2.094s-1.186.839-1.626 1.881c-.486 1.144-.338 2.261-.338 2.261s-.843.732-.899 1.487c-.051.663.139 1.2.343 1.515.227.343.51.176.51.176s-.561.653-.037.931c.477.25 1.283.394 1.71-.037.31-.31.371-1.001.486-1.283.028-.065.12.111.209.199.097.093.264.195.264.195s-.755.324-.445 1.066c.102.246.468.403 1.066.398.222-.005 2.664-.139 3.313-.296.375-.088.505-.283.505-.283s1.566-.431 2.998-1.357c.917-.598 1.293-.76 2.034-.936.612-.148.57-1.098-.241-1.084-.839.009-1.575.44-2.196.825-1.163.718-1.742.672-1.742.672l-.018-.032c-.079-.13.371-1.293-.134-2.678-.547-1.515-1.413-1.881-1.344-1.997.297-.5 1.038-1.297 1.334-2.78.176-.899.13-2.377-.269-3.151-.074-.144-.732.241-.732.241s-.616-1.371-.788-1.483a.271.271 0 0 0-.157-.046z",
	},
	bun: {
		fill: "fill-current",
		path: "M12 22.596c6.628 0 12-4.338 12-9.688 0-3.318-2.057-6.248-5.219-7.986-1.286-.715-2.297-1.357-3.139-1.89C14.058 2.025 13.08 1.404 12 1.404c-1.097 0-2.334.785-3.966 1.821a49.92 49.92 0 0 1-2.816 1.697C2.057 6.66 0 9.59 0 12.908c0 5.35 5.372 9.687 12 9.687v.001ZM10.599 4.715c.334-.759.503-1.58.498-2.409 0-.145.202-.187.23-.029.658 2.783-.902 4.162-2.057 4.624-.124.048-.199-.121-.103-.209a5.763 5.763 0 0 0 1.432-1.977Zm2.058-.102a5.82 5.82 0 0 0-.782-2.306v-.016c-.069-.123.086-.263.185-.172 1.962 2.111 1.307 4.067.556 5.051-.082.103-.23-.003-.189-.126a5.85 5.85 0 0 0 .23-2.431Zm1.776-.561a5.727 5.727 0 0 0-1.612-1.806v-.014c-.112-.085-.024-.274.114-.218 2.595 1.087 2.774 3.18 2.459 4.407a.116.116 0 0 1-.049.071.11.11 0 0 1-.153-.026.122.122 0 0 1-.022-.083 5.891 5.891 0 0 0-.737-2.331Zm-5.087.561c-.617.546-1.282.76-2.063 1-.117 0-.195-.078-.156-.181 1.752-.909 2.376-1.649 2.999-2.778 0 0 .155-.118.188.085 0 .304-.349 1.329-.968 1.874Zm4.945 11.237a2.957 2.957 0 0 1-.937 1.553c-.346.346-.8.565-1.286.62a2.178 2.178 0 0 1-1.327-.62 2.955 2.955 0 0 1-.925-1.553.244.244 0 0 1 .064-.198.234.234 0 0 1 .193-.069h3.965a.226.226 0 0 1 .19.07c.05.053.073.125.063.197Zm-5.458-2.176a1.862 1.862 0 0 1-2.384-.245 1.98 1.98 0 0 1-.233-2.447c.207-.319.503-.566.848-.713a1.84 1.84 0 0 1 1.092-.11c.366.075.703.261.967.531a1.98 1.98 0 0 1 .408 2.114 1.931 1.931 0 0 1-.698.869v.001Zm8.495.005a1.86 1.86 0 0 1-2.381-.253 1.964 1.964 0 0 1-.547-1.366c0-.384.11-.76.32-1.079.207-.319.503-.567.849-.713a1.844 1.844 0 0 1 1.093-.108c.367.076.704.262.968.534a1.98 1.98 0 0 1 .4 2.117 1.932 1.932 0 0 1-.702.868Z",
	},
};

/** nub's own icon, from its repository (site/public/icon.svg, MIT): not in simple-icons yet. */
function NubMark() {
	return (
		<svg className="size-4 flex-none" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
			<rect className="fill-black" width="32" height="32" rx="7" />
			<path
				className="fill-brand-nub-ink"
				d="M10.977334851936218 11.698405466970385V20.64145785876993L13.050227790432801 21.337357630979497V21.9H6.106036446469248V21.337357630979497L8.223348519362187 20.611845102505693V12.03895216400911Q7.956833712984054 11.728018223234622 7.4904328018223225 11.468906605922548Q7.024031890660591 11.209794988610476 6.106036446469248 10.89886104783599V10.469476082004554L10.074145785876993 8.899999999999999H10.429498861047836ZM14.708542141230067 21.337357630979497 16.79624145785877 20.64145785876993V13.638041002277902Q16.79624145785877 12.882915717539861 16.485307517084284 12.342482915717538Q16.174373576309797 11.802050113895215 15.567312072892939 11.520728929384964Q14.960250569476083 11.239407744874713 14.071867881548975 11.239407744874713Q12.97619589977221 11.239407744874713 12.058200455580867 11.616970387243732Q11.140205011389522 11.994533029612754 10.740432801822323 12.542369020501138L10.162984054669703 12.024145785876991Q10.992141230068338 11.120956719817766 11.717653758542141 10.521298405466968Q12.443166287015945 9.92164009111617 13.109453302961274 9.566287015945328Q13.775740318906605 9.210933940774485 14.471640091116171 9.055466970387242Q15.16753986332574 8.899999999999999 15.922665148063782 8.899999999999999Q17.77346241457859 8.899999999999999 18.661845102505694 10.062300683371298Q19.5502277904328 11.224601366742595 19.5502277904328 13.712072892938494V20.611845102505693L21.69715261958998 21.337357630979497V21.9H14.708542141230067Z"
			/>
			<circle className="fill-brand-nub-dot" cx="25.295" cy="20.175" r="2.3" />
		</svg>
	);
}

function Mark({ id }: { id: PackageManagerId }) {
	if (id === "nub") return <NubMark />;
	return (
		<svg className="size-4 flex-none" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
			<path className={MARKS[id].fill} d={MARKS[id].path} />
		</svg>
	);
}

export function InstallCommand({
	pkg,
	enter,
	onCopy,
}: {
	/** What is added, `@plovent/vite`. */
	pkg: string;
	/** Arrives on first view after this many ms (the `enter` utility). */
	enter?: number;
	onCopy?: (button: HTMLButtonElement, manager: PackageManagerId) => void;
}) {
	// The server, and the first render that has to match it, say the default.
	const manager = useSyncExternalStore(onManagerChange, chosenManager, () => DEFAULT_MANAGER);
	return (
		<div
			className={cx(
				"inline-flex max-w-full items-stretch rounded-corner border border-dashed border-line-strong bg-glass backdrop-blur-sm",
				enter !== undefined && "enter",
			)}
			style={enter === undefined ? undefined : ({ "--d": enter } as CSSProperties)}
		>
			<Select.Root
				value={manager}
				onValueChange={(next) => {
					if (isPackageManagerId(next)) chooseManager(next);
				}}
			>
				<Select.Trigger
					className="press flex flex-none cursor-pointer items-center gap-space-s rounded-s-corner border-e border-dashed border-line-strong ps-3.5 pe-2.5 font-mono text-small text-ink outline-none hover:bg-raised focus-visible:bg-raised max-xs:text-label"
					aria-label="Package manager"
				>
					<Mark id={manager} />
					<Select.Value />
					<Select.Icon className="flex text-muted">
						<CaretDownIcon size={12} weight="bold" />
					</Select.Icon>
				</Select.Trigger>
				<Select.Portal>
					<Select.Positioner className="z-50" sideOffset={6} alignItemWithTrigger={false}>
						<Select.Popup className="pm-popup min-w-(--anchor-width) rounded-corner border border-line-strong bg-page p-space-xs shadow-tip outline-none">
							<Select.List>
								{PACKAGE_MANAGERS.map((entry) => (
									<Select.Item
										key={entry.id}
										value={entry.id}
										className="flex cursor-pointer items-center gap-space-s rounded-corner py-space-s ps-space-s pe-space-m font-mono text-small text-muted outline-none data-highlighted:bg-raised data-highlighted:text-ink data-selected:text-ink"
									>
										<Mark id={entry.id} />
										<Select.ItemText>{entry.label}</Select.ItemText>
									</Select.Item>
								))}
							</Select.List>
						</Select.Popup>
					</Select.Positioner>
				</Select.Portal>
			</Select.Root>
			<CopyCommand
				command={addDevCommand(manager, pkg)}
				inset
				onCopy={(button) => onCopy?.(button, manager)}
			/>
		</div>
	);
}
