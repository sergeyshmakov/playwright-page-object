import * as fs from "node:fs";
import * as path from "node:path";
// Deep import for the same reason as in `options.ts`: `util/paths` costs
// nothing to load, and path folding has one right answer per repository.
import { foldPath, toPosix } from "../analysis/util/paths";

/**
 * The checkouts of one git repository: the main one and its worktrees.
 *
 * A server is started for one directory, and the agents that call it often work
 * in another worktree of the same repository, on another branch. The paths do
 * not tell: a worktree may lie inside the main checkout or anywhere else on the
 * disk. Git knows, and writes it down in a few small files. They are read here
 * directly, because starting a `git` process for every tool call would cost more
 * than most answers.
 */

export interface Checkout {
	/** Absolute path of the top directory, posix separators. */
	root: string;
	/** Checked-out branch, or the short commit id when none is. */
	branch: string | null;
}

/** Where git keeps its files for the checkout a directory belongs to. */
interface GitLocation {
	/** Top directory of the checkout. */
	top: string;
	/** Files of this checkout alone, `HEAD` among them. */
	gitDir: string;
	/** Files that every checkout of the repository shares. */
	commonDir: string;
}

function readTrimmed(filePath: string): string | null {
	try {
		return fs.readFileSync(filePath, "utf8").trim();
	} catch {
		return null;
	}
}

function exists(filePath: string): boolean {
	try {
		fs.statSync(filePath);
		return true;
	} catch {
		return false;
	}
}

/**
 * The real spelling of a path, posix, so that two ways to write one directory
 * compare equal: a link, a short Windows name, a small drive letter.
 */
export function canonical(input: string): string {
	// What does not exist has no real spelling, but the directory it would lie in
	// has one. So the nearest existing ancestor is resolved and the rest put back.
	let existing = path.resolve(input);
	const missing: string[] = [];
	for (;;) {
		try {
			const real = toPosix(fs.realpathSync.native(existing));
			return [
				missing.length > 0 ? real.replace(/\/+$/, "") : real,
				...missing,
			].join("/");
		} catch {
			const parent = path.dirname(existing);
			if (parent === existing) {
				return toPosix(path.resolve(input));
			}
			missing.unshift(path.basename(existing));
			existing = parent;
		}
	}
}

/** Whether `inner` is `outer` or lies under it. Both canonical. */
export function contains(outer: string, inner: string): boolean {
	const base = foldPath(outer).replace(/\/+$/, "");
	const candidate = foldPath(inner);
	return candidate === base || candidate.startsWith(`${base}/`);
}

/**
 * What is left of `inner` below `outer`: "" for the same directory, otherwise
 * a path that starts with a slash. Both canonical. The top of a drive ends with
 * the separator and no other directory does, so cutting by length alone loses
 * the slash there.
 */
export function below(outer: string, inner: string): string {
	return inner.replace(/\/+$/, "").slice(outer.replace(/\/+$/, "").length);
}

/** Puts the result of {@link below} under another directory. */
export function under(directory: string, rest: string): string {
	return rest === "" ? directory : `${directory.replace(/\/+$/, "")}${rest}`;
}

/** Reads what `.git` in `top` points at, or `null` when it is not a checkout. */
function locationAt(top: string): GitLocation | null {
	const dotGit = path.join(top, ".git");
	let gitDir = dotGit;
	let isFile: boolean;
	try {
		isFile = fs.statSync(dotGit).isFile();
	} catch {
		return null;
	}
	if (isFile) {
		// A linked worktree and a submodule both have a file here.
		const pointer = /^gitdir:\s*(.+)$/m.exec(readTrimmed(dotGit) ?? "")?.[1];
		if (!pointer) {
			return null;
		}
		gitDir = path.resolve(top, pointer.trim());
	}
	// Only a linked worktree has `commondir`. A submodule has none, so its own
	// git directory is its whole repository, which is what it should be here.
	const common = readTrimmed(path.join(gitDir, "commondir"));
	return {
		top,
		gitDir,
		commonDir: common ? path.resolve(gitDir, common) : gitDir,
	};
}

/** The checkout `directory` belongs to, or `null` outside any repository. */
function locate(directory: string): GitLocation | null {
	let current = path.resolve(directory);
	for (;;) {
		const found = locationAt(current);
		if (found) {
			return found;
		}
		const parent = path.dirname(current);
		if (parent === current) {
			return null;
		}
		current = parent;
	}
}

/**
 * Top of the repository that a directory itself belongs to, or `null`. Not
 * the same question as which known checkout contains it: another repository may
 * be cloned into a subdirectory.
 */
export function repositoryTop(directory: string): string | null {
	const found = locate(canonical(directory));
	return found && canonical(found.top);
}

function branchOf(gitDir: string): string | null {
	const head = readTrimmed(path.join(gitDir, "HEAD"));
	if (!head) {
		return null;
	}
	const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head)?.[1];
	// With the reftable format the branch is in a binary file, and this one holds
	// a placeholder. No name is better than that one.
	if (ref === ".invalid") {
		return null;
	}
	return ref ?? (/^[0-9a-f]{7,}$/.test(head) ? head.slice(0, 7) : null);
}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", b: "\b" };

/**
 * The value behind a key: quotes group, a backslash escapes, and `#` or `;`
 * outside quotes starts a comment. Spaces at the ends count only in quotes.
 */
