// Prints the CHANGELOG.md section for the version in package.json, and fails if there isn't one.
// CI runs this on release PRs, and again to write the notes of the GitHub release.
import { readFileSync } from "node:fs";

const read = (file: string) =>
	readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

const { version } = JSON.parse(read("package.json")) as { version: string };
const section = read("CHANGELOG.md")
	.split(/^## /m)
	.find((part) => part.startsWith(`[${version}] - `));
const notes = section?.split("\n").slice(1).join("\n").trim();

if (!notes) {
	console.error(
		`CHANGELOG.md has no notes for ${version}. Add a "## [${version}] - YYYY-MM-DD" section.`,
	);
	process.exit(1);
}
console.log(notes);
