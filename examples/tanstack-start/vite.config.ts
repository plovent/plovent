import { cloudflare } from "@cloudflare/vite-plugin";
import { plovent } from "@plovent/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [
		// The deployment and the project's token are in .env; the banner links to this site's notice.
		plovent({ capture: { consent: { banner: { privacyUrl: "/privacy" } } } }),
		cloudflare({ viteEnvironment: { name: "ssr" } }),
		tanstackStart(),
		react(),
	],
});
