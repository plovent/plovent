// Shader compilation, weather parsing, simulation and WebGL stay off the UI thread.
import { compileOrb, OrbRuntime, orbShader, VERTEX_SHADER } from "@orb3d/core/program";
import {
	fetchLocalWeather,
	heroConfig,
	localSky,
	orbConfig,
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
const workerRAF = typeof requestAnimationFrame === "function";

class Scene {
	readonly id: number;
	readonly target: WeatherTarget;
	readonly canvas: OffscreenCanvas;
	readonly gl: WebGL2RenderingContext;
	readonly vao: WebGLVertexArrayObject | null;
	runtime: OrbRuntime | undefined;
	program: WebGLProgram | undefined;
	buffers: {
		buffer: WebGLBuffer;
		binding: number;
		kind: "orb" | "paint";
		start: number;
		length: number;
	}[] = [];
	observation: ReturnType<typeof localSky>;
	active = false;
	reduced: boolean;
	last = 0;
	updatedAt = 0;
	source = "";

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
			failIfMajorPerformanceCaveat: true,
		});
		if (!gl) throw new Error("No worker WebGL");
		this.gl = gl;
		this.vao = gl.createVertexArray();
		gl.bindVertexArray(this.vao);
		this.canvas.addEventListener("webglcontextlost", () => fail(this.id));
	}

	shader(type: number, source: string) {
		const gl = this.gl;
		const shader = gl.createShader(type);
		if (!shader) throw new Error("No shader");
		gl.shaderSource(shader, source);
		gl.compileShader(shader);
		if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
			gl.deleteShader(shader);
			throw new Error("Shader unavailable");
		}
		return shader;
	}

	build() {
		const observation = { ...this.observation, time: Date.now() };
		const config = this.target === "hero" ? heroConfig : orbConfig;
		const data = compileOrb(config(observation, this.reduced));
		const source = orbShader("glsl", data);
		this.updatedAt = observation.time;
		// Clock updates change uniforms, so reuse the GPU program when its shader
		// is unchanged. Weather transitions preserve the simulation's clocks.
		if (this.source === source && this.program && this.runtime) {
			this.runtime.setProgram(data, data.state, true);
			if (this.reduced) this.runtime.settle();
			this.draw();
			return;
		}
		const gl = this.gl;
		const next = gl.createProgram();
		if (!next) throw new Error("No program");
		try {
			const vertex = this.shader(gl.VERTEX_SHADER, VERTEX_SHADER);
			try {
				const fragment = this.shader(gl.FRAGMENT_SHADER, source);
				gl.attachShader(next, vertex);
				gl.attachShader(next, fragment);
				gl.linkProgram(next);
				gl.deleteShader(fragment);
			} finally {
				gl.deleteShader(vertex);
			}
			if (!gl.getProgramParameter(next, gl.LINK_STATUS)) throw new Error("Shader unavailable");
		} catch (error) {
			gl.deleteProgram(next);
			throw error;
		}
		for (const entry of this.buffers) gl.deleteBuffer(entry.buffer);
		if (this.program) gl.deleteProgram(this.program);
		this.program = next;
		this.source = source;
		this.buffers = [];
		this.block("OrbData", 0, "orb", 0);
		// Format 12's second uniform page uses binding 12; paint uses 1–10.
		this.block("OrbDataExtra", 12, "orb", 1024 * 4);
		data.paint?.pages.forEach((_, i) => this.block(`OrbPaint${i}`, i + 1, "paint", i * 1024 * 4));
		if (this.runtime) this.runtime.setProgram(data, data.state, true);
		else this.runtime = new OrbRuntime(data);
		if (this.reduced) this.runtime.settle();
		this.last = 0;
		this.draw();
	}

	block(name: string, binding: number, kind: "orb" | "paint", start: number) {
		const { gl, program } = this;
		if (!program) return;
		const index = gl.getUniformBlockIndex(program, name);
		if (index === gl.INVALID_INDEX) return;
		const buffer = gl.createBuffer();
		if (!buffer) throw new Error("No buffer");
		const bytes = gl.getActiveUniformBlockParameter(
			program,
			index,
			gl.UNIFORM_BLOCK_DATA_SIZE,
		) as number;
		gl.uniformBlockBinding(program, index, binding);
		gl.bindBuffer(gl.UNIFORM_BUFFER, buffer);
		gl.bufferData(gl.UNIFORM_BUFFER, bytes, gl.DYNAMIC_DRAW);
		this.buffers.push({ buffer, binding, kind, start, length: bytes / 4 });
	}

	draw() {
		const { gl, canvas, program, runtime } = this;
		if (!program || !runtime || gl.isContextLost()) return;
		gl.viewport(0, 0, canvas.width, canvas.height);
		gl.useProgram(program);
		const values = runtime.write(canvas.width, canvas.height);
		for (const { buffer, binding, kind, start, length } of this.buffers) {
			gl.bindBuffer(gl.UNIFORM_BUFFER, buffer);
			gl.bindBufferBase(gl.UNIFORM_BUFFER, binding, buffer);
			gl.bufferSubData(
				gl.UNIFORM_BUFFER,
				0,
				(kind === "orb" ? values : runtime.paintData).subarray(start, start + length),
			);
		}
		gl.drawArrays(gl.TRIANGLES, 0, 3);
	}

	dispose() {
		for (const { buffer } of this.buffers) this.gl.deleteBuffer(buffer);
		if (this.program) this.gl.deleteProgram(this.program);
		this.gl.deleteVertexArray(this.vao);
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
	if (fetching || time - requestedAt < WEATHER_INTERVAL) return;
	requestedAt = time;
	fetching = true;
	void fetchLocalWeather(time, fetch, weather?.location)
		.then((result) => {
			weather = result;
			for (const [id, scene] of scenes) {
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
			if (weather) reply({ id: message.id, type: "weather", label: weather.label });
			requestWeather(message.time);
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