function configValue(written: string): string {
	let value = "";
	// Length of `value` up to the last character that has to stay.
	let kept = 0;
	let quoted = false;
	for (let index = 0; index < written.length; index += 1) {
		let character = written[index];
		if (character === '"') {
			quoted = !quoted;
			kept = value.length;
			continue;
		}
		if (!quoted && (character === "#" || character === ";")) {
			break;
		}
		const escaped = character === "\\" && index + 1 < written.length;
		if (escaped) {
			index += 1;
			character = ESCAPES[written[index]] ?? written[index];
		}
		value += character;
		if (quoted || escaped || !/\s/.test(character)) {
			kept = value.length;
		}
	}
	return value.slice(0, kept);
}

/**
 * The values of a git configuration file by `section.key`, in lower case, by
 * git's rules. A later line wins, and a key without a value means `true`.
 * Sections with a name, as in `[remote "origin"]`, keep it, so they never
 * answer for the plain section.
 */
export function parseGitConfig(text: string): Map<string, string> {
	const values = new Map<string, string>();
	let section = "";
	// A backslash at the end of a line joins the next one to it.
	for (const line of text.replace(/\\\r?\n/g, "").split(/\r?\n/)) {
		const header = /^\s*\[([^\]]*)\]/.exec(line);
		if (header) {
			section = header[1].trim().toLowerCase();
		}
		const rest = header ? line.slice(header[0].length) : line;
		const pair = /^\s*([A-Za-z][\w-]*)\s*(?:=\s*(.*))?$/.exec(
			rest.replace(/^(\s*[A-Za-z][\w-]*)\s*[#;].*$/, "$1"),
		);
		if (pair) {
			values.set(
				`${section}.${pair[1].toLowerCase()}`,
				pair[2] === undefined ? "true" : configValue(pair[2]),
			);
		}
	}
	return values;
}

function isOn(value: string | undefined): boolean {
	return /^(true|yes|on|1)$/i.test(value ?? "");
}

/**
 * Reads single values of a repository's own configuration. With
 * `extensions.worktreeConfig` the main checkout has a second file, which wins
 * over the first.
 */
function readConfig(commonDir: string): Map<string, string> {
	const read = (name: string) =>
		parseGitConfig(readTrimmed(path.join(commonDir, name)) ?? "");
	const shared = read("config");
	return isOn(shared.get("extensions.worktreeconfig"))
		? new Map([...shared, ...read("config.worktree")])
		: shared;
}

/**
 * The checkout that the shared directory belongs to, if there is one. A bare
 * repository has worktrees and no such checkout.
 *
 * Three places can say where it is. A submodule keeps the shared directory
 * inside its parent repository and writes the way back into `core.worktree`.
 * Otherwise it is the `.git` of the checkout, or the one the search came from.
 */
function mainCheckout(
	commonDir: string,
	current: GitLocation,
): Checkout | null {
	const config = readConfig(commonDir);
	if (isOn(config.get("core.bare"))) {
		return null;
	}
	const written = config.get("core.worktree");
	const top = written
		? path.resolve(commonDir, written)
		: current.gitDir === commonDir
			? current.top
			: path.basename(commonDir) === ".git"
				? path.dirname(commonDir)
				: null;
	return top === null || !exists(top)
		? null
		: { root: canonical(top), branch: branchOf(commonDir) };
}

function linkedCheckouts(commonDir: string): Checkout[] {
	const registry = path.join(commonDir, "worktrees");
	let names: string[];
	try {
		names = fs.readdirSync(registry);
	} catch {
		return [];
	}
	return names.flatMap((name) => {
		const gitDir = path.join(registry, name);
		const pointer = readTrimmed(path.join(gitDir, "gitdir"));
		if (!pointer) {
			return [];
		}
		// The path of the worktree's `.git` file. Absolute, or relative to this
		// directory when `worktree.useRelativePaths` is set.
		const dotGit = path.resolve(gitDir, pointer);
		// Git keeps the entry of a deleted worktree until it is pruned.
		return exists(dotGit)
			? [{ root: canonical(path.dirname(dotGit)), branch: branchOf(gitDir) }]
			: [];
	});
}

/** One repository as seen from a directory inside one of its checkouts. */
export interface Repository {
	/** The checkout that directory belongs to. */
	current: Checkout;
	/** All of them, `current` included, the main one first. */
	checkouts: Checkout[];
}

/**
 * The repository around `directory`, or `null` when git does not know it.
 *
 * Read on every call and never cached: a worktree is added or removed, and a
 * branch switched, while the server runs.
 */
export function readRepository(directory: string): Repository | null {
	// The real directory: above a link lies the place of the link, not the
	// repository it leads into.
	const location = locate(canonical(directory));
	if (!location) {
		return null;
	}
	const main = mainCheckout(location.commonDir, location);
	const checkouts = [
		...(main ? [main] : []),
		...linkedCheckouts(location.commonDir),
	];
	const current = checkoutOf(checkouts, location.top) ?? {
		root: canonical(location.top),
		branch: branchOf(location.gitDir),
	};
	return {
		current,
		checkouts: checkouts.includes(current)
			? checkouts
			: [current, ...checkouts],
	};
}

/**
 * The checkout a path lies in, or `undefined` when it lies in none.
 *
 * The deepest one wins, because a worktree may lie inside the main checkout and
 * its files then lie in both.
 */
export function checkoutOf(
	checkouts: readonly Checkout[],
	target: string,
): Checkout | undefined {
	const wanted = canonical(target);
	return checkouts
		.filter((checkout) => contains(checkout.root, wanted))
		.sort((a, b) => b.root.length - a.root.length)[0];
}
