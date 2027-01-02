import { symlinkSync } from "node:fs";
import path from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	git,
	makeWorktrees,
	real,
	type WorktreeFixture,
} from "./helpers/gitRepo";
import {
	callTool,
	closeAllClients,
	connect,
	writeFile,
} from "./helpers/mcpClient";

/**
 * One server, several worktrees of its repository. Every branch has the same
 * files with its own ids in them, so an answer about the wrong one shows.
 */

const pageObject = (
	id: string,
) => `import type { Locator } from "@playwright/test";
import { RootPageObject, RootSelector, Selector } from "playwright-page-object";

@RootSelector("${id}Root")
export class TeamPage extends RootPageObject {
	@Selector("${id}Button")
	accessor ${id}!: Locator;
}
`;
const component = (id: string) => `export function Team() {
	return <main data-testid="${id}Root"><button data-testid="${id}Button" /></main>;
}
`;
const FILES = {
	"e2e/TeamPage.ts": pageObject("main"),
	"src/Team.tsx": component("main"),
};

// Git processes start slowly on a loaded machine.
vi.setConfig({ testTimeout: 60_000 });

interface Setup {
	client: Client;
	main: string;
	/** A worktree by its branch: `inner` lies in the main checkout. */
	trees: Record<"inner" | "outer", string>;
}

let fixture: WorktreeFixture;
beforeAll(() => {
	fixture = makeWorktrees(FILES);
	for (const branch of ["inner", "outer"] as const) {
		writeFile(fixture[branch], "e2e/TeamPage.ts", pageObject(branch));
		writeFile(fixture[branch], "src/Team.tsx", component(branch));
	}
}, 60_000);
afterAll(() => fixture.dispose());

/** A server of its own for each test, over the worktrees they share. */
async function withWorktrees(body: (setup: Setup) => Promise<void>) {
	const { main, inner, outer } = fixture;
	const { client } = await connect(main);
	await body({ client, main, trees: { inner, outer } });
}

