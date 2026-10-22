import { createFileRoute } from "@tanstack/react-router";

import { endSession } from "../../features/start/session.ts";

/** Signs out: the session's cookie goes, and the token in it with it. A POST, so no link can do it. */
export const Route = createFileRoute("/auth/sign-out")({
	server: {
		handlers: {
			POST: ({ request }) => {
				endSession();
				return new Response(null, {
					status: 303,
					headers: { Location: `${new URL(request.url).origin}/` },
				});
			},
		},
	},
});
