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
	return ref ?? (/^[0-9a-f]{7,}$/.test(head) ? head.slice(0, 7) : null);
}

/**
 * Reads single values of a repository's own configuration, by git's rules: a
 * later line wins, and with `extensions.worktreeConfig` the main checkout has a
 * second file, which wins over the first. Only plain sections are read; the
 * keys wanted here are never written in a `[section "name"]`.
 */
function readConfig(
	commonDir: string,
): (section: string, key: string) => string | undefined {
	const values = new Map<string, string>();
	const read = (name: string): void => {
		let section = "";
		for (const line of (readTrimmed(path.join(commonDir, name)) ?? "").split(
			/\r?\n/,
		)) {
			const header = /^\s*\[(.+?)\]/.exec(line)?.[1];
			const pair = /^\s*([A-Za-z][\w-]*)\s*=\s*"?(.*?)"?\s*$/.exec(line);
			if (header !== undefined) {
				section = header.toLowerCase();
			} else if (pair) {
				values.set(`${section}.${pair[1].toLowerCase()}`, pair[2]);
			}
		}
	};
	read("config");
	if (values.get("extensions.worktreeconfig")?.toLowerCase() === "true") {
		read("config.worktree");
	}
	return (section, key) => values.get(`${section}.${key}`);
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
	if (config("core", "bare")?.toLowerCase() === "true") {
		return null;
	}
	const written = config("core", "worktree");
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
