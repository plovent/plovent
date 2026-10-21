import { PrivacyNotice } from "@plovent/vite/react";
import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { privacyNotice } from "virtual:plovent/privacy";

// The deployment's notice, written from what the project does, fetched as the page renders.
const notice = createServerFn().handler(() => privacyNotice());

export const Route = createFileRoute("/privacy")({
	loader: () => notice(),
	component: () => <PrivacyNotice notice={Route.useLoaderData()} />,
});
