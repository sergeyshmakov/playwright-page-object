import { afterEach, describe, expect, it } from "vitest";
import { getPageObjectTreeInput } from "../../mcp/schemas";
import {
	callTool,
	closeAllClients,
	connect,
	exampleRoot,
} from "./helpers/mcpClient";

/**
 * A parameter the tool does not have used to be dropped without a word. The
 * call then answered a question nobody asked: `map_coverage {testId}` returned
 * the whole-project report, and `get_page_object_tree {className}` asked for a
 * `class` its caller believed it had sent.
 */
describe("unknown parameters", () => {
	afterEach(closeAllClients);

	const rejected = async (tool: string, args: Record<string, unknown>) => {
		const { client } = await connect(exampleRoot);
		const { isError, envelope } = await callTool(client, tool, args);
		expect(isError).toBe(true);
		expect(envelope.error?.code).toBe("invalid_input");
		return envelope.error?.message ?? "";
	};

	it.each([
		["get_page_object_tree", "className", "class"],
		["get_page_object_tree", "name", "class"],
		["get_page_object_tree", "filePath", "file"],
		["get_page_object_tree", "maxDepth", "depth"],
		["get_testid_tree", "name", "component"],
		["get_testid_tree", "testID", "testId"],
		["get_testid_tree", "id", "testId"],
		["list_page_objects", "query", "filter"],
		["map_coverage", "bucket", "buckets"],
		["query_coverage", "buckets", "bucket"],
	])("%s names the parameter meant by `%s`", async (tool, sent, meant) => {
		const message = await rejected(tool, { [sent]: "x" });
		expect(message).toContain(
			`Unknown parameter \`${sent}\`. Did you mean \`${meant}\`?`,
		);
	});

	it("names the tool that does take a parameter this one lacks", async () => {
		const message = await rejected("map_coverage", { testId: "Save" });
		expect(message).toContain(
			"Unknown parameter `testId`. get_testid_tree takes it.",
		);
		expect(message).not.toContain("Did you mean");
	});

	it("lists what the tool takes, and reports every unknown name", async () => {
		const message = await rejected("get_page_object_tree", {
			class: "CheckoutPage",
			className: "CheckoutPage",
			colour: "red",
		});
		expect(message).toContain("`className`");
		expect(message).toContain("Unknown parameter `colour`.");
		expect(message).toContain(
			"This tool takes: class, file, depth, includeMethods, format, root.",
		);
	});

	/**
	 * Names every object inherits, so a plain lookup finds something for them.
	 * Asked of the schema itself, because a client drops `__proto__` on the way.
	 */
	it.each(["constructor", "__proto__", "hasOwnProperty"])(
		"refuses `%s` like any other unknown name",
		(sent) => {
			const { error } = getPageObjectTreeInput.safeParse(
				JSON.parse(`{"class":"CheckoutPage","${sent}":"x"}`),
			);
			expect(error?.issues[0]?.message).toContain(
				`Unknown parameter \`${sent}\`.`,
			);
		},
	);

	it("says so in the schema as well", async () => {
		const { client } = await connect(exampleRoot);
		const { tools } = await client.listTools();
		for (const tool of tools) {
			expect(tool.inputSchema, tool.name).toMatchObject({
				additionalProperties: false,
			});
		}
	});
});
