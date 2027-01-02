import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { type Workspace, WorkspacePool } from "../analysis";
import { CoverageHandles, HANDLE_LIFETIME_CLAUSE } from "./handles";
import type { McpServerOptions } from "./options";
import {
	envelopeValidationErrors,
	MAX_RESPONSE_BYTES,
	safeHandler,
	type TextResult,
	toToolError,
} from "./respond";
import {
	foundElsewhere,
	originFields,
	type RootTarget,
	resolveRoot,
} from "./roots";
import {
	getPageObjectTreeInput,
	getTestIdTreeInput,
	listPageObjectsInput,
	mapCoverageInput,
	queryCoverageInput,
} from "./schemas";
import type { ToolSession } from "./toolContext";
import {
	handleGetPageObjectTree,
	handleGetTestIdTree,
	handleListPageObjects,
	handleMapCoverage,
	handleQueryCoverage,
} from "./tools";
import { WarningLedger } from "./warnings";

const READ_ONLY = {
	readOnlyHint: true,
	idempotentHint: true,
	openWorldHint: false,
} as const;

/**
 * Per-tool result-size ceiling, read by Claude Code from `tools/list`.
 *
 * Without it a client applies its own default (25k tokens there) and, past
 * that, persists the result to disk and hands the model a file reference. The
 * annotation raises the ceiling for these tools specifically, up to the
 * client's own 500k hard limit. It is an unknown key to every other client and
 * is ignored, so it costs nothing to send.
 *
 * Only the tools that legitimately answer big get it: the two coverage tools
 * and a deep selector graph. The list and test-id tree tools page or narrow,
 * and a large answer from them means the caller should do that instead.
 *
 * Derived from the cap the server actually enforces, not written out. It said
 * 400,000 while `MAX_RESPONSE_BYTES` was 200,000, so the annotation invited
 * clients to accept twice what this server will ever send — and a client that
 * raised its own ceiling on the strength of it got a `too_large` instead of the
 * big answer it had just made room for. The unit differs (the annotation counts
 * characters, the cap counts UTF-8 bytes) and that only ever errs safe: a
 * character is never more than one byte's worth of allowance.
 */
const LARGE_RESULT = {
	"anthropic/maxResultSizeChars": MAX_RESPONSE_BYTES,
} as const;

/**
 * The `format` default, read off the schema rather than written out.
 *
 * This sentence said "use the default JSON" for four commits after the default
 * became `outline` — the flip updated the schemas, the two tool descriptions and
 * the docs, and missed the one piece of text every session reads. Interpolating
 * it makes that drift impossible, the way {@link HANDLE_LIFETIME_CLAUSE} is
 * derived from the TTL and the response cap from its constant.
 */
const FORMAT_DEFAULT = getTestIdTreeInput.parse({}).format;
const FORMAT_ALTERNATIVE = FORMAT_DEFAULT === "outline" ? "json" : "outline";

/**
 * What every session reads before its first call.
 *
 * Short on purpose, and the first paragraph can stand alone. One client was
 * measured cutting this block at about 4,096 characters, which silently removed
 * the end of a longer version, and another shows a model only the first
 * paragraph until it loads a tool. So that paragraph says when to call and names
 * every tool, and the reference material lives in the docs.
 */
const INSTRUCTIONS = `Read-only static analysis of Playwright page objects (playwright-page-object) and of the test ids that JSX/TSX components render. Use it before you write or edit an e2e test, a page object or a selector: list_page_objects finds the classes, get_page_object_tree shows the selectors and methods of one class, get_testid_tree shows the ids a component renders or where one id is written. When a locator times out or an id was renamed, map_coverage compares the two sides, and query_coverage pages its lists.

Indexed are classes with a selector decorator (@Selector, @ListSelector, @RootSelector, @ListRootSelector, @SelectorBy*, @RootSelectorBy*), classes that extend PageObject, ListPageObject or RootPageObject, and classes bound in createFixtures. A control known only as a decorator's factory argument is left out of list_page_objects, but get_page_object_tree shows it. An empty list means that nothing in scope uses this library, not that the repository has no page objects: report that, and do not invent one. get_testid_tree reads JSX/TSX and needs none of this. For a suite built on raw locators, pass includeRawLocators: true to map_coverage.

One server reads every git worktree of its repository. If you work in another checkout than the server, pass root, an absolute path inside yours. Every answer, errors included, names the root and branch it describes.

Answers reflect the files on disk at the moment of the call. Only the server's own flags, such as --src-dir, need a restart.

Both tree tools default to format:"${FORMAT_DEFAULT}"; the other one is format:"${FORMAT_ALTERNATIVE}". Outline is for reading, json for a program that parses fields. Members are plain properties, so the tree is the call chain: \`checkoutPage.CartItems.first().RemoveButton\`. A member marked unknown or dynamic was not resolved: read its source, never guess.

meta.hint says what to do next. A warning already sent comes back as {code, severity, repeat}, without its text. Coverage lists are trimmed to fit, and meta.nextOffset says where to resume; the other tools answer too_large and name the arguments that narrow the call.`;

