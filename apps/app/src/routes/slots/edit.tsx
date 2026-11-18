import { createFileRoute } from "@tanstack/react-router";

import { SlotEditor, SlotEditorSearch } from "../../features/slots/editor.tsx";

export const Route = createFileRoute("/slots/edit")({
	validateSearch: SlotEditorSearch,
	component: SlotEditor,
});