describe("a server with several worktrees", () => {
	afterEach(closeAllClients);

	it.each([
		["get_page_object_tree", { class: "TeamPage" }],
		["get_testid_tree", { component: "Team" }],
		["map_coverage", { buckets: ["matched"] }],
	])("%s reads the checkout that `root` names", async (tool, args) => {
		await withWorktrees(async ({ client, main, trees }) => {
			for (const [branch, root] of [["main", main], ...Object.entries(trees)]) {
				const { isError, envelope } = await callTool(client, tool, {
					...args,
					root,
				});
				expect(isError, branch).toBe(false);
				expect(envelope.meta).toMatchObject({ root: real(root), branch });
				expect(envelope.meta?.otherCheckouts).toBeUndefined();
				const answer = JSON.stringify(envelope.data);
				for (const id of ["main", "inner", "outer"]) {
					expect(answer.includes(`${id}Button`), `${branch}: ${id}`).toBe(
						id === branch,
					);
				}
			}
		});
	});

	it("list_page_objects reads it too, and no files of a worktree inside", async () => {
		await withWorktrees(async ({ client, main, trees }) => {
			for (const [branch, root] of Object.entries({ main, ...trees })) {
				const { envelope } = await callTool(client, "list_page_objects", {
					root,
				});
				expect(envelope.meta?.total).toBe(1);
				expect(envelope.meta?.root).toBe(real(root));
				// The list shows the root selector, which differs by branch.
				expect(JSON.stringify(envelope.data)).toContain(`${branch}Root`);
			}
		});
	});

	it("takes the checkout from an absolute file", async () => {
		await withWorktrees(async ({ client, trees }) => {
			const object = await callTool(client, "get_page_object_tree", {
				file: path.join(trees.inner, "e2e", "TeamPage.ts"),
			});
			expect(object.envelope.meta?.branch).toBe("inner");
			expect(String(object.envelope.data)).toContain("innerButton");

			const ui = await callTool(client, "get_testid_tree", {
				file: path.join(trees.outer, "src", "Team.tsx"),
			});
			expect(ui.envelope.meta?.branch).toBe("outer");
			expect(String(ui.envelope.data)).toContain("outerButton");

			const coverage = await callTool(client, "map_coverage", {
				file: path.join(trees.outer, "e2e", "TeamPage.ts"),
				buckets: ["matched"],
			});
			expect(JSON.stringify(coverage.envelope.data)).toContain("outerButton");
		});
	});

	it("pages the reports of two worktrees in turn", async () => {
		await withWorktrees(async ({ client, trees }) => {
			const ids = new Map<string, string>();
			for (const [branch, root] of Object.entries(trees)) {
				const { envelope } = await callTool(client, "map_coverage", { root });
				ids.set(branch, String(envelope.meta?.coverageId));
			}
			// Twice each, alternating: neither may end the other.
			for (const branch of ["inner", "outer", "inner", "outer"]) {
				const { isError, envelope } = await callTool(client, "query_coverage", {
					coverageId: ids.get(branch),
					bucket: "matched",
				});
				expect(isError, branch).toBe(false);
				expect(envelope.meta?.branch).toBe(branch);
				expect(JSON.stringify(envelope.data)).toContain(`${branch}Button`);
			}
		});
	});

	it("names the branch of now when it pages an older report", async () => {
		await withWorktrees(async ({ client, trees }) => {
			const { envelope } = await callTool(client, "map_coverage", {
				root: trees.outer,
			});
			git(trees.outer, "branch", "-m", "outer", "renamed");
			try {
				const page = await callTool(client, "query_coverage", {
					coverageId: envelope.meta?.coverageId,
					bucket: "matched",
				});
				expect(page.isError).toBe(false);
				expect(page.envelope.meta?.branch).toBe("renamed");
			} finally {
				git(trees.outer, "branch", "-m", "renamed", "outer");
			}
		});
	});

	it("says which checkout it read, and that there are others, when nobody chose", async () => {
		await withWorktrees(async ({ client, main }) => {
			// Twice: a subagent on the same connection has not seen the first answer.
			for (let call = 0; call < 2; call += 1) {
				const { envelope } = await callTool(client, "get_page_object_tree", {
					class: "TeamPage",
				});
				expect(envelope.meta).toMatchObject({
					root: real(main),
					branch: "main",
				});
				expect(envelope.meta?.otherCheckouts).toContain("2 other checkouts");
				expect(envelope.meta?.otherCheckouts).toContain("pass root");
			}
		});
	});

	it("says it in an error as well", async () => {
		await withWorktrees(async ({ client, trees }) => {
			const { isError, envelope } = await callTool(
				client,
				"get_page_object_tree",
				{ class: "NoSuchPage", root: trees.outer },
			);
			expect(isError).toBe(true);
			expect(envelope.error).toMatchObject({
				code: "class_not_found",
				root: real(trees.outer),
				branch: "outer",
			});
		});
	});

	it("keeps parallel calls apart, with more checkouts than it holds at once", async () => {
		await withWorktrees(async ({ client, main, trees }) => {
			const roots = Object.entries({ main, ...trees });
			const calls = [...roots, ...roots, ...roots].map(
				async ([branch, root]) => {
					const { envelope } = await callTool(client, "get_page_object_tree", {
						class: "TeamPage",
						root,
					});
					return [branch, String(envelope.data).match(/(\w+)Button/)?.[1]];
				},
			);
			for (const [branch, found] of await Promise.all(calls)) {
				expect(found).toBe(branch);
			}
		});
	});

	it("sees an edit in the worktree on the next call", async () => {
		await withWorktrees(async ({ client, trees }) => {
			const ask = () =>
				callTool(client, "get_page_object_tree", {
					class: "TeamPage",
					root: trees.outer,
				});
			await ask();
			writeFile(trees.outer, "e2e/TeamPage.ts", pageObject("edited"));
			expect(String((await ask()).envelope.data)).toContain("editedButton");
			writeFile(trees.outer, "e2e/TeamPage.ts", pageObject("outer"));
		});
	});

	it.each([
		["get_page_object_tree", "e2e/OnlyOuter.ts"],
		["get_testid_tree", "src/OnlyOuter.tsx"],
		["map_coverage", "e2e/OnlyOuter.ts"],
	])(
		"%s names the checkout that has a file this one lacks",
		async (tool, file) => {
			await withWorktrees(async ({ client, trees }) => {
				writeFile(trees.outer, file, pageObject("only"));
				const { envelope } = await callTool(client, tool, { file });
				expect(envelope.error?.code).toBe("file_not_found");
				expect(envelope.error?.hint).toMatch(/^The file exists in another/);
				expect(envelope.error?.hint).toContain(`${real(trees.outer)} (outer)`);

				const nowhere = await callTool(client, tool, {
					file: "e2e/Nowhere.ts",
				});
				expect(nowhere.envelope.error?.hint).not.toContain("another checkout");
			});
		},
	);

	it("says when nothing is installed in the checkout", async () => {
		await withWorktrees(async ({ client, main, trees }) => {
			// The main checkout around `inner` has an install. It is not inner's.
			writeFile(main, "package.json", "{}");
			writeFile(main, "node_modules/.package-lock.json", "{}");
			writeFile(trees.inner, "package.json", "{}");
			const noteOf = async (root: string) =>
				(await callTool(client, "list_page_objects", { root })).envelope.meta
					?.dependencies;
			expect(await noteOf(trees.inner)).toContain("No dependencies");
			expect(await noteOf(main)).toBeUndefined();
			expect(await noteOf(trees.outer), "declares no packages").toBeUndefined();

			writeFile(trees.inner, "node_modules/.package-lock.json", "{}");
			expect(await noteOf(trees.inner)).toBeUndefined();
		});
	});

	it("reads a path through a link, and a missing file there is missing", async () => {
		await withWorktrees(async ({ client, main }) => {
			const link = path.join(fixture.base, "main-link");
			symlinkSync(main, link, "junction");
			const ask = (file: string) =>
				callTool(client, "get_page_object_tree", {
					file: path.join(link, file),
				});
			expect((await ask("e2e/TeamPage.ts")).isError).toBe(false);
			const missing = await ask("e2e/Missing.ts");
			expect(missing.envelope.error?.code).toBe("file_not_found");
		});
	});

	it("blames the worktree, not the server, for a config the worktree lacks", async () => {
		const { main, outer } = fixture;
		writeFile(main, "tsconfig.e2e.json", "{}");
		const { client } = await connect(main, { tsconfig: "tsconfig.e2e.json" });
		const { envelope } = await callTool(client, "list_page_objects", {
			root: outer,
		});
		expect(envelope.error?.message).toContain("--tsconfig is not a file");
		expect(envelope.error).toMatchObject({
			root: real(outer),
			branch: "outer",
		});
	});

	it("refuses a foreign directory and lists what it can read", async () => {
		await withWorktrees(async ({ client, main, trees }) => {
			const { envelope } = await callTool(client, "list_page_objects", {
				root: path.dirname(main),
			});
			expect(envelope.error?.code).toBe("invalid_input");
			expect(envelope.error?.candidates).toContain(
				`${real(trees.outer)} (outer)`,
			);
			// Where the server is, so that the caller can tell what went wrong.
			expect(envelope.error).toMatchObject({
				root: real(main),
				branch: "main",
			});
		});
	});
});
