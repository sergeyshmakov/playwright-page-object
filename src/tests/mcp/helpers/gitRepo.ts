import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import { writeFile } from "./mcpClient";

/**
 * Real repositories with real worktrees, because the module under test reads the
 * files that git itself writes.
 */

/**
 * The environment without git's own variables. The suite runs inside a commit
 * hook, where `GIT_DIR` and `GIT_INDEX_FILE` point at this repository, and a
 * command started here would work on it instead of on the fixture.
 */
function cleanEnv(): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
	);
}

export function git(cwd: string, ...args: string[]): string {
	return execFileSync(
		"git",
		[
			"-c",
			"user.name=fixture",
			"-c",
			"user.email=fixture@example.com",
			"-c",
			"init.defaultBranch=main",
			"-c",
			"protocol.file.allow=always",
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{ cwd, env: cleanEnv(), encoding: "utf8", stdio: "pipe" },
	).trim();
}

/** As the code under test spells a path: real, posix. */
export function real(input: string): string {
	return realpathSync.native(input).replaceAll("\\", "/");
}

/**
 * Committed repositories by content, made once and copied for each test.
 *
 * Starting git three times per test took most of the time of these suites, and
 * on a loaded Windows machine it ran them into the timeout.
 */
const templates = new Map<string, string>();

function templateOf(files: Record<string, string>): string {
	const key = JSON.stringify(files);
	let template = templates.get(key);
	if (template === undefined) {
		template = mkdtempSync(path.join(tmpdir(), "ppo-git-template-"));
		for (const [rel, contents] of Object.entries(files)) {
			writeFile(template, rel, contents);
		}
		git(template, "init", "-q");
		git(template, "add", "-A");
		git(template, "commit", "-qm", "first");
		templates.set(key, template);
	}
	return template;
}

afterAll(() => {
	for (const template of templates.values()) {
		rmSync(template, { recursive: true, force: true });
	}
	templates.clear();
});

/**
 * Runs `body` in a throwaway directory that holds a committed repository at
 * `main/`. Worktrees go next to it or inside it, as the test needs.
 */
export async function withRepository<T>(
	files: Record<string, string>,
	body: (base: string, main: string) => Promise<T> | T,
): Promise<T> {
	const base = mkdtempSync(path.join(tmpdir(), "ppo-git-"));
	const main = path.join(base, "main");
	try {
		cpSync(templateOf(files), main, { recursive: true });
		return await body(base, main);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}
