import * as z from "zod";
import { toolInput } from "./parameters";

/**
 * Tool input schemas (zod v4). No `.refine()` anywhere — refinements are not
 * representable in the JSON Schema sent to clients; cross-field rules are
 * validated in handlers where they can produce actionable hints instead.
 */

const FORMAT_DEFAULT = "outline";
const FORMAT_TEXT = `"outline" is an indented text tree, cheap to read. "json" has every field, for a program to parse. "${FORMAT_DEFAULT}" by default.`;

const MAX_DEPTH = 10;

/**
 * How deep a tree tool expands.
 *
 * The range and the default are in the text as well as in the schema, because
 * some clients show a model only `depth?: number`. `0` is accepted for the same
 * reason: it is the natural way to ask for the root alone, callers sent it, and
 * refusing it cost them a second call that changed nothing but the digit. The
 * handlers read it through {@link treeDepth}.
 */
const depthInput = (what: string, byDefault: number) =>
	z
		.number()
		.int()
		.min(0)
		.max(MAX_DEPTH)
		.default(byDefault)
		.describe(
			`How many levels of ${what} to expand: 0 to ${MAX_DEPTH}, ${byDefault} by default. 0 means the same as 1.`,
		);

/** The depth the engine walks for a `depth` argument; its lowest is 1. */
export function treeDepth(depth: number): number {
	return Math.max(1, depth);
}

export const listPageObjectsInput = toolInput("list_page_objects", {
	filter: z
		.string()
		.optional()
		.describe(
			'Case-insensitive substring matched against class name and file path, e.g. "checkout".',
		),
	limit: z.number().int().min(1).max(500).default(100),
	offset: z
		.number()
		.int()
		.min(0)
		.default(0)
		.describe(
			"Index of the first entry to return, applied after filter. Continue with meta.nextOffset.",
		),
});

export const getPageObjectTreeInput = toolInput("get_page_object_tree", {
	class: z
		.string()
		.optional()
		.describe('Class name, e.g. "CheckoutPage". Provide class, file, or both.'),
	file: z
		.string()
		.optional()
		.describe(
			"Path of the file, relative to the project root; an absolute path inside the root works too. Use it with class when the name is ambiguous. Alone it selects the default-exported page object of the file, else the first root one.",
		),
	depth: depthInput("nested control classes", 3),
	includeMethods: z.boolean().default(true),
	// Outline by default because the descriptions tell every caller to prefer it
	// and it measured 3.6x smaller on the same query - a default that contradicts
	// its own advice just taxes whoever skims. Pass "json" for the complete,
	// machine-parseable form.
	format: z
		.enum(["json", "outline"])
		.default(FORMAT_DEFAULT)
		.describe(FORMAT_TEXT),
});

export const getTestIdTreeInput = toolInput("get_testid_tree", {
	file: z
		.string()
		.optional()
		.describe(
			"Component file to root the tree at, relative to the project root; an absolute path inside the root works too. With component, it picks one of several files that declare the name.",
		),
	component: z
		.string()
		.optional()
		.describe('Component name, e.g. "CheckoutPage".'),
	testId: z
		.string()
		.optional()
		.describe("Find where this test id is written, instead of showing a tree."),
	depth: depthInput("child components", 4),
	followComponents: z
		.boolean()
		.default(true)
		.describe("Show the contents of child components from other files inline."),
	attribute: z
		.string()
		.optional()
		.describe(
			'Test-id attribute name, e.g. "data-tid". By default the one the server resolved.',
		),
	assumeForwarded: z
		.boolean()
		.optional()
		.describe(
			"On a testId lookup, treat ids written on component tags as rendered. Overrides the server's --assume-forwarded either way.",
		),
	// Outline by default: measured 4.6x smaller than json on the same component
	// tree, and it is what this tool's description tells you to read with.
	format: z
		.enum(["json", "outline"])
		.default(FORMAT_DEFAULT)
		.describe(`${FORMAT_TEXT} A testId lookup always answers in JSON.`),
});

/**
 * Most entries either coverage tool will put in one page.
 *
 * A coverage entry averages ~800 bytes, so the old ceiling of 1000 let a
 * schema-legal call land at 199,475 bytes - roughly 50k tokens in a single tool
 * result, enough to swamp most agents' context, with nothing warning them
 * first. The response cap and the trimming still exist behind this; the point
 * of the lower ceiling is that the schema should not advertise a page size no
 * caller should reach.
 */
export const MAX_BUCKET_LIMIT = 200;

/** The six lists `map_coverage` can return, as a `buckets` enum. */
export const COVERAGE_BUCKETS = [
	"matched",
	"uncoveredTestIds",
	"deadSelectors",
	"nonTestIdSelectors",
	"unknownSelectors",
	"unknownTestIds",
] as const;

export const mapCoverageInput = toolInput("map_coverage", {
	class: z
		.string()
		.optional()
		.describe(
			"Check only the file that declares this class. meta.alsoIncluded names the page objects that share the file and are checked too.",
		),
	file: z
		.string()
		.optional()
		.describe(
			"Check only this page-object file; the path as list_page_objects reports it.",
		),
	attribute: z.string().optional(),
	assumeForwarded: z
		.boolean()
		.optional()
		.describe(
			"Treat ids written on component tags as rendered. Overrides the server's --assume-forwarded either way.",
		),
	includeUnused: z
		.boolean()
		.optional()
		.describe(
			"Add uncoveredTestIds to the lists returned by default. It is project-wide even when class or file is set. Ignored when buckets is given.",
		),
	includeRawLocators: z
		.boolean()
		.default(false)
		.describe(
			'Also count direct getByTestId, getItemByTestId, filterByItemTestId and filterByHasTestId calls, and exact [<attribute>="id"] selectors inside locator() in page-object classes. Off by default, so an uncovered id is not necessarily untested.',
		),
	buckets: z
		.array(z.enum(COVERAGE_BUCKETS))
		.optional()
		.describe(
			"The lists to return. Without it: none for the whole project, deadSelectors when class or file is set. summary counts all of them either way.",
		),
	// 50, not 200: six buckets at 200 is half a megabyte on a large repository.
	// `offset` pages the one that turns out to matter.
	limit: z
		.number()
		.int()
		.min(1)
		.max(MAX_BUCKET_LIMIT)
		.default(50)
		.describe(
			`Entries per list, at most ${MAX_BUCKET_LIMIT}. An entry takes about 800 bytes.`,
		),
	offset: z
		.number()
		.int()
		.min(0)
		.default(0)
		.describe(
			"Index of the first entry, applied to every returned list, so meta.nextOffset is an object keyed by list. query_coverage pages a single list.",
		),
});

export const queryCoverageInput = toolInput("query_coverage", {
	coverageId: z
		.string()
		.min(1)
		.describe(
			"meta.coverageId of an earlier map_coverage call. It carries the scope of that call.",
		),
	bucket: z.enum(COVERAGE_BUCKETS).describe("The list to page."),
	offset: z
		.number()
		.int()
		.min(0)
		.default(0)
		.describe(
			"Index of the first entry. Pass meta.nextOffset of the previous page; when it is absent, the list has ended.",
		),
	limit: z
		.number()
		.int()
		.min(1)
		.max(MAX_BUCKET_LIMIT)
		.default(50)
		.describe(
			`Entries to return, at most ${MAX_BUCKET_LIMIT}. A page over the response cap is cut further; meta.truncatedBuckets says so.`,
		),
});
