import * as z from "zod";
import { nearestNames } from "../analysis";

/**
 * Tool inputs that refuse a parameter they do not have.
 *
 * `z.object` drops an unknown key without a word, and the call then answers a
 * question nobody asked: `map_coverage {testId}` returned the whole-project
 * report, and `get_page_object_tree {className}` complained about a `class` the
 * caller believed it had sent. The refusal names the parameter that was meant,
 * because a caller told only "invalid" has to go and read the schema again.
 */

/**
 * What callers write for a parameter that goes by another name here.
 *
 * Only names that spelling cannot connect: `nearestNames` already leads from
 * `testID` to `testId` and from `bucket` to `buckets`. Each entry lists targets
 * in order of preference and the first one the tool has wins, so `name` means
 * `class` to one tool and `component` to another.
 *
 * Suggestions rather than accepted aliases. Two names for one parameter would
 * have to be described in every schema, and a caller corrects itself after one
 * clear error.
 *
 * A `Map`, because the key comes from the caller: a plain object answers
 * `constructor` with something it inherited.
 */
const MEANT_BY = new Map<string, readonly string[]>([
	["classname", ["class"]],
	["name", ["class", "component", "filter"]],
	["id", ["testId"]],
	["filepath", ["file"]],
	["path", ["file"]],
	["maxdepth", ["depth"]],
	["query", ["filter"]],
	["search", ["filter"]],
	["rootdir", ["root"]],
	["projectroot", ["root"]],
	["cwd", ["root"]],
	["worktree", ["root"]],
	["checkout", ["root"]],
]);

/** Parameter names by tool, for naming the tool that does take one. */
const parametersOf = new Map<string, readonly string[]>();

function unknownParameter(
	tool: string,
	own: readonly string[],
	sent: string,
): string {
	const subject = `Unknown parameter \`${sent}\`.`;
	const meant =
		MEANT_BY.get(sent.toLowerCase())?.find((name) => own.includes(name)) ??
		nearestNames(sent, own, 1)[0];
	if (meant) {
		return `${subject} Did you mean \`${meant}\`?`;
	}
	const elsewhere = [...parametersOf]
		.filter(([other, names]) => other !== tool && names.includes(sent))
		.map(([other]) => other);
	if (elsewhere.length === 0) {
		return subject;
	}
	const verb = elsewhere.length === 1 ? "takes" : "take";
	return `${subject} ${elsewhere.join(" and ")} ${verb} it.`;
}

/** A tool's input schema. Every tool declares its own through this. */
export function toolInput<Shape extends z.ZodRawShape>(
	tool: string,
	shape: Shape,
) {
	const own = Object.keys(shape);
	parametersOf.set(tool, own);
	return z.strictObject(shape, {
		error: (issue) => {
			if (issue.code !== "unrecognized_keys") {
				return undefined;
			}
			const sent = issue.keys as string[];
			return [
				...sent.map((name) => unknownParameter(tool, own, name)),
				`This tool takes: ${own.join(", ")}.`,
			].join(" ");
		},
	});
}
