/** The Worker's bindings and secrets, as the Cloudflare Vite plugin serves them. */
declare module "cloudflare:workers" {
	export const env: Record<string, unknown>;
}
