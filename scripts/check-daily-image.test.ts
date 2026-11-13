import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dailyImageInputs, pushedImageOf, withImage } from "./check-daily-image.ts";

describe("the daily job's image check", () => {
	it("reads what the image is built from out of the Dockerfile itself", () => {
		const inputs = dailyImageInputs(
			readFileSync(new URL("../containers/daily/Dockerfile", import.meta.url), "utf8"),
		);
		expect(inputs).toContain("containers/daily/Dockerfile");
		expect(inputs).toContain("containers/daily/run.sh");
		expect(inputs).toContain("scripts/erase.py");
		expect(inputs).toContain("scripts/compact_rollup.py");
		// A stage's own files are not the context's.
		expect(inputs.some((input) => input.startsWith("/opt/"))).toBe(false);
	});

	it("allows into the build's context every file the Dockerfile copies from it", () => {
		// The allow-list beside the Dockerfile, which a build of it from the repository reads:
		// a file copied and not allowed fails that build, as `dedupe_events.py` once did.
		const allowed = new Set(
			readFileSync(new URL("../containers/daily/Dockerfile.dockerignore", import.meta.url), "utf8")
				.split("\n")
				.filter((line) => line.startsWith("!"))
				.map((line) => line.slice(1).trim()),
		);
		const copied = dailyImageInputs(
			readFileSync(new URL("../containers/daily/Dockerfile", import.meta.url), "utf8"),
		).filter((input) => input !== "containers/daily/Dockerfile");
		expect(copied.filter((input) => !allowed.has(input))).toEqual([]);
	});

	it("takes every source of a COPY, and none from another stage", () => {
		expect(
			dailyImageInputs(
				[
					"FROM base AS build",
					"COPY --from=build /opt/venv /opt/venv",
					"COPY scripts/a.py scripts/b.py /opt/",
					"COPY run.sh /opt/run.sh",
				].join("\n"),
			),
		).toEqual(["containers/daily/Dockerfile", "run.sh", "scripts/a.py", "scripts/b.py"]);
	});

	it("finds a pushed image and its commit, and nothing where the Dockerfile builds it", () => {
		expect(pushedImageOf(`"image": "registry.cloudflare.com/acct/plovent-daily:4c7ff18",`)).toEqual(
			{ image: "registry.cloudflare.com/acct/plovent-daily:4c7ff18", commit: "4c7ff18" },
		);
		expect(pushedImageOf(`"image": "../../containers/daily/Dockerfile",`)).toBeNull();
	});

	it("names a new image on the value line, never in the comments that mention one", () => {
		const config = [
			'  // `"image": "../../containers/daily/Dockerfile"` builds it with Docker.',
			'  "containers": [',
			"    {",
			'      "image": "registry.cloudflare.com/acct/plovent-daily:4c7ff18",',
			"    },",
			"  ],",
		].join("\n");
		const updated = withImage(config, "registry.cloudflare.com/acct/plovent-daily:abc1234");
		expect(updated).toContain('"image": "registry.cloudflare.com/acct/plovent-daily:abc1234",');
		expect(updated).toContain('`"image": "../../containers/daily/Dockerfile"`');
		expect(() => withImage("{}", "x")).toThrow(/found 0/u);
	});
});
