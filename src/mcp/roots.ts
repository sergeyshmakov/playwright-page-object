import * as fs from "node:fs";
import * as path from "node:path";
import { foldPath, toPosix } from "../analysis/util/paths";
import {
	below,
	type Checkout,
	canonical,
	checkoutOf,
	contains,
	type Repository,
	readRepository,
	repositoryTop,
	under,
} from "./checkouts";
import { type AnswerOrigin, ToolError } from "./errors";
import { type McpServerOptions, validateServerOptions } from "./options";
import { isAbsoluteLike, nativePath } from "./target";

/**
 * Which checkout a call is about, and the server's options for it.
 *
 * The server is started for one directory. An agent that works in another
 * worktree used to get answers about the directory of the server: the right
 * shape, about another branch, with nothing that said so. So a call can name
 * its checkout, and every answer says which one it describes.
 *
 * The checkout is never remembered between calls. One connection serves an
 * agent together with its subagents, and a root set by one of them would
 * silently move the others.
 */

export interface RootTarget {
	/** The server's options, pointing into the chosen checkout. */
	options: McpServerOptions;
	/** Absolute analysed root, posix. */
	root: string;
	/** `null` when git does not know the directory. */
	branch: string | null;
	/** The caller chose it, with `root` or with an absolute `file`. */
	chosen: boolean;
	/** The other checkouts of the repository. */
	others: readonly Checkout[];
	/** Where the analysed root lies in a checkout: "" for its top, or "/app". */
	offset: string;
}

/**
 * Whether a checkout declares packages and has none installed.
 *
 * A new worktree starts like that. Everything imported through a package name,
 * the repository's own packages included, then ends at an "external module", as
 * it does for a real third-party package, and nothing tells the two apart.
 */
function lacksDependencies(root: string): boolean {
	const declaredHere = fs.existsSync(path.join(root, "package.json"));
	let declared = declaredHere;
	let current = root;
	for (;;) {
		const has = (name: string) => fs.existsSync(path.join(current, name));
		if (has("node_modules") || has(".pnp.cjs")) {
			return false;
		}
		declared ||= has("package.json");
		const parent = path.dirname(current);
		// The repository is the boundary: an unrelated install above it, or the
		// main checkout around a worktree, is not this checkout's.
		if (has(".git")) {
			return declared;
		}
		// Outside git nothing says where the project ends, and a stray package.json
		// further up, in a home directory for one, is no sign of a missing install.
		if (parent === current) {
			return declaredHere;
		}
		current = parent;
	}
}

/** What an answer about this checkout says of itself. */
export function originFields(target: RootTarget): AnswerOrigin {
	const { root, branch, chosen, others } = target;
	const exist =
		others.length === 1
			? "checkout of this repository exists"
			: "checkouts of this repository exist";
	return {
		root,
		...(branch ? { branch } : {}),
		// Each time, not once per session: a subagent shares the connection and
		// has not seen what was said before it started.
		...(others.length > 0 && !chosen
			? {
					otherCheckouts: `${others.length} other ${exist}. If you work in one, pass root: an absolute path inside it.`,
				}
			: {}),
		...(lacksDependencies(root)
			? {
					dependencies:
						"No dependencies are installed in this checkout, so components imported by package name, its own packages included, show up as external modules. Run the install there to see into them.",
				}
			: {}),
	};
}

/** As an error lists a checkout: what to pass, and how to recognise it. */
function label(checkout: Checkout): string {
	return checkout.branch
		? `${checkout.root} (${checkout.branch})`
		: checkout.root;
}

function namedCheckout(
	repository: Repository | null,
	ownRoot: string,
	root: string,
): Checkout | null {
	const wanted = nativePath(root);
	if (!isAbsoluteLike(wanted)) {
		throw new ToolError(
			"invalid_input",
			`\`root\` must be an absolute path, and "${root}" is not one.`,
			{
				candidates: repository?.checkouts.map(label),
				hint: "Pass the absolute path of the checkout you work in, or of any directory inside it.",
			},
		);
	}
	if (!repository) {
		if (contains(canonical(ownRoot), canonical(wanted))) {
			return null;
		}
		throw new ToolError(
			"invalid_input",
			`"${root}" is outside ${toPosix(ownRoot)}, and git does not know that directory, so it has no other checkouts.`,
			{
				hint: "Leave `root` out, or start a server with --project-root for the other directory.",
			},
		);
	}
	const found = checkoutOf(repository.checkouts, wanted);
	if (!found || repositoryTop(wanted) !== found.root) {
		throw new ToolError(
			"invalid_input",
			`"${root}" is not in a checkout of this repository.`,
			{
				candidates: repository.checkouts.map(label),
				hint: "Pass the path of one of these checkouts. Another repository needs its own server, started with --project-root.",
			},
		);
	}
	return found;
}

/** A directory of this server, and the same one in another checkout. */
type Move = readonly [from: string, to: string];

/**
 * Moves an absolute flag value from one checkout to the other. A relative one
 * is resolved against the root anyway, and a path outside the checkout means
 * the same file for both.
 */
