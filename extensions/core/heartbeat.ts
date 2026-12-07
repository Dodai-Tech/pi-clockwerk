/**
 * Heartbeats: each pi session tells `clockwerk-cli heartbeat` what it is doing, so any dashboard can list the agents at work.
 * The record, its file, its location and its validation are Clockwerk's (`clockwerk_core::live`); this plugin knows none of them.
 */
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export type AgentState = "idle" | "thinking" | "tool";

export interface Heartbeat {
	/** Format version. */
	v: 1;
	/** The pi session id; also the file name (see `safeName`). */
	session: string;
	/** Process id of the pi session. */
	pid: number;
	/** Working directory of the session. */
	cwd: string;
	/** Name of the git repository (or the folder) the session works in. */
	repo: string;
	/** Current git branch, or "" when unknown. */
	branch: string;
	/** `provider/id` of the model in use. */
	model: string;
	state: AgentState;
	/** Name of the running tool, or "". */
	tool: string;
	/** The last user prompt, clipped. */
	prompt: string;
	/** User prompts handled so far. */
	turns: number;
	/** Tool calls made so far. */
	toolCalls: number;
	/** Context tokens. */
	tokens: number;
	/** Epoch milliseconds when the session started. */
	startedAt: number;
	/** Epoch milliseconds of the last sign of life. */
	lastSeen: number;
	/** The factory run this session belongs to (`CLOCKWERK_RUN_ID`), when a run started it. */
	runId?: string;
	/** The factory agent role (`CLOCKWERK_AGENT`). */
	agent?: string;
	/** The machine, for an agent seen through the fleet relay; never written by this plugin. */
	host?: string;
}

/** Shapes that are secrets wherever they appear (a subset of clockwerk-core's redact.rs: the prompt is written to disk here). */
const SECRET_PATTERNS: RegExp[] = [
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
	/\bsk-[A-Za-z0-9_-]{16,}/g,
	/\bgh[pousr]_[A-Za-z0-9]{20,}/g,
	/\bgithub_pat_[A-Za-z0-9_]{20,}/g,
	/\bglpat-[A-Za-z0-9_-]{16,}/g,
	/\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
	/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];
const CONTEXT_PATTERNS: RegExp[] = [/(\bbearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, /(\b[a-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key)[a-z0-9_.-]*["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi];

/** Replace secrets with [redacted], so a key typed in a prompt is not left in a heartbeat file. */
export const redact = (text: string): string => {
	let out = text;
	for (const re of SECRET_PATTERNS) out = out.replace(re, "[redacted]");
	for (const re of CONTEXT_PATTERNS) out = out.replace(re, "$1[redacted]");
	return out;
};

export const clip = (text: unknown, max = 120): string => {
	if (typeof text !== "string") return "";
	const flat = redact(text).replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Repo name and branch read from `.git` files, without running git. */
export async function gitInfo(cwd: string): Promise<{ repo: string; branch: string }> {
	const fallback = { repo: basename(cwd), branch: "" };
	try {
		let dir = resolve(cwd);
		for (;;) {
			const dotGit = join(dir, ".git");
			let info: Awaited<ReturnType<typeof stat>> | undefined;
			try {
				info = await stat(dotGit);
			} catch {
				info = undefined;
			}
			if (info) {
				let gitDir = dotGit;
				if (!info.isDirectory()) {
					const text = await readFile(dotGit, "utf8");
					const m = /^gitdir:\s*(.+)$/m.exec(text);
					if (!m) return fallback;
					const target = m[1].trim();
					gitDir = isAbsolute(target) ? target : resolve(dir, target);
				}
				const head = (await readFile(join(gitDir, "HEAD"), "utf8")).trim();
				const prefix = "ref: refs/heads/";
				const branch = head.startsWith(prefix) ? head.slice(prefix.length) : head.slice(0, 7);
				return { repo: basename(dir), branch };
			}
			const parent = dirname(dir);
			if (parent === dir) return fallback;
			dir = parent;
		}
	} catch {
		return fallback;
	}
}

export const MIN_WRITE_MS = 1000;

/** Runs `clockwerk-cli heartbeat` with these arguments; resolves whether it worked. Never rejects. */
export type Send = (args: string[]) => Promise<boolean>;

/** The `heartbeat` arguments that report `hb` in full (the binary keeps the start time and everything it was not given). */
export const heartbeatArgs = (hb: Heartbeat): string[] => [
	`--session=${hb.session}`,
	`--pid=${hb.pid}`,
	`--state=${hb.state}`,
	`--tool=${hb.tool}`,
	`--prompt=${hb.prompt}`,
	`--model=${hb.model}`,
	`--cwd=${hb.cwd}`,
	`--repo=${hb.repo}`,
	`--branch=${hb.branch}`,
	`--turns=${hb.turns}`,
	`--tool-calls=${hb.toolCalls}`,
	`--tokens=${hb.tokens}`,
	...(hb.runId ? [`--run-id=${hb.runId}`] : []),
	...(hb.agent ? [`--agent=${hb.agent}`] : []),
];

/** Keeps one session's heartbeat: reports on every change of state or tool, otherwise at most once per MIN_WRITE_MS. Each report is a
 * process start, so the throttle matters. */
export class Reporter {
	private hb: Heartbeat;
	private lastWrite = 0;
	private written = false;
	private stopped = false;
	private pending: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly send: Send,
		init: Pick<Heartbeat, "session" | "pid" | "cwd" | "repo" | "branch" | "model"> & { runId?: string; agent?: string },
		private readonly now: () => number = Date.now,
	) {
		const t = now();
		this.hb = { v: 1, ...init, state: "idle", tool: "", prompt: "", turns: 0, toolCalls: 0, tokens: 0, startedAt: t, lastSeen: t };
	}

	get current(): Heartbeat {
		return { ...this.hb };
	}

	async update(patch: Partial<Omit<Heartbeat, "v" | "session" | "pid" | "startedAt">> = {}): Promise<void> {
		if (this.stopped) return;
		try {
			const changed = (patch.state !== undefined && patch.state !== this.hb.state) || (patch.tool !== undefined && patch.tool !== this.hb.tool);
			this.hb = { ...this.hb, ...patch };
			const t = this.now();
			this.hb.lastSeen = t;
			if (changed || !this.written || t - this.lastWrite >= MIN_WRITE_MS) await this.flush(t);
		} catch {
			// a heartbeat must never break the session
		}
	}

	async touch(): Promise<void> {
		if (this.stopped) return;
		try {
			const t = this.now();
			this.hb.lastSeen = t;
			await this.flush(t);
		} catch {
			// a heartbeat must never break the session
		}
	}

	async stop(): Promise<void> {
		this.stopped = true;
		await this.pending; // an in-flight report must land before the heartbeat is removed
		try {
			await this.send([`--session=${this.hb.session}`, "--remove"]);
		} catch {
			// never throws
		}
	}

	private async flush(t: number): Promise<void> {
		this.lastWrite = t;
		this.written = true;
		this.pending = Promise.resolve()
			.then(() => this.send(heartbeatArgs(this.hb)))
			.catch(() => false); // a report that cannot be made is skipped
		await this.pending;
	}
}
