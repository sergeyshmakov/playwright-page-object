import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
	LIBRARY_BASE_CLASSES,
	MEMBER_DECORATORS,
	ROOT_DECORATORS,
} from "../../analysis/page-objects/libraryImports";
import {
	getPageObjectTreeInput,
	getTestIdTreeInput,
	mapCoverageInput,
	queryCoverageInput,
} from "../../mcp/schemas";
import { createMcpServer } from "../../mcp/server";

/**
 * The server's `instructions` block and its five tool descriptions are product
 * text: they are resident in every session's context and are the only thing an
 * agent reads before its first call. They are also prose about behaviour
 * defined elsewhere, which is exactly the shape that drifts.
 *
 * It has drifted twice. The `format` default was flipped to `outline` and the
 * instructions went on saying "use the default JSON" for four commits, through
 * three audits. A sentence promising that no response is ever refused for being
 * long outlived the refusal by longer than that.
 *
 * These tests are the cheap half of the fix — the other half is deriving the
 * text from the constant, which `server.ts` now does for the format default and
 * `handles.ts` already did for the handle lifetime. Where a claim cannot be
 * derived, it gets asserted here.
 */

async function withClient<T>(read: (client: Client) => T | Promise<T>) {
	const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
	const server = createMcpServer({ projectRoot: process.cwd() });
	const client = new Client({ name: "vitest", version: "0.0.0" });
	await server.connect(serverEnd);
	await client.connect(clientEnd);
	try {
		return await read(client);
	} finally {
		await client.close();
		await server.close();
	}
}

async function instructions(): Promise<string> {
	return withClient((client) => client.getInstructions() ?? "");
}

/** Tool name to description, for the claims that live in tool text. */
async function tools(): Promise<Map<string, string>> {
	return withClient(async (client) => {
		const listed = await client.listTools();
		return new Map(
			listed.tools.map((tool) => [tool.name, tool.description ?? ""]),
		);
	});
}

