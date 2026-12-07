// Shader compilation, weather parsing, simulation and WebGL stay off the UI thread.
import { isSoftwareRenderer } from "@orb3d/core";
import { compileOrb, OrbRuntime } from "@orb3d/core/program";
import { OrbGL } from "@orb3d/core/renderer";
import {
	fetchLocalWeather,
	heroConfig,
	localSky,
	markConfig,
	type OrbCommand,
	type OrbReply,
	type WeatherTarget,
} from "./orb-weather.ts";

// DedicatedWorker messages have no targetOrigin.
// oxlint-disable-next-line unicorn/require-post-message-target-origin
const reply = (message: OrbReply) => self.postMessage(message);
const scenes = new Map<number, Scene>();
let weather: Awaited<ReturnType<typeof fetchLocalWeather>> | undefined;
let requestedAt = 0;
let fetching = false;
let frameId: number | undefined;
let clockId: number | undefined;
const SKY_INTERVAL = 60_000;
const WEATHER_INTERVAL = 15 * 60_000;
const RESHAPE_REST = 150;
const workerRAF = typeof requestAnimationFrame === "function";

class Scene {
	readonly id: number;
	readonly target: WeatherTarget;
	readonly canvas: OffscreenCanvas;
	readonly gl: WebGL2RenderingContext;
	/** orb3d's drawing on this context: the shader, its uniform blocks and their uploads. */
	readonly orb: OrbGL;
	runtime: OrbRuntime | undefined;
	/** The sky's observation: a hero's. The mark draws none. */
	observation: ReturnType<typeof localSky>;
	active = false;
	reduced: boolean;
	veiled: boolean;
	/** The wait for a resized canvas to rest before its sky is built for its new shape. */
	resized: ReturnType<typeof setTimeout> | undefined;
	last = 0;
	updatedAt = 0;

	constructor(message: Extract<OrbCommand, { type: "init" }>) {
		this.id = message.id;
		this.target = message.target;
		this.canvas = message.canvas;
		this.canvas.width = message.width;
		this.canvas.height = message.height;
		this.reduced = message.reduced;
		this.veiled = message.veiled;
		this.observation = weather?.observation ?? localSky(message.time, message.offset);
		const gl = this.canvas.getContext("webgl2", {
			alpha: true,
			premultipliedAlpha: true,
			antialias: false,
			depth: false,
			stencil: false,
			failIfMajorPerformanceCaveat: !message.force,
		});
		if (!gl) throw new Error("No worker WebGL");
		// orb3d's shell keeps its poster on a software rasterizer, which
		// failIfMajorPerformanceCaveat does not always refuse; so does this,
		// unless the page forces it (`?webgl=force`, see weather-scene.ts).
		if (!message.force && isSoftwareRenderer(gl)) {
			gl.getExtension("WEBGL_lose_context")?.loseContext();
			throw new Error("Software WebGL");
		}
		this.gl = gl;
		this.orb = new OrbGL(gl);
		this.canvas.addEventListener("webglcontextlost", () => fail(this.id));
	}

	build() {
		// The mark is the same whatever the sky does: built once, and again only to hold it still.
		if (this.target === "orb") {
			if (!this.runtime) {
				const mark = compileOrb(markConfig());
				this.orb.use(mark);
				this.runtime = new OrbRuntime(mark);
			}
			if (this.reduced) this.runtime.settle();
			this.updatedAt = Date.now();
			this.draw();
			return;
		}
		const observation = { ...this.observation, time: Date.now() };
		const { width, height } = this.canvas;
		const data = compileOrb(
			heroConfig(observation, this.reduced, width / Math.max(1, height), this.veiled),
		);
		this.updatedAt = observation.time;
		// Clock updates change only uniforms, so OrbGL keeps the linked shader unless
		// the weather needs another. Weather transitions preserve the simulation's clocks.
		if (this.orb.use(data)) this.last = 0;
		if (this.runtime) this.runtime.setProgram(data, data.state, true);
		else this.runtime = new OrbRuntime(data);
		if (this.reduced) this.runtime.settle();
		this.draw();
	}

	draw() {
		const { gl, canvas, runtime } = this;
		if (!runtime || gl.isContextLost()) return;
		this.orb.draw(runtime, canvas.width, canvas.height);
	}

