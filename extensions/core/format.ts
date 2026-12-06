/**
 * Display only: turn the JSON of `clockwerk-cli` (live agents, run status; see contract.md) into lines.
 * No I/O here, so it survives the move of reading and running into the binary.
 */
import type { Heartbeat } from "./heartbeat.ts";

export interface LiveAgent extends Heartbeat {
	/** No heartbeat for longer than the stale limit, though the process is alive. */
	silent: boolean;
}

/** `clockwerk-cli run status --json` (contract.md §2). */
export interface RunInfo {
	run_id: string;
	workflow: string;
	status: "running" | "passed" | "failed" | "cancelled" | string;
	exit_code?: number | null;
	/** RFC 3339 text from the binary (a number is epoch ms). */
	started_at?: string | number | null;
	phase?: string | null;
	request?: string;
	error?: string | null;
	total_tokens?: number;
	/** `clockwerk/<run_id>`: the branch a run worked on, kept for review. */
	branch?: string | null;
	/** What a paused run waits for. */
	awaiting_approval?: { phase: string; summary: string; requested_at?: string } | null;
}

export const working = (a: LiveAgent): boolean => a.state !== "idle" && !a.silent;

export const ago = (ms: number): string => {
	if (!(ms >= 1000)) return "now";
	const s = Math.floor(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 48) return `${h}h`;
	return `${Math.floor(h / 24)}d`;
};

const oneDecimal = (n: number): string => n.toFixed(1).replace(/\.0$/, "");

export const compact = (n: number): string => {
	if (n < 1000) return String(Math.trunc(n));
	if (n < 1e6) return `${oneDecimal(n / 1000)}k`;
	return `${oneDecimal(n / 1e6)}M`;
};

export const activity = (a: LiveAgent): string => {
	if (a.silent) return "silent";
	if (a.state === "tool") return `tool ${a.tool || "?"}`;
	return a.state;
};

export function formatAgents(agents: LiveAgent[], now: number, self?: string): string[] {
	if (agents.length === 0) return ["no agents reporting"];
	return agents.map((a) => {
		const marker = `${working(a) ? "▶" : "·"}${a.session === self ? "(this)" : ""}`;
		const where = a.repo ? `${a.repo}${a.branch ? `@${a.branch}` : ""}` : a.cwd;
		const where_ = a.host ? `[${a.host}] ${where}` : where;
		const line = `${marker} ${where_} · ${a.model || "?"} · ${activity(a)} · ${a.turns} turns · ${compact(a.tokens)} tok · ${ago(now - a.startedAt)} up`;
		return a.prompt ? `${line} · "${a.prompt}"` : line;
	});
}

export function summary(agents: LiveAgent[]): string {
	const n = agents.length;
	const w = agents.filter(working).length;
	return `${n} agent${n === 1 ? "" : "s"}${w > 0 ? `, ${w} working` : ""}`;
}

/** `clockwerk-cli routine list --json` (docs/config.md). */
export interface RoutineRow {
	name: string;
	description?: string;
	schedule: string;
	timezone: string;
	target: string;
	request?: string;
	/** ok, failing, paused, disabled, running or new. */
	status: string;
	enabled?: boolean;
	paused?: boolean;
	paused_reason?: string | null;
	next?: number | null;
	last_slot?: number | null;
	last_run_id?: string | null;
	streak_ok?: number;
	streak_fail?: number;
}

/** "in 5h", "in 2d", "now" for a time ahead. */
export function inTime(ms: number): string {
	return ms <= 0 ? "now" : ago(ms);
}

/** One line per routine for the user and the model. */
export function formatRoutines(rows: RoutineRow[], now: number): string[] {
	if (rows.length === 0) return ["no routines (add a file under clockwerk/clockwerk_config/routines/)"];
	return rows.map((r) => {
		const streak = (r.streak_fail ?? 0) > 0 ? `${r.streak_fail} failed in a row` : (r.streak_ok ?? 0) > 0 ? `${r.streak_ok} ok in a row` : "no runs yet";
		const next = typeof r.next === "number" ? `next in ${inTime(r.next - now)}` : "not scheduled";
		const last = r.last_run_id ? `last ${r.last_run_id}` : "never run";
		const why = r.paused_reason ? ` · ${r.paused_reason}` : "";
		return `${r.status.padEnd(8)} ${r.name} · ${r.schedule} (${r.timezone}) · ${r.target} · ${next} · ${last} · ${streak}${why}`;
	});
}

/** One line for a run, from the CLI's JSON. */
export function formatRunInfo(r: RunInfo, now: number): string {
	let line = `${r.run_id} · ${r.workflow} · ${r.status}`;
	if (r.status === "failed" && typeof r.exit_code === "number") line += ` (exit ${r.exit_code})`;
	const started = typeof r.started_at === "string" ? Date.parse(r.started_at) : r.started_at;
	if (typeof started === "number" && Number.isFinite(started)) line += ` · ${ago(now - started)}`;
	if (r.status === "running" && r.phase) line += ` · ${r.phase}`;
	if (r.branch) line += ` · branch ${r.branch}`;
	if (r.awaiting_approval) line += ` · waiting for approval before ${r.awaiting_approval.phase}: ${r.awaiting_approval.summary}`;
	if (r.request) line += ` · "${r.request.length > 60 ? `${r.request.slice(0, 60)}…` : r.request}"`;
	return line;
}
