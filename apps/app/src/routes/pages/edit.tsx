import { createFileRoute } from "@tanstack/react-router";

import { PageEditor, PageEditorSearch } from "../../features/pages/editor.tsx";

export const Route = createFileRoute("/pages/edit")({
	validateSearch: PageEditorSearch,
	component: PageEditor,
});
