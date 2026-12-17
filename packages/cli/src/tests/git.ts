/** git in a test's own repository, with an author and nothing of the machine's own settings. */

import { execFileSync } from "node:child_process";

export function git(dir: string, ...args: string[]): string {
	return execFileSync(
		"git",
		[
			"-c",
			"user.email=builds@example.com",
			"-c",
			"user.name=Builds",
			"-c",
			"commit.gpgsign=false",
			"-c",
			"init.defaultBranch=main",
			...args,
		],
		{ cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}
