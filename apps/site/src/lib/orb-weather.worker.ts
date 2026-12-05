// Shader compilation, weather parsing, simulation and WebGL stay off the UI thread.
import { isSoftwareRenderer } from "@orb3d/core";
import { compileOrb, OrbRuntime } from "@orb3d/core/program";
import { OrbGL } from "@orb3d/core/renderer";
import {
	fetchLocalWeather,
	heroConfig,
	localSky,
	orbConfig,
	overridden,
	sunPath,
	type OrbCommand,
	type OrbReply,
	type WeatherTarget,
} from "./orb-weather.ts";
import type { ObservedSky, SkyOverride } from "./sky.ts";

// DedicatedWorker messages have no targetOrigin.
// oxlint-disable-next-line unicorn/require-post-message-target-origin
const reply = (message: OrbReply) => self.postMessage(message);
const scenes = new Map<number, Scene>();
let weather: Awaited<ReturnType<typeof fetchLocalWeather>> | undefined;
let requestedAt = 0;
let fetching = false;
let frameId: number | undefined;
let clockId: number | undefined;
/** What a visitor set the sky to (the sky controls), over every scene's observation. */
let override: SkyOverride | null = null;
let skyId: number | undefined;
/** A dragged dial sends more than the sky is rebuilt: once in this many ms. */
const SKY_SETTLE = 40;
const SKY_INTERVAL = 60_000;
const WEATHER_INTERVAL = 15 * 60_000;
const workerRAF = typeof requestAnimationFrame === "function";

class Scene {
	readonly id: number;
	readonly target: WeatherTarget;
	readonly canvas: OffscreenCanvas;
	readonly gl: WebGL2RenderingContext;
	/** orb3d's drawing on this context: the shader, its uniform blocks and their uploads. */
	readonly orb: OrbGL;
	runtime: OrbRuntime | undefined;
	observation: ReturnType<typeof localSky>;
	active = false;
	reduced: boolean;
	last = 0;
	updatedAt = 0;

	constructor(message: Extract<OrbCommand, { type: "init" }>) {
		this.id = message.id;
		this.target = message.target;
		this.canvas = message.canvas;
		this.canvas.width = message.width;
		this.canvas.height = message.height;
		this.reduced = message.reduced;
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
		const now = Date.now();
		const observation = overridden(this.observation, override, now);
		const config = this.target === "hero" ? heroConfig : orbConfig;
		const data = compileOrb(config(observation, this.reduced));
		this.updatedAt = now;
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

	dispose() {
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

const seen = ({ cloudCover, rainRate, snowRate, windSpeed, thunder }: ObservedSky) => ({
	cloudCover,
	rainRate,
	snowRate,
	windSpeed,
	thunder,
});

/** Every scene again, under the sky a visitor set: the ones on screen now, the rest as they return. */
function applySky() {
	skyId = undefined;
	for (const [id, scene] of scenes) {
		scene.updatedAt = 0;
		if (!scene.active) continue;
		try {
			scene.build();
		} catch {
			fail(id);
		}
	}
	schedule();
}

function requestWeather(time: number) {
	if (fetching || time - requestedAt < WEATHER_INTERVAL) return;
	requestedAt = time;
	fetching = true;
	void fetchLocalWeather(time)
		.then((result) => {
			weather = result;
			for (const [id, scene] of scenes) {
				try {
					scene.observation = result.observation;
					// Hidden canvases catch up when they re-enter the viewport.
					scene.updatedAt = 0;
					if (scene.active) scene.build();
					reply({
						id,
						type: "weather",
						label: result.label,
						observed: seen(result.observation),
						sun: sunPath(result.observation, Date.now()),
					});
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
			reply({ id: message.id, type: "ready", sun: sunPath(scene.observation, message.time) });
			if (weather)
				reply({
					id: message.id,
					type: "weather",
					label: weather.label,
					observed: seen(weather.observation),
					sun: sunPath(weather.observation, message.time),
				});
			requestWeather(message.time);
		} else if (message.type === "sky") {
			override = message.sky;
			skyId ??= self.setTimeout(applySky, SKY_SETTLE);
		} else {
			const scene = scenes.get(message.id);
			if (!scene) return;
			if (message.type === "resize") {
				scene.canvas.width = message.width;
				scene.canvas.height = message.height;
				scene.draw();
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
