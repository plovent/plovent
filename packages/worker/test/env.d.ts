// Types the `exports` import from cloudflare:workers, which the tests use to call the test
// Worker without going over the network. A script, not a module: it adds to the global namespace.
declare namespace Cloudflare {
	interface GlobalProps {
		mainModule: typeof import("./worker.ts");
	}
}