function moved(value: string, moves: readonly Move[]): string {
	const negated = value.startsWith("!");
	const body = toPosix(negated ? value.slice(1) : value).replace(/\/+$/, "");
	const move = moves.find(([from]) => contains(from, body));
	return move
		? `${negated ? "!" : ""}${under(move[1], below(move[0], body))}`
		: value;
}

/** The server's options for another checkout of the same repository. */
function optionsFor(
	server: McpServerOptions,
	own: Checkout,
	target: Checkout,
): McpServerOptions {
	const ownRoot = canonical(server.projectRoot);
	// Where in the repository this server looks: "" for its top, or the package
	// that --project-root names.
	const offset = below(own.root, ownRoot);
	const projectRoot = under(target.root, offset);
	if (!isDirectory(projectRoot)) {
		throw new ToolError(
			"invalid_input",
			`The checkout ${label(target)} has no "${offset.slice(1)}", the directory that this server analyses.`,
			{
				hint: "That branch may not have the package. Leave `root` out to read the server's own checkout.",
			},
		);
	}
	// A flag may spell the directory as the disk does, or as the command line
	// did, which can differ: a link, a short Windows name. Of the second, only
	// the root itself is known for certain, and its top when the ends agree.
	const spelled = toPosix(path.resolve(server.projectRoot));
	const moves: Move[] = [[spelled, projectRoot]];
	if (offset !== "" && foldPath(spelled).endsWith(foldPath(offset))) {
		moves.push([spelled.slice(0, -offset.length), target.root]);
	}
	moves.push([own.root, target.root]);
	const move = (value: string | undefined) =>
		value === undefined ? undefined : moved(value, moves);
	const options: McpServerOptions = {
		...server,
		projectRoot,
		tsconfig: move(server.tsconfig),
		playwrightConfig: move(server.playwrightConfig),
		srcDirs: server.srcDirs?.map((dir) => moved(dir, moves)),
	};
	const problems = validateServerOptions(options, {
		allowMissingSrcDirs: true,
	});
	if (problems.length > 0) {
		throw new ToolError(
			"invalid_input",
			`The flags of this server do not fit the checkout ${label(target)}: ${problems.join("; ")}`,
			{
				hint: "That branch differs from the one the server was set up for. Start a server with flags that fit it, or leave `root` out.",
			},
		);
	}
	return options;
}

function isDirectory(candidate: string): boolean {
	try {
		return fs.statSync(candidate).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Settles the checkout of one call.
 *
 * `root` names it. Without `root`, an absolute `file` does: a caller who pastes
 * the path its editor shows has already said where it works. Otherwise it is
 * the checkout the server was started in.
 */
export function resolveRoot(
	server: McpServerOptions,
	args: { root?: string; file?: string },
): RootTarget {
	const ownRoot = path.resolve(server.projectRoot);
	const repository = readRepository(ownRoot);
	const named =
		args.root === undefined
			? undefined
			: namedCheckout(repository, ownRoot, args.root);
	const file = args.file === undefined ? "" : nativePath(args.file);
	const ofFile =
		repository && isAbsoluteLike(file)
			? checkoutOf(repository.checkouts, file)
			: undefined;
	if (named && ofFile && named.root !== ofFile.root) {
		throw new ToolError(
			"invalid_input",
			`\`root\` is the checkout ${label(named)}, and \`file\` lies in ${label(ofFile)}.`,
			{ hint: "Pass `file` relative to the root, or leave `root` out." },
		);
	}
	const target = named ?? ofFile ?? repository?.current;
	const own = repository?.current;
	const offset = own ? below(own.root, canonical(ownRoot)) : "";
	const moves = own && target && target.root !== own.root;
	const settled: RootTarget = {
		options: server,
		root: moves ? under(target.root, offset) : toPosix(ownRoot),
		branch: target?.branch ?? null,
		chosen: args.root !== undefined || ofFile !== undefined,
		others: (repository?.checkouts ?? []).filter(
			(checkout) => checkout.root !== target?.root,
		),
		offset,
	};
	if (!moves) {
		return settled;
	}
	try {
		return { ...settled, options: optionsFor(server, own, target) };
	} catch (thrown) {
		// The checkout is settled and its contents are the problem, so the error
		// is about that checkout and not about the one of the server.
		if (thrown instanceof ToolError) {
			thrown.origin = originFields(settled);
		}
		throw thrown;
	}
}

/** Enough to choose from; a file usually exists everywhere or in one place. */
const MAX_ELSEWHERE = 3;

/**
 * What to add to a "no such file" error when another checkout has the file, or
 * `undefined` when none does.
 */
export function foundElsewhere(
	target: RootTarget,
	file: string,
): string | undefined {
	if (isAbsoluteLike(nativePath(file))) {
		return undefined;
	}
	const places = target.others.filter((checkout) =>
		fs.existsSync(path.join(under(checkout.root, target.offset), file)),
	);
	if (places.length === 0) {
		return undefined;
	}
	const shown = places.slice(0, MAX_ELSEWHERE).map(label).join(", ");
	const more =
		places.length > MAX_ELSEWHERE
			? ` and ${places.length - MAX_ELSEWHERE} more`
			: "";
	return `The file exists in another checkout: ${shown}${more}. Pass that path as root to read it there.`;
}
