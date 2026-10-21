import cloudflare from "@astrojs/cloudflare";
import plovent from "@plovent/astro";
import { defineConfig } from "astro/config";

export default defineConfig({
	adapter: cloudflare(),
	// The deployment and the project's token are in .env; the banner links to this site's notice.
	integrations: [plovent({ capture: { consent: { banner: { privacyUrl: "/privacy" } } } })],
});
