/**
 * Fallback for a platform without a packaged binary: build `clockwerk-cli` with cargo, in the
 * background, one build at a time (a lock file), only when asked (`/clockwerk install`, after a
 * confirmation) or when the `autoInstall` setting is on. Never from a hook or at session start.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentDir } from "./config.ts";
import { onPath, CORE_VERSION } from "./binary.ts";

export interface InstallPlan {
	/** The program and arguments to run. */
	cmd: string;
	args: string[];
	/** Where it came from, for the message. */
	from: string;
}

export const lockPath = (dir: string = agentDir()): string => join(dir, "clockwerk", "install.lock");
export const logPath = (dir: string = agentDir()): string => join(dir, "clockwerk", "install.log");

export interface InstallEnv {
	home?: string;
	exists?: (p: string) => boolean;
	/** The cargo executable, or undefined when there is none. */
	cargo?: () => string | undefined;
}

/** A local checkout is built from source, otherwise the version this plugin was tested with comes from crates.io. */
export function installPlan(env: InstallEnv = {}): InstallPlan | undefined {
	const cargo = (env.cargo ?? (() => onPath("cargo")))();
	if (!cargo) return undefined;
	const checkout = join(env.home ?? homedir(), "Projects", "clockwerk-sw-factory", "crates", "clockwerk-cli");
	if ((env.exists ?? existsSync)(join(checkout, "Cargo.toml"))) return { cmd: cargo, args: ["install", "--path", checkout, "--locked", "--force"], from: checkout };
	return { cmd: cargo, args: ["install", "clockwerk-cli", "--locked", "--version", CORE_VERSION], from: `crates.io clockwerk-cli ${CORE_VERSION}` };
}

/** A lock held by a live process. A dead holder's lock is stale and taken over. */
export function lockHeld(path: string, alive: (pid: number) => boolean): boolean {
	try {
		const pid = Number.parseInt(readFileSync(path, "utf8"), 10);
		return Number.isInteger(pid) && pid > 0 && alive(pid);
	} catch {
		return false;
	}
}

export type StartResult = { ok: true; log: string } | { ok: false; reason: "no-cargo" | "busy" | "error"; message: string };

export interface StartDeps {
	spawnFn?: typeof spawn;
	alive?: (pid: number) => boolean;
	plan?: InstallPlan | undefined;
}

const pidAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as { code?: string } | null)?.code === "EPERM";
	}
};

/** Start the build in the background. The lock is removed when it ends, however it ends. */
export function startInstall(dir: string = agentDir(), d: StartDeps = {}): StartResult {
	const plan = "plan" in d ? d.plan : installPlan();
	if (!plan) return { ok: false, reason: "no-cargo", message: "cargo was not found. Install Rust from https://rustup.rs, then run /clockwerk install again." };
	const lock = lockPath(dir);
	if (lockHeld(lock, d.alive ?? pidAlive)) return { ok: false, reason: "busy", message: "an install is already running (see " + logPath(dir) + ")" };
	let out: number | undefined;
	try {
		mkdirSync(join(dir, "clockwerk"), { recursive: true });
		out = openSync(logPath(dir), "w");
		const child = (d.spawnFn ?? spawn)(plan.cmd, plan.args, { detached: true, stdio: ["ignore", out, out] });
		const release = () => rmSync(lock, { force: true });
		child.on("error", release);
		child.on("exit", release);
		child.unref();
		writeFileSync(lock, String(child.pid ?? process.pid));
		return { ok: true, log: logPath(dir) };
	} catch (e) {
		rmSync(lock, { force: true });
		return { ok: false, reason: "error", message: `could not start the install (${e instanceof Error ? e.message : String(e)})` };
	} finally {
		if (out !== undefined) closeSync(out);
	}
}

/** What the extension calls; tests replace these so no test ever runs cargo. */
export const installHooks: { plan: () => InstallPlan | undefined; start: () => StartResult } = { plan: installPlan, start: startInstall };
