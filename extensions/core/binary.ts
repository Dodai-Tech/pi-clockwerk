/**
 * Find and call `clockwerk-cli`, the one implementation of everything the plugin shows or starts
 * (contract.md §2, §3). Resolution order: the `binary` setting, the package for this platform
 * (`@pi-clockwerk/<os>-<cpu>`, an optional dependency like esbuild's), `clockwerk-cli` on PATH,
 * `clockwerk` on PATH. Calls never throw.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import type { LiveAgent, RoutineRow, RunInfo } from "./format.ts";

/** The clockwerk-cli version this plugin was tested with: every @pi-clockwerk/* optional dependency in package.json is pinned to exactly this. */
export const CORE_VERSION = "0.5.9";

export type BinarySource = "config" | "packaged" | "path";

export interface ResolvedBinary {
	/** What to execute: an absolute path, or a bare name found on PATH. */
	path: string;
	source: BinarySource;
}

/** Platforms with a packaged binary. */
export const PLATFORMS = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "win32-x64"] as const;

export const packageName = (platform: string = process.platform, arch: string = process.arch): string | undefined => {
	const key = `${platform}-${arch}`;
	return (PLATFORMS as readonly string[]).includes(key) ? `@pi-clockwerk/${key}` : undefined;
};

export interface BinaryEnv {
	platform?: string;
	arch?: string;
	/** Resolves `<package>/package.json` to a path; throws when the package is not installed. */
	resolve?: (id: string) => string;
	exists?: (path: string) => boolean;
	/** The PATH variable. */
	pathVar?: string;
}

const defaultResolve = (id: string): string => createRequire(import.meta.url).resolve(id);

const exe = (name: string, platform: string): string => (platform === "win32" ? `${name}.exe` : name);

/** The binary inside the platform package, or undefined when it is not installed. Never throws. */
export function packagedBinary(env: BinaryEnv = {}): string | undefined {
	const platform = env.platform ?? process.platform;
	const name = packageName(platform, env.arch ?? process.arch);
	if (!name) return undefined;
	try {
		const pkgJson = (env.resolve ?? defaultResolve)(`${name}/package.json`);
		const bin = join(dirname(pkgJson), "bin", exe("clockwerk-cli", platform));
		return (env.exists ?? existsSync)(bin) ? bin : undefined;
	} catch {
		return undefined;
	}
}

/** The first directory of PATH holding `name`. */
export function onPath(name: string, env: BinaryEnv = {}): string | undefined {
	const platform = env.platform ?? process.platform;
	const exists = env.exists ?? existsSync;
	for (const dir of (env.pathVar ?? process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, exe(name, platform));
		if (exists(candidate)) return candidate;
	}
	return undefined;
}

/** `configured` is the `binary` setting: empty means "not set". `undefined` when nothing is found. */
export function resolveBinary(configured: string, env: BinaryEnv = {}): ResolvedBinary | undefined {
	if (configured.trim() !== "") return { path: configured.trim(), source: "config" };
	const packaged = packagedBinary(env);
	if (packaged) return { path: packaged, source: "packaged" };
	const found = onPath("clockwerk-cli", env) ?? onPath("clockwerk", env);
	return found ? { path: found, source: "path" } : undefined;
}

export type CallResult<T> = { ok: true; data: T } | { ok: false; error: string; code?: number };

export interface CallOptions {
	cwd?: string;
	timeoutMs?: number;
}

export type RunFile = (file: string, args: string[], opts: { cwd?: string; timeout: number; maxBuffer: number }) => Promise<{ stdout: string; stderr: string; code: number }>;

const defaultRunFile: RunFile = (file, args, opts) =>
	new Promise((resolve, reject) => {
		execFile(file, args, { ...opts, encoding: "utf8" }, (err, stdout, stderr) => {
			if (!err) return resolve({ stdout, stderr, code: 0 });
			const code = (err as { code?: unknown }).code;
			if (typeof code === "number") return resolve({ stdout, stderr, code });
			reject(err);
		});
	});

