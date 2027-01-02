import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ToolError } from "../../mcp/errors";
import { originFields, type RootTarget, resolveRoot } from "../../mcp/roots";
import {
	git,
	makeWorktrees,
	real,
	type WorktreeFixture,
	withRepository,
} from "./helpers/gitRepo";

const FILES = {
	"app/src/App.tsx": "export const a = 1;\n",
	"app/tsconfig.json": "{}\n",
	"app/playwright.config.ts": "export default {};\n",
};

// Git processes start slowly on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

let shared: WorktreeFixture;
beforeAll(() => {
	shared = makeWorktrees(FILES);
}, 60_000);
afterAll(() => shared.dispose());

/** The shared worktrees, for a test that only reads. */
async function withWorktrees(body: (at: WorktreeFixture) => void) {
	body(shared);
}

/** Worktrees of its own, for a test that deletes files. */
async function withOwnWorktrees(body: (at: WorktreeFixture) => void) {
	const own = makeWorktrees(FILES);
	try {
		body(own);
	} finally {
		own.dispose();
	}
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
				expect(target).toMatchObject({ branch: "main", chosen: false });
				expect(target.others.map((checkout) => checkout.branch).sort()).toEqual(
					["inner", "outer"],
				);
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

	it("moves a flag that names the checkout itself", async () => {
		await withWorktrees(({ main, outer }) => {
			for (const spelled of [main, real(main), `${real(main)}/`]) {
				const { options } = resolveRoot(
					{ projectRoot: main, srcDirs: [spelled] },
					{ root: outer },
				);
				expect(real(options.srcDirs?.[0] ?? ""), spelled).toBe(real(outer));
			}
		});
	});

	it("follows a link that the server was started through", async () => {
		await withWorktrees(({ base, main, outer }) => {
			const link = path.join(base, "app-link");
			symlinkSync(path.join(main, "app"), link, "junction");
			const server = {
				projectRoot: link,
				srcDirs: [path.join(link, "src")],
				tsconfig: path.join(main, "app", "tsconfig.json"),
			};
			expect(resolveRoot(server, {})).toMatchObject({ branch: "main" });
			const app = `${real(outer)}/app`;
			expect(resolveRoot(server, { root: outer }).options).toEqual({
				projectRoot: app,
				srcDirs: [`${app}/src`],
				tsconfig: `${app}/tsconfig.json`,
			});
		});
	});

	it("accepts a source directory that the other branch lacks, but no missing config", async () => {
		await withOwnWorktrees(({ main, outer }) => {
			expect(
				resolveRoot(
					{ projectRoot: main, srcDirs: ["app", "not-there"] },
					{ root: outer },
				).options.srcDirs,
			).toEqual(["app", "not-there"]);

			for (const [flag, file, server] of [
				["--tsconfig", "app/tsconfig.json", { tsconfig: "app/tsconfig.json" }],
				[
					"--playwright-config",
					"app/playwright.config.ts",
					{ playwrightConfig: "app/playwright.config.ts" },
				],
			] as const) {
				rmSync(path.join(outer, file));
				const error = refusal(() =>
					resolveRoot({ projectRoot: main, ...server }, { root: outer }),
				);
				expect(error.message).toContain(`${flag} is not a file`);
				expect(error.message).toContain("(outer)");
				expect(error.origin).toMatchObject({
					root: real(outer),
					branch: "outer",
				});
			}
		});
	});

	it("refuses a checkout without the package of the server", async () => {
		await withOwnWorktrees(({ main, outer }) => {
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

	it("does not take a repository inside the checkout for a part of it", async () => {
		await withOwnWorktrees(({ main }) => {
			const nested = path.join(main, "vendor", "other");
			mkdirSync(nested, { recursive: true });
			git(nested, "init", "-q");
			const error = refusal(() =>
				resolveRoot({ projectRoot: main }, { root: nested }),
			);
			expect(error.message).toContain("not in a checkout of this repository");
			expect(
				resolveRoot({ projectRoot: main }, { root: path.dirname(nested) })
					.branch,
			).toBe("main");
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
				others: [],
			});
			expect(resolveRoot(server, { root: main }).options).toBe(server);
			expect(
				refusal(() => resolveRoot(server, { root: path.dirname(main) }))
					.message,
			).toContain("git does not know");
		});
	});

	it("does not take a package.json above the project for its own", async () => {
		await withRepository(FILES, (base, main) => {
			rmSync(path.join(main, ".git"), { recursive: true, force: true });
			writeFileSync(path.join(base, "package.json"), "{}");
			const note = () =>
				originFields(resolveRoot({ projectRoot: main }, {})).dependencies;
			expect(note()).toBeUndefined();
			writeFileSync(path.join(main, "package.json"), "{}");
			expect(note()).toContain("No dependencies");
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
