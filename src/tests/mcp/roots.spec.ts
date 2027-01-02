import { rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ToolError } from "../../mcp/errors";
import { type RootTarget, resolveRoot } from "../../mcp/roots";
import { git, real, withRepository } from "./helpers/gitRepo";

const FILES = {
	"app/src/App.tsx": "export const a = 1;\n",
	"app/tsconfig.json": "{}\n",
	"app/playwright.config.ts": "export default {};\n",
};

// Git processes start slowly on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

/** A repository with one worktree inside the main checkout and one beside it. */
function withWorktrees(
	body: (at: { main: string; inner: string; outer: string }) => void,
) {
	return withRepository(FILES, (base, main) => {
		const inner = path.join(main, ".worktrees", "inner");
		const outer = path.join(base, "outer");
		git(main, "worktree", "add", "-q", "-b", "inner", inner);
		git(main, "worktree", "add", "-q", "-b", "outer", outer);
		body({ main, inner, outer });
	});
}

function refusal(run: () => RootTarget): ToolError {
	try {
		run();
	} catch (thrown) {
		expect(thrown).toBeInstanceOf(ToolError);
		return thrown as ToolError;
	}
	throw new Error("expected a refusal");
}

describe("resolveRoot", () => {
	it("stays at the server's checkout, and says that there are others", async () => {
		await withWorktrees(({ main }) => {
			const server = { projectRoot: main };
			for (const args of [{}, { file: "app/src/App.tsx" }]) {
				const target = resolveRoot(server, args);
				expect(target.options).toBe(server);
				expect(target).toMatchObject({
					branch: "main",
					chosen: false,
					others: 2,
				});
			}
		});
	});

	it("goes where `root` points, or where an absolute `file` lies", async () => {
		await withWorktrees(({ main, inner, outer }) => {
			const server = { projectRoot: main };
			for (const [args, root, branch] of [
				[{ root: inner }, inner, "inner"],
				[{ root: path.join(outer, "app", "src") }, outer, "outer"],
				[{ file: path.join(inner, "app/src/App.tsx") }, inner, "inner"],
				[{ root: outer, file: "app/src/App.tsx" }, outer, "outer"],
				[{ root: main }, main, "main"],
			] as const) {
				const target = resolveRoot(server, args);
				expect(real(target.options.projectRoot), branch).toBe(real(root));
				expect(target).toMatchObject({ branch, chosen: true });
			}
		});
	});

	it("works from a server that was itself started in a worktree", async () => {
		await withWorktrees(({ main, inner, outer }) => {
			for (const [root, branch] of [
				[main, "main"],
				[outer, "outer"],
			]) {
				expect(resolveRoot({ projectRoot: inner }, { root }).branch).toBe(
					branch,
				);
			}
		});
	});

	it("keeps the package and the flags of the server", async () => {
		await withWorktrees(({ main, outer }) => {
			const { options, root } = resolveRoot(
				{
					projectRoot: path.join(main, "app"),
					tsconfig: path.join(main, "app", "tsconfig.json"),
					playwrightConfig: "playwright.config.ts",
					srcDirs: [
						"src",
						path.join(main, "app", "src"),
						`!${path.join(main, "app", "src", "generated")}`,
					],
					attribute: "data-qa",
				},
				{ root: outer },
			);
			const app = `${real(outer)}/app`;
			expect(root).toBe(app);
			expect(options).toEqual({
				projectRoot: app,
				tsconfig: `${app}/tsconfig.json`,
				playwrightConfig: "playwright.config.ts",
				srcDirs: ["src", `${app}/src`, `!${app}/src/generated`],
				attribute: "data-qa",
			});
		});
	});

	it("accepts a source directory that the other branch lacks, but no missing config", async () => {
		await withWorktrees(({ main, outer }) => {
			expect(
				resolveRoot(
					{ projectRoot: main, srcDirs: ["app", "not-there"] },
					{ root: outer },
				).options.srcDirs,
			).toEqual(["app", "not-there"]);

			rmSync(path.join(outer, "app", "tsconfig.json"));
			const error = refusal(() =>
				resolveRoot(
					{ projectRoot: main, tsconfig: "app/tsconfig.json" },
					{ root: outer },
				),
			);
			expect(error.message).toContain("--tsconfig is not a file");
			expect(error.message).toContain("(outer)");
		});
	});

	it("refuses a checkout without the package of the server", async () => {
		await withWorktrees(({ main, outer }) => {
			rmSync(path.join(outer, "app"), { recursive: true });
			const error = refusal(() =>
				resolveRoot({ projectRoot: path.join(main, "app") }, { root: outer }),
			);
			expect(error.message).toContain('has no "app"');
		});
	});

	it("refuses a directory of another repository, and lists the checkouts", async () => {
		await withWorktrees(({ main, inner }) => {
			for (const root of [path.parse(main).root, "app", "../outer"]) {
				const error = refusal(() =>
					resolveRoot({ projectRoot: main }, { root }),
				);
				expect(error.code).toBe("invalid_input");
				expect(error.candidates).toHaveLength(3);
				expect(error.candidates).toContain(`${real(inner)} (inner)`);
			}
		});
	});

	it("refuses a `root` and a `file` that contradict each other", async () => {
		await withWorktrees(({ main, inner, outer }) => {
			const error = refusal(() =>
				resolveRoot(
					{ projectRoot: main },
					{ root: outer, file: path.join(inner, "app/src/App.tsx") },
				),
			);
			expect(error.message).toContain("(outer)");
			expect(error.message).toContain("(inner)");
		});
	});

	it("needs no git for the server's own directory", async () => {
		await withRepository(FILES, (_base, main) => {
			rmSync(path.join(main, ".git"), { recursive: true, force: true });
			const server = { projectRoot: main };
			expect(resolveRoot(server, {})).toMatchObject({
				branch: null,
				others: 0,
			});
			expect(resolveRoot(server, { root: main }).options).toBe(server);
			expect(
				refusal(() => resolveRoot(server, { root: path.dirname(main) }))
					.message,
			).toContain("git does not know");
		});
	});

	it.runIf(process.platform === "win32")(
		"reads a path as Git Bash prints it",
		async () => {
			await withWorktrees(({ main, outer }) => {
				const shell = real(outer).replace(
					/^([A-Za-z]):/,
					(_all, drive: string) => `/${drive.toLowerCase()}`,
				);
				expect(resolveRoot({ projectRoot: main }, { root: shell }).branch).toBe(
					"outer",
				);
			});
		},
	);
});
