import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import type { ReactNode } from "react";

/** The most a saved insight's or a dashboard's name takes (API.md §5.28). */
const MOST = 400;

/**
 * A name given in a row, then its button: a new dashboard's, say. Enter
 * submits it; what the change answered, where it changed nothing, below.
 */
export function NameForm({
	label,
	placeholder,
	value,
	onChange,
	onSubmit,
	submit,
	icon,
	pending,
	notice,
}: {
	label: string;
	placeholder: string;
	value: string;
	onChange: (value: string) => void;
	onSubmit: () => void;
	/** The button's words. */
	submit: string;
	icon?: ReactNode;
	pending: boolean;
	notice?: ReactNode;
}) {
	return (
		<form
			className="flex flex-wrap items-center gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				if (value.trim()) onSubmit();
			}}
		>
			<Input
				aria-label={label}
				placeholder={placeholder}
				size="sm"
				className="w-48"
				maxLength={MOST}
				value={value}
				onChange={(event) => onChange(event.target.value)}
			/>
			<Button type="submit" size="sm" icon={icon} loading={pending} disabled={!value.trim()}>
				{submit}
			</Button>
			{notice && <div className="basis-full">{notice}</div>}
		</form>
	);
}

/**
 * A name asked for in a dialog before something is saved, the name it
 * would otherwise have filled in; why it failed, where it did, in it.
 */
export function NameDialog({
	open,
	onOpenChange,
	title,
	description,
	value,
	onChange,
	onSubmit,
	pending,
	error,
	submit = "Save",
	children,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description: string;
	value: string;
	onChange: (value: string) => void;
	onSubmit: () => void;
	pending: boolean;
	error?: Error | null;
	/** The button's words. */
	submit?: string;
	/** More, under the name: a choice, what the change answered. */
	children?: ReactNode;
}) {
	return (
		<Dialog.Root open={open} onOpenChange={onOpenChange}>
			<Dialog>
				<form
					className="flex flex-col gap-4 p-6"
					onSubmit={(event) => {
						event.preventDefault();
						if (value.trim()) onSubmit();
					}}
				>
					<Dialog.Title>{title}</Dialog.Title>
					<Dialog.Description>{description}</Dialog.Description>
					<Input
						label="Name"
						value={value}
						maxLength={MOST}
						onChange={(event) => onChange(event.target.value)}
					/>
					{children}
					{error && <Banner variant="error" title="Not saved" description={error.message} />}
					<div className="flex justify-end gap-2">
						<Dialog.Close
							render={(props) => (
								<Button {...props} variant="secondary">
									Cancel
								</Button>
							)}
						/>
						<Button type="submit" loading={pending} disabled={!value.trim()}>
							{submit}
						</Button>
					</div>
				</form>
			</Dialog>
		</Dialog.Root>
	);
}