	/**
	 * A hero's sky is placed by its canvas's shape, so a resized one is built again: once, when
	 * the size has rested, a window dragged wider sending a size every frame.
	 */
	reshape() {
		if (this.target !== "hero") return;
		clearTimeout(this.resized);
		this.resized = setTimeout(() => {
			if (scenes.get(this.id) !== this) return;
			try {
				this.build();
			} catch {
				fail(this.id);
			}
		}, RESHAPE_REST);
	}

	dispose() {
		clearTimeout(this.resized);
		this.orb.dispose();
	}
}

function fail(id: number) {
	scenes.get(id)?.dispose();
	scenes.delete(id);
	reply({ id, type: "error" });
}

function frame(now: number) {
	frameId = undefined;
	for (const [id, scene] of scenes) {
		if (!scene.active || scene.reduced) continue;
		try {
			if (!scene.last || now - scene.last >= 1000 / 24) {
				scene.runtime?.advance(scene.last ? Math.min((now - scene.last) / 1000, 0.1) : 0);
				scene.last = now;
				scene.draw();
			}
		} catch {
			fail(id);
		}
	}
	schedule();
}

function schedule() {
	const visible = [...scenes.values()].some((scene) => scene.active);
	if (visible && clockId === undefined) clockId = self.setTimeout(refreshSky, SKY_INTERVAL);
	else if (!visible && clockId !== undefined) {
		clearTimeout(clockId);
		clockId = undefined;
	}
	const running = [...scenes.values()].some((scene) => scene.active && !scene.reduced);
	if (!running && frameId !== undefined) {
		if (workerRAF) cancelAnimationFrame(frameId);
		else clearTimeout(frameId);
		frameId = undefined;
	} else if (running && frameId === undefined) {
		frameId = workerRAF
			? requestAnimationFrame(frame)
			: self.setTimeout(() => frame(performance.now()), 42);
	}
}

function refreshSky() {
	clockId = undefined;
	for (const [id, scene] of scenes) {
		if (!scene.active) continue;
		try {
			scene.build();
		} catch {
			fail(id);
		}
	}
	requestWeather(Date.now());
	schedule();
}

function requestWeather(time: number) {
	// The weather is the hero's sky's: a page with only the mark on it asks for none.
	if (![...scenes.values()].some((scene) => scene.target === "hero")) return;
	if (fetching || time - requestedAt < WEATHER_INTERVAL) return;
	requestedAt = time;
	fetching = true;
	void fetchLocalWeather(time)
		.then((result) => {
			weather = result;
			for (const [id, scene] of scenes) {
				if (scene.target !== "hero") continue;
				try {
					scene.observation = result.observation;
					// Hidden canvases catch up when they re-enter the viewport.
					scene.updatedAt = 0;
					if (scene.active) scene.build();
					reply({ id, type: "weather", label: result.label });
				} catch {
					fail(id);
				}
			}
			schedule();
		})
		.catch(() => {
			/* Retain the clock-driven sky if either provider is unavailable. */
		})
		.finally(() => {
			fetching = false;
		});
}

self.addEventListener("message", (event: MessageEvent<OrbCommand>) => {
	const message = event.data;
	try {
		if (message.type === "init") {
			const scene = new Scene(message);
			scenes.set(message.id, scene);
			scene.build();
			reply({ id: message.id, type: "ready" });
			if (weather && scene.target === "hero")
				reply({ id: message.id, type: "weather", label: weather.label });
			requestWeather(message.time);
		} else {
			const scene = scenes.get(message.id);
			if (!scene) return;
			if (message.type === "resize") {
				// The observer's first report is of the size the scene was made with.
				const changed =
					scene.canvas.width !== message.width ||
					scene.canvas.height !== message.height ||
					scene.veiled !== message.veiled;
				scene.canvas.width = message.width;
				scene.canvas.height = message.height;
				scene.veiled = message.veiled;
				scene.draw();
				if (changed) scene.reshape();
			} else if (message.type === "active") {
				scene.active = message.active;
				scene.last = 0;
				if (scene.active) {
					const time = Date.now();
					if (time - scene.updatedAt >= SKY_INTERVAL) scene.build();
					requestWeather(time);
				}
			} else if (message.type === "motion") {
				scene.reduced = message.reduced;
				scene.build();
			} else if (message.type === "dispose") {
				scene.dispose();
				scenes.delete(message.id);
			}
		}
	} catch {
		fail(message.id);
	}
	schedule();
});