/** Run the binary with `--json`, parse its stdout. `{ error }` JSON on a failing exit becomes the message. */
export async function call<T>(binary: string, args: string[], opts: CallOptions = {}, run: RunFile = defaultRunFile): Promise<CallResult<T>> {
	try {
		const { stdout, stderr, code } = await run(binary, [...args, "--json"], { cwd: opts.cwd, timeout: opts.timeoutMs ?? 15000, maxBuffer: 8 * 1024 * 1024 });
		let data: unknown;
		try {
			data = JSON.parse(stdout);
		} catch {
			return { ok: false, code, error: (stderr.trim() || `${binary} printed no JSON (exit ${code})`).slice(0, 500) };
		}
		if (code !== 0) {
			const message = typeof data === "object" && data !== null && typeof (data as { error?: unknown }).error === "string" ? (data as { error: string }).error : stderr.trim() || `exit ${code}`;
			return { ok: false, code, error: message.slice(0, 500) };
		}
		return { ok: true, data: data as T };
	} catch (e) {
		const code = (e as { code?: unknown } | null)?.code;
		return { ok: false, error: `could not run ${binary} (${typeof code === "string" ? code : e instanceof Error ? e.message : String(e)})` };
	}
}

export interface Workflow {
	name: string;
	description: string;
	example: string;
}

export interface RecipeInfo {
	name: string;
	description?: string;
	read_only: boolean;
	agents: string[];
	steps: { name: string; kind: string; agent?: string | null }[];
}

export interface DoctorInfo {
	version: string;
	models: boolean;
	stamped: boolean;
	database: boolean;
	live_dir: boolean;
	problems: string[];
}

/** Typed calls into the binary: one per command the plugin uses. */
export const cli = {
	live: (bin: string, o?: CallOptions) => call<LiveAgent[]>(bin, ["live"], o),
	/** Report this session's state (`--session=…` plus the fields that changed, or `--remove`): Clockwerk writes the heartbeat. */
	heartbeat: (bin: string, args: string[], o?: CallOptions) => call<unknown>(bin, ["heartbeat", ...args], o),
	workflows: (bin: string, o?: CallOptions) => call<Workflow[]>(bin, ["workflow", "list"], o),
	/** `key` is the tool call id: a retried call returns the first run instead of starting another. */
	/** `workflow` may be `recipe:<name>` to run a recipe (`recipes/<name>.toml`). */
	runStart: (bin: string, workflow: string, request: string, o?: CallOptions & { key?: string }) => {
		const recipe = workflow.startsWith("recipe:") ? workflow.slice("recipe:".length) : undefined;
		return call<{ run_id: string; reused?: boolean }>(bin, ["workflow", "run", "--detach", ...(o?.key ? ["--key", o.key] : []), ...(recipe ? ["--recipe", recipe] : []), "--", recipe ? "recipe" : workflow, request], o);
	},
	recipes: (bin: string, o?: CallOptions) => call<RecipeInfo[]>(bin, ["recipe", "list"], o),
	runStatus: (bin: string, id: string, o?: CallOptions) => call<RunInfo>(bin, ["run", "status", id], o),
	runList: (bin: string, limit: number, o?: CallOptions) => call<RunInfo[]>(bin, ["run", "list", "--limit", String(limit)], o),
	runKill: (bin: string, id: string, o?: CallOptions) => call<{ run_id: string; killed: boolean }>(bin, ["run", "kill", id], o),
	doctor: (bin: string, o?: CallOptions) => call<DoctorInfo>(bin, ["doctor"], o),
	runLogs: (bin: string, id: string, lines: number, o?: CallOptions) => call<{ run_id: string; lines: string[] }>(bin, ["run", "logs", id, "--lines", String(lines)], o),
	runApprove: (bin: string, id: string, o?: CallOptions) => call<{ run_id: string; approved: boolean }>(bin, ["run", "approve", id], o),
	runReject: (bin: string, id: string, o?: CallOptions) => call<{ run_id: string; approved: boolean }>(bin, ["run", "reject", id], o),
	/** `file` holds the text of a routine file; the binary validates it and never overwrites. */
	routineAdd: (bin: string, file: string, o?: CallOptions) => call<{ created: string }>(bin, ["routine", "add", "--file", file], o),
	routines: (bin: string, o?: CallOptions) => call<RoutineRow[]>(bin, ["routine", "list"], o),
	routineRun: (bin: string, name: string, o?: CallOptions) => call<{ run_id: string }>(bin, ["routine", "run", name], o),
	routinePause: (bin: string, name: string, o?: CallOptions) => call<{ routine: string; paused: boolean }>(bin, ["routine", "pause", name], o),
	routineResume: (bin: string, name: string, o?: CallOptions) => call<{ routine: string; paused: boolean }>(bin, ["routine", "resume", name], o),
};