/*
 * The tool descriptions say what a tool answers, when to call it, and what its
 * answer cannot tell. A client sends all of them to the model together with the
 * schemas, so every sentence is paid for in each session: field-by-field
 * reference belongs in the docs. `instructions.spec.ts` holds the total.
 */

const LIST_DESCRIPTION = `Lists the Playwright page-object classes of this repository with file, host kind, root selector, fixture bindings, and member and method counts. Call it first, instead of grepping or globbing, to learn whether a screen already has a page object and what the class is called. Covers classes with a selector decorator (@Selector, @ListSelector, @RootSelector, @ListRootSelector, @SelectorBy*, @RootSelectorBy*), classes that extend PageObject, ListPageObject or RootPageObject, and classes bound in createFixtures. A control known only as a decorator's factory argument is NOT listed here; get_page_object_tree shows it inside its parent. meta.total is the full count; page with limit and offset.`;

const TREE_DESCRIPTION = `Shows one page-object class as a tree: every decorated accessor with its selector (test id, role and options, label, ...) and the type it returns, nested control classes inline, and the methods declared by the class or by its base classes in the project. Call it before you write a test that uses the class, and before you add an accessor, to reuse what exists. Address it by class; if the name is ambiguous, the error lists the files to choose from. A value that cannot be resolved statically is marked dynamic and shown as source text, never guessed. meta.apiHints explains how to call the helpers inherited from the library.`;

const TESTID_DESCRIPTION = `Shows the test ids that JSX/TSX components render, in nesting order, with ids built from templates as patterns (CartItem_*), and with the ids of child components inline unless followComponents is false. Call it before you write a selector, to be sure that the id exists and nests as you think, and to choose between @Selector and @ListSelector. Address it by file, by component, or by both; or pass testId to find where a known id is written. Ids inside a condition are marked conditional, ids inside .map() repeated. What cannot be followed is marked unresolved, never guessed. The attribute comes from use.testIdAttribute in the Playwright config, else data-testid. An id written only as a prop on a component tag has reach: "component-prop": nothing proves that it gets to the DOM. On a testId lookup, assumeForwarded overrides the server default for such ids.`;

const COVERAGE_DESCRIPTION = `Compares the selectors of page objects with the test ids that components render, to find locators that broke when a component was refactored or an id renamed. Returns summary and scope, plus deadSelectors when class or file is set; name other lists in buckets. deadSelectors: the scan found the id nowhere; nearestTestIds suggests what it became. An entry with scopeIncomplete is unverified: a component outside the scan may render the id, so do not delete the selector on this evidence alone. matched: selector, ui, confidence. uncoveredTestIds: rendered ids no page object uses, each with id (not testId), a ready decorator as suggestion, and occurrences[] with loc.file and loc.line, marked conditional/repeated. nonTestIdSelectors: role, text and label selectors, which cannot be checked here and never count as dead. unknownSelectors and unknownTestIds: values nobody can resolve, and ids that never provably reach the DOM. includeRawLocators: true also counts direct getByTestId-family calls, and exact [<attribute>="id"] selectors inside locator() in discovered page-object classes; dynamic fragments are not guessed. assumeForwarded overrides the server default, including false: every affected ID carries assumed: true, every affected match forwarding: "assumed". summary.coverage is null when nothing could be matched. Read the warnings before you act on a number. ${HANDLE_LIFETIME_CLAUSE}`;

const QUERY_DESCRIPTION = `Pages one list of a report that map_coverage already built. Pass the meta.coverageId of that call, one bucket, and as offset the meta.nextOffset of the previous page; stop when nextOffset is absent. The id carries the scope of the original call and pins its snapshot, so the pages fit together. ${HANDLE_LIFETIME_CLAUSE}`;

function readVersion(): string {
	try {
		const packageJson = JSON.parse(
			readFileSync(join(__dirname, "..", "package.json"), "utf8"),
		) as { version?: string };
		return packageJson.version ?? "0.0.0";
	} catch {
		return "0.0.0";
	}
}

/**
 * Builds the MCP server. The ts-morph workspace is created lazily on the
 * first tool call so the stdio handshake stays fast.
 */
