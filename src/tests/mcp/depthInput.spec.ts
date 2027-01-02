import { afterEach, describe, expect, it } from "vitest";
import { lowerDepthAdvice } from "../../mcp/present/hints";
import {
	callTool,
	closeAllClients,
	connect,
	exampleRoot,
} from "./helpers/mcpClient";

describe("the depth parameter", () => {
	afterEach(closeAllClients);

	it.each([
		["get_page_object_tree", { class: "CheckoutPage" }],
		["get_testid_tree", { component: "CheckoutPage" }],
	])("%s reads 0 as 1", async (tool, target) => {
		// Two servers: one of them would abbreviate what the first call explained.
		const answers = await Promise.all(
			[0, 1].map(async (depth) => {
				const { client } = await connect(exampleRoot);
				return callTool(client, tool, { ...target, depth, format: "json" });
			}),
		);
		const [zero, one] = answers.map(({ isError, envelope }) => {
			expect(isError).toBe(false);
			const data = envelope.data as { stats?: { parseMs?: number } };
			delete data.stats?.parseMs;
			return data;
		});
		expect(zero).toEqual(one);
	});

	/** An oversized answer must not advise a depth that cannot go lower. */
	it("advises a lower depth only when there is one", () => {
		expect(lowerDepthAdvice(3)).toBe(" a lower depth (this call used 3),");
		expect(lowerDepthAdvice(0)).toBe("");
		expect(lowerDepthAdvice(1)).toBe("");
	});

	/** Some clients show a model the type of a parameter and nothing else. */
	it("states its range and default in words", async () => {
		const { client } = await connect(exampleRoot);
		const { tools } = await client.listTools();
		const described = tools.flatMap((tool) => {
			const depth = tool.inputSchema.properties?.depth as
				| { description?: string; default?: number; maximum?: number }
				| undefined;
			return depth ? [depth] : [];
		});
		expect(described).toHaveLength(2);
		for (const depth of described) {
			expect(depth.description).toContain(
				`0 to ${depth.maximum}, ${depth.default} by default`,
			);
		}
	});
});
