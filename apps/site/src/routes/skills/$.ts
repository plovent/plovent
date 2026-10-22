import { createFileRoute } from "@tanstack/react-router";

import { skillFile, textResponse } from "../../features/docs/llms.ts";

/** plovent's skills, each file as plain text: `/skills/<name>/SKILL.md` and the files it links. */
export const Route = createFileRoute("/skills/$")({
	server: {
		handlers: {
			GET: ({ params }) => {
				const file = skillFile(params._splat ?? "");
				return file
					? textResponse(file.text, file.type)
					: textResponse("No such skill file: /llms.txt lists the skills.\n", "text/plain", 404);
			},
		},
	},
});
