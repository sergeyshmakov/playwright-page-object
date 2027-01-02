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

/** Runs git and returns its output as it is. */
export function gitOutput(cwd: string, ...args: string[]): string {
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
	);
}

/** Runs git and returns its output without the spaces around it. */
export function git(cwd: string, ...args: string[]): string {
	return gitOutput(cwd, ...args).trim();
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
 * A throwaway directory that holds a committed repository at `main/`.
 * Worktrees go next to it or inside it, as the test needs.
 */
export interface Fixture {
	base: string;
	main: string;
	dispose: () => void;
}

export function makeRepository(files: Record<string, string>): Fixture {
	const base = mkdtempSync(path.join(tmpdir(), "ppo-git-"));
	const main = path.join(base, "main");
	cpSync(templateOf(files), main, { recursive: true });
	return {
		base,
		main,
		dispose: () => rmSync(base, { recursive: true, force: true }),
	};
}

/** Runs `body` on a repository of its own, for a test that changes it. */
export async function withRepository<T>(
	files: Record<string, string>,
	body: (base: string, main: string) => Promise<T> | T,
): Promise<T> {
	const { base, main, dispose } = makeRepository(files);
	try {
		return await body(base, main);
	} finally {
		dispose();
	}
}

export interface WorktreeFixture extends Fixture {
	/** A worktree on the branch `inner`, inside the main checkout. */
	inner: string;
	/** A worktree on the branch `outer`, beside the main checkout. */
	outer: string;
}

/**
 * A repository with two worktrees. Share one between the tests that only read:
 * every `git worktree add` starts a process.
 */
export function makeWorktrees(files: Record<string, string>): WorktreeFixture {
	const fixture = makeRepository(files);
	const inner = path.join(fixture.main, ".worktrees", "inner");
	const outer = path.join(fixture.base, "outer");
	git(fixture.main, "worktree", "add", "-q", "-b", "inner", inner);
	git(fixture.main, "worktree", "add", "-q", "-b", "outer", outer);
	return { ...fixture, inner, outer };
}