describe("server instructions", () => {
	/**
	 * One client cuts the block at about 4,096 characters without saying so. The
	 * budget is half of that, because the text also sits in every context.
	 */
	it("stays well under the length at which clients cut it", async () => {
		expect((await instructions()).length).toBeLessThanOrEqual(2_200);
	});

	/**
	 * Descriptions and schemas together, as a client receives them. They had
	 * grown to 16,600 characters, more than the answers of a typical session.
	 * New text has to replace something or move to the docs.
	 */
	it("keeps the tool list within its budget", async () => {
		const size = await withClient(async (client) => {
			const { tools: listed } = await client.listTools();
			return JSON.stringify(listed).length;
		});
		expect(size).toBeLessThanOrEqual(11_000);
	});

	/** An agent that is not told so reads about another branch and cannot see it. */
	it("says how to read another worktree, on every tool that can", async () => {
		const text = await instructions();
		expect(text).toContain("every git worktree of its repository");
		expect(text).toContain("pass root");
		const withRoot = await withClient(async (client) => {
			const { tools: listed } = await client.listTools();
			return listed
				.filter((tool) => tool.inputSchema.properties?.root !== undefined)
				.map((tool) => tool.name)
				.sort();
		});
		expect(withRoot).toEqual([
			"get_page_object_tree",
			"get_testid_tree",
			"list_page_objects",
			"map_coverage",
		]);
	});

	/** Until a tool is loaded, some clients show a model only this much. */
	it("says when to call, and names every tool, in the first paragraph", async () => {
		const [first] = (await instructions()).split("\n\n");
		expect(first).toContain("before you write or edit");
		for (const name of (await tools()).keys()) {
			expect(first, name).toContain(name);
		}
	});

	it("names the format default the schema actually applies", async () => {
		const text = await instructions();
		const treeDefault = getTestIdTreeInput.parse({}).format;
		const objectDefault = getPageObjectTreeInput.parse({}).format;

		// One sentence covers both tools, so they had better agree.
		expect(objectDefault).toBe(treeDefault);
		expect(text).toContain(`default to format:"${treeDefault}"`);
		// And it must not describe the other one as the default.
		const other = treeDefault === "outline" ? "json" : "outline";
		expect(text).not.toContain(`the default ${other.toUpperCase()}`);
		expect(text).not.toContain(`the default ${other}`);
	});

	/**
	 * Only the two coverage tools trim; the other three still return `too_large`
	 * (`respond.ts`), and the docs document that. An unqualified promise here
	 * told every agent not to plan for an error it can get.
	 */
	it("does not promise that no response is ever refused", async () => {
		const text = await instructions();
		expect(text).not.toMatch(/No response is ever refused/i);
		expect(text).toContain("too_large");
	});

	/**
	 * The scope paragraph exists because an agent that gets `[]` from
	 * `list_page_objects` on an undecorated repository draws one of two
	 * conclusions, and the wrong one is expensive: "this repo has no page
	 * objects, I will write my own" rather than "this server cannot see them".
	 * It also has to survive a decorator being added to the library — the prose
	 * names two families by wildcard, so this checks the wildcards still cover
	 * every decorator that actually makes a class visible.
	 */
	it("says which classes the page-object tools can see", async () => {
		const text = await instructions();
		const listDescription = (await tools()).get("list_page_objects") ?? "";

		// Both texts answer "what is indexed", so both have to stay complete.
		// `ListRootSelector` was missing from each when this test was written.
		for (const where of [text, listDescription]) {
			for (const decorator of [...MEMBER_DECORATORS, ...ROOT_DECORATORS]) {
				const named = where.includes(`@${decorator}`);
				// `SelectorByRole` is covered by `@SelectorBy*`, `RootSelectorByRole`
				// by `@RootSelectorBy*`. A new `@FooSelector` would be covered by
				// neither and fail here, which is the point.
				const prefix = decorator.startsWith("Root") ? "Root" : "";
				const wildcarded =
					/^(Root)?SelectorBy/.test(decorator) &&
					where.includes(`@${prefix}SelectorBy*`);
				expect(named || wildcarded, `${decorator} is not covered`).toBe(true);
			}
		}

		// Absence of an index must not read as absence of page objects.
		expect(text).toMatch(/not that the repository has no page objects/i);
	});

	/**
	 * Decorators are one of four discovery paths, not the boundary.
	 * `discoverPageObjects` also registers a class for extending a library base
	 * class, for a `createFixtures` binding, and for being passed as a factory
	 * argument — so an undecorated class that only extends `PageObject` is
	 * indexed. The first draft of the scope paragraph said "only classes whose
	 * accessors carry selector decorators", which would have told every session
	 * that a whole style of page object is invisible when it is not.
	 */
	it("describes every discovery path, not just decorators", async () => {
		const text = await instructions();
		const listDescription = (await tools()).get("list_page_objects") ?? "";

		for (const where of [text, listDescription]) {
			// The base classes, named individually.
			for (const base of LIBRARY_BASE_CLASSES) {
				expect(where, `${base} is not mentioned`).toContain(base);
			}
			expect(where).toContain("createFixtures");
		}

		// `factoryArg` is the one path that does not reach the list. `runDiscovery`
		// skips a class whose evidence is exactly {factoryArg} unless the internal
		// `includeControls` option is set, and `handleListPageObjects` never sets
		// it — so promising the list covers all four paths overstated it.
		expect(listDescription).toMatch(/NOT listed here/);
		expect(text).toMatch(/left out of list_page_objects/);

		// And the instructions must not re-assert the boundary that was wrong.
		expect(text).not.toMatch(/see only classes whose accessors/i);
	});

	/**
	 * The claim that the other tools work without decorators is only useful if
	 * it names the flag that makes it true of `map_coverage`, and that flag's
	 * default is the whole reason the sentence exists.
	 */
	it("names the flag that makes coverage work without decorators", async () => {
		const text = await instructions();
		expect(mapCoverageInput.parse({}).includeRawLocators).toBe(false);
		expect(text).toContain("includeRawLocators: true");
		expect(text).toContain("get_testid_tree reads JSX/TSX");
	});

	it("describes the composed locator evidence coverage can extract", async () => {
		const text = (await tools()).get("map_coverage") ?? "";

		expect(text).toContain('[<attribute>="id"]');
		expect(text).toContain("discovered page-object classes");
		expect(text).toContain("dynamic fragments are not guessed");
	});

	it("names the machine-readable coverage bucket fields", async () => {
		const text = (await tools()).get("map_coverage") ?? "";

		expect(text).toContain("id (not testId)");
		expect(text).toContain("occurrences[]");
		expect(text).toContain("loc.file");
		expect(text).toContain("conditional/repeated");
		for (const bucket of [
			"matched",
			"uncoveredTestIds",
			"deadSelectors",
			"nonTestIdSelectors",
			"unknownSelectors",
			"unknownTestIds",
		]) {
			expect(text).toContain(bucket);
		}
	});

	it("documents per-call forwarding overrides without rewriting source evidence", async () => {
		const descriptions = await tools();
		const tree = descriptions.get("get_testid_tree") ?? "";
		const coverage = descriptions.get("map_coverage") ?? "";

		expect(getTestIdTreeInput.parse({}).assumeForwarded).toBeUndefined();
		expect(mapCoverageInput.parse({}).assumeForwarded).toBeUndefined();
		expect(tree).toContain("assumeForwarded overrides the server default");
		expect(tree).toContain('reach: "component-prop"');
		expect(coverage).toContain("including false");
		expect(coverage).toContain("every affected ID carries assumed: true");
		expect(coverage).toContain('forwarding: "assumed"');
	});

	/**
	 * What a shorter text must not lose: the limits of an answer. Without them an
	 * agent writes a helper that a base class already has, takes a tree without
	 * its child components for a complete one, or deletes a working selector.
	 */
	it("keeps the limits of an answer in the tool texts", async () => {
		const descriptions = await tools();
		expect(descriptions.get("get_page_object_tree")).toContain(
			"by the class or by its base classes in the project",
		);
		expect(descriptions.get("get_testid_tree")).toContain(
			"unless followComponents is false",
		);
		expect(descriptions.get("map_coverage")).toContain("scopeIncomplete");
	});

	/** In words, because some clients show a model only the type. */
	it("states the default format of both tree tools", async () => {
		const formats = await withClient(async (client) => {
			const { tools: listed } = await client.listTools();
			return listed.flatMap((tool) => {
				const format = tool.inputSchema.properties?.format as
					| { description?: string; default?: string }
					| undefined;
				return format ? [format] : [];
			});
		});
		expect(formats).toHaveLength(2);
		for (const format of formats) {
			expect(format.description).toContain(`"${format.default}" by default`);
		}
	});

	it("quotes limits from the schemas rather than restating them", async () => {
		const text = await instructions();
		// The paging walk it describes has to be the one the schema allows.
		expect(mapCoverageInput.parse({}).limit).toBe(
			queryCoverageInput.parse({ coverageId: "x", bucket: "matched" }).limit,
		);
		expect(text).toContain("meta.nextOffset");
	});
});
