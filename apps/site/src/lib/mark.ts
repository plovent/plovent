/**
 * Plovent's mark: an orange orb of cloud, turning slowly round a bright core, inside orb3d's
 * glass. It is the wordmark's o, the tab's icon, and stands large in the hero; the picture of it
 * (public/mark.png and mark-512.webp, `pnpm mark`) is this at its first frame.
 *
 * The cloud is a shader of ours, drawn where orb3d draws an orb's contents: noise wound round a
 * point a little up and left of the middle, more the further out, so it draws into arms as it
 * turns; a glow at that point, and shadow gathered toward the rim, so the ball has a hot middle
 * and a depth to it. Nothing in it is the weather: the sky is the hero's.
 */
export const MARK_SHADER = /* glsl */ `
const vec3 MARK_ORANGE = vec3(1.0, 0.37, 0.12);
const vec3 MARK_EMBER = vec3(0.74, 0.18, 0.03);
const vec3 MARK_AMBER = vec3(1.0, 0.64, 0.23);
const vec3 MARK_CREAM = vec3(1.0, 0.96, 0.9);
const vec3 MARK_WINE = vec3(0.42, 0.06, 0.05);

vec4 contents(vec2 p, float time, float level, vec4 knobs, vec3 color1, vec3 color2) {
  // Six seconds in, where the arms have formed: the picture is the first frame.
  float t = time + 6.0;
  vec2 centre = vec2(-0.12, 0.1);
  float r = length(p - centre);
  vec2 q = rotate2(p - centre, r * 2.1 - t * 0.1);
  float n = fbm(q * 2.3 + vec2(t * 0.04, 0.0), 5);
  float v = clamp(n * 1.05 + exp(-r * r * 3.2) * 0.9 - 0.42, 0.0, 1.0);
  vec3 c = mix(MARK_EMBER * 0.85, MARK_ORANGE, smoothstep(0.08, 0.45, v));
  c = mix(c, MARK_AMBER, smoothstep(0.42, 0.72, v));
  c = mix(c, MARK_CREAM, smoothstep(0.72, 1.0, v));
  c = mix(c, MARK_WINE, smoothstep(0.35, 1.05, length(p)) * (1.0 - v) * 0.75);
  return vec4(c, 1.0);
}
`;

/** How far across the hero the mark stands, and its sun's glow behind it (lib/orb-weather.ts's heroConfig). */
export const MARK_ACROSS = 0.78;

/** The mark as an orb3d config: the glass filling its box, with nothing round it and no weather on it. */
export function markOrb() {
	return {
		size: 1,
		background: "transparent",
		speed: 1,
		contents: {
			type: "shader" as const,
			code: MARK_SHADER,
			knobs: [0, 0, 0, 0] as [number, number, number, number],
			color1: "#ff5e1f",
			color2: "#fff5e6",
		},
		weather: {
			rain: { enabled: false },
			snow: { enabled: false },
			fog: { enabled: false },
			sunny: { enabled: false },
		},
		// The sphere fills its box exactly; a halo or a shadow would shrink the o.
		halo: { amount: 0 },
		shadow: { amount: 0 },
		states: { idle: {} },
	};
}
