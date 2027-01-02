import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	below,
	checkoutOf,
	parseGitConfig,
	readRepository,
	under,
} from "../../mcp/checkouts";
import { git, gitOutput, real, withRepository } from "./helpers/gitRepo";

const FILES = { "app/src/App.tsx": "export const a = 1;\n" };

// Git processes start slowly on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

describe("readRepository", () => {
	it("finds worktrees inside the main checkout and beside it", async () => {
		await withRepository(FILES, (base, main) => {
			const inner = path.join(main, ".worktrees", "inner");
			const outer = path.join(base, "elsewhere", "outer");
			git(main, "worktree", "add", "-q", "-b", "feature/inner", inner);
			git(main, "worktree", "add", "-q", "-b", "outer", outer);

			const expected = [
				{ root: real(main), branch: "main" },
				{ root: real(inner), branch: "feature/inner" },
				{ root: real(outer), branch: "outer" },
			];
			// The same list from every checkout, and from a directory inside one.
			for (const [from, current] of [
				[main, 0],
				[path.join(main, "app", "src"), 0],
				[inner, 1],
				[path.join(outer, "app"), 2],
			] as const) {
				const repository = readRepository(from);
				expect(repository?.current, from).toEqual(expected[current]);
				expect(
					[...(repository?.checkouts ?? [])].sort((a, b) =>
						String(a.branch).localeCompare(String(b.branch)),
					),
				).toEqual(
					[...expected].sort((a, b) => a.branch.localeCompare(b.branch)),
				);
			}
		});
	});

	it("names the commit when no branch is checked out", async () => {
		await withRepository(FILES, (_base, main) => {
			const commit = git(main, "rev-parse", "HEAD");
			git(main, "checkout", "-q", "--detach");
			expect(readRepository(main)?.current.branch).toBe(commit.slice(0, 7));
		});
	});

	it("names no branch when git keeps it in another format", async () => {
		await withRepository(FILES, (_base, main) => {
			// What `git init --ref-format=reftable` writes, for a git that lacks it.
			writeFileSync(
				path.join(main, ".git", "HEAD"),
				"ref: refs/heads/.invalid\n",
			);
			expect(readRepository(main)?.current.branch).toBeNull();
		});
	});

	it("leaves out a worktree whose directory is gone", async () => {
		await withRepository(FILES, (base, main) => {
			const gone = path.join(base, "gone");
			git(main, "worktree", "add", "-q", "-b", "gone", gone);
			rmSync(gone, { recursive: true, force: true });
			expect(readRepository(main)?.checkouts).toHaveLength(1);
		});
	});

	it("reads relative worktree links", async () => {
		await withRepository(FILES, (base, main) => {
			const linked = path.join(base, "linked");
			git(main, "worktree", "add", "-q", "-b", "linked", linked);
			// What `worktree.useRelativePaths` writes, for a git that lacks it.
			const entry = path.join(main, ".git", "worktrees", "linked");
			writeFileSync(
				path.join(entry, "gitdir"),
				`${path.relative(entry, path.join(linked, ".git"))}\n`,
			);
			// Git hides this file on Windows, and a hidden file cannot be overwritten.
			rmSync(path.join(linked, ".git"));
			writeFileSync(
				path.join(linked, ".git"),
				`gitdir: ${path.relative(linked, entry)}\n`,
			);
			expect(readRepository(linked)?.current.root).toBe(real(linked));
			expect(readRepository(main)?.checkouts).toHaveLength(2);
		});
	});

	it("lists the worktrees of a bare repository, which has no main checkout", async () => {
		await withRepository(FILES, (base, main) => {
			const bare = path.join(base, "bare.git");
			git(base, "clone", "-q", "--bare", main, bare);
			const tree = path.join(base, "tree");
			git(bare, "worktree", "add", "-q", tree, "main");
			expect(readRepository(tree)?.checkouts).toEqual([
				{ root: real(tree), branch: "main" },
			]);
		});
	});

	it("takes a submodule for a repository of its own", async () => {
		await withRepository(FILES, (base, main) => {
			const host = path.join(base, "host");
			mkdirSync(host);
			git(host, "init", "-q");
			git(host, "submodule", "--quiet", "add", main, "vendor");
			const repository = readRepository(path.join(host, "vendor"));
			expect(repository?.checkouts).toHaveLength(1);
			expect(repository?.current.root).toBe(real(path.join(host, "vendor")));
		});
	});

	it("finds the submodule itself from one of its worktrees", async () => {
		await withRepository(FILES, (base, main) => {
			const host = path.join(base, "host");
			mkdirSync(host);
			git(host, "init", "-q");
			git(host, "submodule", "--quiet", "add", main, "vendor");
			const vendor = path.join(host, "vendor");
			const tree = path.join(base, "vendor-tree");
			git(vendor, "worktree", "add", "-q", "-b", "tree", tree);
			const roots = (from: string) =>
				readRepository(from)
					?.checkouts.map((checkout) => checkout.root)
					.sort();
			expect(roots(tree)).toEqual([real(vendor), real(tree)].sort());
			expect(roots(vendor)).toEqual(roots(tree));

			// The second file wins over the first, and only where git reads it.
			const shared = path.join(host, ".git", "modules", "vendor");
			const elsewhere = path.join(base, "elsewhere");
			mkdirSync(elsewhere);
			writeFileSync(
				path.join(shared, "config.worktree"),
				`[other]\n\tworktree = /nowhere\n[core]\n\tworktree = ${real(elsewhere)}\n`,
			);
			expect(roots(tree)).toContain(real(vendor));
			git(vendor, "config", "extensions.worktreeConfig", "true");
			expect(roots(tree)).toEqual([real(elsewhere), real(tree)].sort());
		});
	});

	it("is null where git knows nothing", () => {
		expect(readRepository(path.parse(process.cwd()).root)).toBeNull();
	});
});

