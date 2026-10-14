/*
 * The repository's LICENSE and NOTICE in a package while it is packed: `copy`
 * in its `prepack`, `remove` in its `postpack`, run in the package's
 * directory. A packed package carries both, as Apache-2.0 asks, and NOTICE
 * carries the MIT notices of the code ported into it, which its built files
 * no longer show: a bundle drops the ported files' headers. The copies are
 * gitignored, so a pack that stops halfway leaves nothing to commit.
 */

import { copyFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = ["LICENSE", "NOTICE"];
const action = process.argv[2];

for (const file of files) {
	const target = path.join(process.cwd(), file);
	if (action === "copy") copyFileSync(path.join(repository, file), target);
	else if (action === "remove") rmSync(target, { force: true });
	else throw new Error(`package-notices: say "copy" or "remove", not ${JSON.stringify(action)}`);
}
