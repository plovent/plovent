import { formControls, type FormLayout } from "@plovent/schema/forms";

/** Use the exported form's own controls to exercise native browser validation. */
export function FormPreview({ layout, onSubmit }: { layout: FormLayout; onSubmit: () => void }) {
	return (
		<form
			method="dialog"
			onSubmit={(event) => {
				event.preventDefault();
				onSubmit();
			}}
			className="form-preview"
			// oxlint-disable-next-line react/no-danger -- formControls escapes all form content and has no action
			dangerouslySetInnerHTML={{ __html: formControls(layout, false) }}
		/>
	);
}