export function createMcpServer(options: McpServerOptions): McpServer {
	// One pool per server, like the handle store below: a second server in the
	// same process analyses its own root and must not be handed a workspace
	// built for another one.
	const workspaces = new WorkspacePool();
	// Re-acquired on every call, never memoized here: `acquire` builds the
	// workspace on first use and afterwards returns the cached one (LRU of 2)
	// only after an mtime revalidation sweep. That sweep is what makes a
	// long-lived stdio session see edits made since the previous call.
	const workspaceFor = (target: McpServerOptions): Workspace =>
		workspaces.acquire({
			projectRoot: target.projectRoot,
			tsconfig: target.tsconfig,
			playwrightConfig: target.playwrightConfig,
			include: target.srcDirs,
			maxFiles: target.maxFiles,
			attribute: target.attribute,
		});

	const server = new McpServer(
		{ name: "playwright-page-object", version: readVersion() },
		{ instructions: INSTRUCTIONS },
	);
	// Schema-validation failures are the SDK's, raised before any handler
	// runs. Without this they leave as a bare string while every other
	// failure leaves as `{ok:false,error:{…}}`.
	envelopeValidationErrors(server);

	// One store per server, so a handle cannot outlive the process that issued it
	// or reach a workspace it was not built against.
	const handles = new CoverageHandles();
	// Likewise per server: "already sent" is a fact about one conversation, and a
	// ledger shared between two of them would abbreviate for a reader who never
	// saw the original.
	const session = { warnings: new WarningLedger() };

	/**
	 * Runs `answer` on one checkout. Whatever comes back, an answer or an
	 * error, says which one that was.
	 */
	const at = (
		target: RootTarget,
		answer: (workspace: Workspace, call: ToolSession) => TextResult,
	): TextResult => {
		const origin = originFields(target);
		try {
			return answer(workspaceFor(target.options), { ...session, origin });
		} catch (thrown) {
			const error = toToolError(thrown);
			error.origin = origin;
			throw error;
		}
	};

	/**
	 * The checkout that the arguments name. When they name none that can be read,
	 * the error says where this server is, which is what the caller has to know
	 * to correct them.
	 */
	const settle = (args: { root?: string; file?: string }): RootTarget => {
		try {
			return resolveRoot(options, args);
		} catch (thrown) {
			const error = toToolError(thrown);
			error.origin ??= originFields({
				...resolveRoot(options, {}),
				// The error lists the checkouts itself.
				chosen: true,
			});
			throw error;
		}
	};

	/** The handler of a tool whose arguments name the checkout. */
	const inCheckout = <Args extends { root?: string; file?: string }>(
		handler: (
			workspace: Workspace,
			args: Args,
			call: ToolSession & { target: RootTarget },
		) => TextResult,
	) =>
		safeHandler((args: Args) => {
			const target = settle(args);
			return at(target, (workspace, call) => {
				try {
					return handler(workspace, args, { ...call, target });
				} catch (thrown) {
					const error = toToolError(thrown);
					const place =
						error.code === "file_not_found" && args.file
							? foundElsewhere(target, args.file)
							: undefined;
					// First, because it answers the question the other advice only
					// circles: the path is right, and the checkout is not.
					throw place ? error.withHint(place) : error;
				}
			});
		});

	server.registerTool(
		"list_page_objects",
		{
			title: "List page objects",
			description: LIST_DESCRIPTION,
			inputSchema: listPageObjectsInput,
			annotations: READ_ONLY,
		},
		inCheckout(handleListPageObjects),
	);

	server.registerTool(
		"get_page_object_tree",
		{
			title: "Get page-object selector tree",
			description: TREE_DESCRIPTION,
			inputSchema: getPageObjectTreeInput,
			annotations: READ_ONLY,
			_meta: LARGE_RESULT,
		},
		inCheckout(handleGetPageObjectTree),
	);

	server.registerTool(
		"get_testid_tree",
		{
			title: "Get rendered test-id tree",
			description: TESTID_DESCRIPTION,
			inputSchema: getTestIdTreeInput,
			annotations: READ_ONLY,
		},
		inCheckout((workspace, args, call) =>
			handleGetTestIdTree(workspace, args, {
				...call,
				assumeForwarded: options.assumeForwarded,
			}),
		),
	);

	server.registerTool(
		"map_coverage",
		{
			title: "Map selector/test-id coverage",
			description: COVERAGE_DESCRIPTION,
			inputSchema: mapCoverageInput,
			annotations: READ_ONLY,
			_meta: LARGE_RESULT,
		},
		inCheckout((workspace, args, call) =>
			handleMapCoverage(workspace, args, {
				...call,
				assumeForwarded: options.assumeForwarded,
				handles,
			}),
		),
	);

	server.registerTool(
		"query_coverage",
		{
			title: "Page a coverage report",
			description: QUERY_DESCRIPTION,
			inputSchema: queryCoverageInput,
			annotations: READ_ONLY,
			_meta: LARGE_RESULT,
		},
		safeHandler((args) => {
			// The id knows its checkout.
			const target = settle({ root: handles.rootOf(args.coverageId) });
			return at(target, (workspace, call) =>
				handleQueryCoverage(workspace, args, handles, call),
			);
		}),
	);

	return server;
}
