/** A `.wasm` import, which wrangler compiles at upload: the module, ready to instantiate. */
declare module "*.wasm" {
	const module: WebAssembly.Module;
	export default module;
}