describe("parseGitConfig", () => {
	/** Git is the authority, so each case is read by both. */
	it("reads values the way git does", async () => {
		const cases: Array<[key: string, text: string]> = [
			["core.worktree", "[core]\n\tworktree = ../../../vendor\n"],
			["core.worktree", "[core]\n\tworktree = a b  # a comment\n"],
			["core.worktree", '[core]\nworktree = "C:\\\\a b\\\\c" ; a comment\n'],
			["core.worktree", '[core]\nworktree = " a;b#c "d  \n'],
			["core.worktree", '[core]\nworktree = a\\"b\\tc\n'],
			["core.worktree", "[core]\nworktree = one\\\ntwo\n"],
			["core.worktree", "[core]\nworktree = first\nworktree = second\n"],
			["core.worktree", '[core]\nworktree = a\n[core "x"]\nworktree = b\n'],
			["core.worktree", "[CORE] WorkTree = inline\n"],
			["core.worktree", "[core]\n; worktree = no\nworktree=yes\r\n"],
		];
		await withRepository(FILES, (base) => {
			cases.forEach(([key, text], index) => {
				const file = path.join(base, `case${index}`);
				writeFileSync(file, text);
				const answer = gitOutput(
					base,
					"config",
					"--file",
					file,
					"--null",
					"--get",
					key,
				);
				expect(`${parseGitConfig(text).get(key)}\0`, text).toBe(answer);
			});
		});
	});

	it("takes a key without a value for true", () => {
		for (const text of ["[core]\n\tbare\n", "[core] bare # yes\n"]) {
			expect(parseGitConfig(text).get("core.bare"), text).toBe("true");
		}
	});
});

describe("below and under", () => {
	it.each([
		["/repo", "/repo/app/src", "/app/src"],
		["/repo", "/repo", ""],
		["/", "/app", "/app"],
		["/", "/", ""],
		["C:/", "C:/app", "/app"],
	])("below %s, %s leaves %s", (outer, inner, rest) => {
		expect(below(outer, inner)).toBe(rest);
		expect(under(outer, rest)).toBe(inner);
	});

	it("moves between a repository at the top of a drive and one below it", () => {
		expect(under("/work/tree", below("/", "/src"))).toBe("/work/tree/src");
		expect(under("/", below("/work/tree", "/work/tree/src"))).toBe("/src");
	});
});

describe("checkoutOf", () => {
	it("prefers the deepest checkout, and accepts a path that does not exist", async () => {
		await withRepository(FILES, (base, main) => {
			const inner = path.join(main, ".worktrees", "inner");
			git(main, "worktree", "add", "-q", "-b", "inner", inner);
			const checkouts = readRepository(main)?.checkouts ?? [];
			const at = (target: string) => checkoutOf(checkouts, target)?.branch;

			expect(at(path.join(main, "app", "src", "App.tsx"))).toBe("main");
			expect(at(path.join(inner, "app", "src", "App.tsx"))).toBe("inner");
			expect(at(path.join(inner, "app", "New.tsx"))).toBe("inner");
			expect(at(path.join(base, "other"))).toBeUndefined();
			// A sibling that merely starts with the same letters.
			expect(at(`${main}-copy`)).toBeUndefined();
		});
	});
});
