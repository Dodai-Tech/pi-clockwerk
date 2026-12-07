/**
 * pi-clockwerk: Dashboard of every pi agent at work, and a bridge that hands tasks to the Clockwerk software factory
 *
 * The plugin owns no logic but its own heartbeat: everything it shows or starts comes from the
 * `clockwerk-cli` binary (core/binary.ts), formatted by core/format.ts. This file only wires pi:
 * heartbeat hooks, the tools, /clockwerk, the status line and the widget. Every hook fails open:
 * a throwing handler would block the tool in pi.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { completions, HELP, parseCommand } from "./command/parse.ts";
import { type ResolvedBinary, cli, resolveBinary } from "./core/binary.ts";
import { type Config, DEFAULT_CONFIG, agentDir, readConfig, saveConfig } from "./core/config.ts";
import { type LiveAgent, type RunInfo, formatAgents, formatRoutines, formatRunInfo, summary } from "./core/format.ts";
import { clip, gitInfo, Reporter } from "./core/heartbeat.ts";
import { installHooks } from "./core/install.ts";
import { openWeb } from "./core/web.ts";

export const RUN_DESCRIPTION =
	"Hand a task to the Clockwerk software factory: starts a workflow (scout, plan, build, review...) as a background process in the current repository. Agents with tools edit files there, so do not edit the same files meanwhile. Returns a run id at once; check it with clockwerk_status. Needs a repo set up with clockwerk.";
export const STATUS_DESCRIPTION =
	"Say how Clockwerk factory runs ended (passed or failed, with the error) and which pi agents are working now. Pass id for one run. Never returns code.";

export const ROUTINES_DESCRIPTION =
	"List the Clockwerk routines (repeating tasks): schedule, what runs, next and last run, status (ok, failing, paused...). Read-only; the user starts, pauses and resumes them with /clockwerk routine.";

export const ROUTINE_ADD_DESCRIPTION =
	"Schedule a repeating task as a Clockwerk routine. Pass the text of a complete routine file (name, schedule, [target] with agent/workflow/recipe and request, [budget]). The user sees it and must confirm; nothing is scheduled otherwise. Use it after the user agrees a task should repeat.";

export const NO_BINARY =
	'clockwerk-cli was not found. It ships with pi-clockwerk on linux, macOS and windows x64/arm64 (reinstall the plugin), or install it with: cargo install clockwerk-cli --locked, or set "binary" in clockwerk.json.';

const WIDGET = "clockwerk";
const TICK_MS = 2000;
const REFRESH_MS = 5000;

export const statusText = (c: Config, agents: LiveAgent[], running: number, hasBinary = true): string =>
	!c.enabled ? "clockwerk: off" : !hasBinary ? "clockwerk: no binary" : `clockwerk: ${summary(agents)}${running > 0 ? ` · ${running} run${running === 1 ? "" : "s"}` : ""}`;

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

type UI = { notify(m: string, level?: string): void; setStatus(k: string, t: string | undefined): void; setWidget?(k: string, c: string[] | undefined): void };
interface Ctx {
	cwd: string;
	ui: UI;
	model?: { provider?: string; id?: string };
	sessionManager: { getSessionId(): string };
	getContextUsage?(): { tokens: number | null } | undefined;
}

export default function (pi: ExtensionAPI) {
	let config: Config = { ...DEFAULT_CONFIG };
	let reporter: Reporter | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let watching = false;
	let ui: UI | undefined;
	let sessionId = "";
	let cwd = process.cwd();
	let agents: LiveAgent[] = [];
	let running = 0;
	let refreshing = false;
	let lastRefresh = 0;

	const binary = (): ResolvedBinary | undefined => resolveBinary(config.binary);

	/** Hooks must never throw. */
	const safe =
		<A extends unknown[]>(fn: (...a: A) => Promise<unknown> | unknown) =>
		async (...a: A): Promise<undefined> => {
			try {
				await fn(...a);
			} catch {
				// fail open
			}
			return undefined;
		};

	const draw = () => {
		if (!ui) return;
		const hasBinary = !!binary();
		ui.setStatus("clockwerk", config.enabled && config.showStatus ? statusText(config, agents, running, hasBinary) : "");
		ui.setWidget?.(WIDGET, config.enabled && watching && hasBinary ? formatAgents(agents, Date.now(), sessionId) : undefined);
	};

	/** Ask the binary, then redraw. One call at a time; a missing binary or a failed call keeps the last picture. */
	const refresh = async () => {
		if (refreshing) return;
		refreshing = true;
		try {
			const bin = binary();
			if (config.enabled && bin) {
				const live = await cli.live(bin.path);
				if (live.ok) agents = live.data;
				const runs = await cli.runList(bin.path, 20, { cwd });
				if (runs.ok) running = runs.data.filter((r) => r.status === "running").length;
			}
			lastRefresh = Date.now();
			draw();
		} finally {
			refreshing = false;
		}
	};

	const stopTimer = () => {
		if (timer) clearInterval(timer);
		timer = undefined;
	};

	/** Hand a heartbeat to the binary; without one nothing is reported (the status line says "no binary"). */
	const send = async (args: string[]): Promise<boolean> => {
		const bin = binary();
		return bin ? (await cli.heartbeat(bin.path, args)).ok : false;
	};

	const startReporting = async (ctx: Ctx) => {
		ui = ctx.ui;
		cwd = ctx.cwd;
		sessionId = ctx.sessionManager.getSessionId();
		const git = await gitInfo(ctx.cwd);
		reporter = new Reporter(send, {
			session: sessionId,
			pid: process.pid,
			cwd: ctx.cwd,
			repo: git.repo,
			branch: git.branch,
			model: ctx.model?.provider && ctx.model.id ? `${ctx.model.provider}/${ctx.model.id}` : (ctx.model?.id ?? ""),
			...(process.env.CLOCKWERK_RUN_ID ? { runId: process.env.CLOCKWERK_RUN_ID.slice(0, 100) } : {}),
			...(process.env.CLOCKWERK_AGENT ? { agent: process.env.CLOCKWERK_AGENT.slice(0, 100) } : {}),
		});
		await reporter.update();
		stopTimer();
		timer = setInterval(
			safe(async () => {
				if (reporter && Date.now() - reporter.current.lastSeen >= (config.staleSeconds / 3) * 1000) await reporter.touch();
				if (Date.now() - lastRefresh >= REFRESH_MS) await refresh();
			}),
			TICK_MS,
		);
		timer.unref();
		await refresh();
	};

	const stopReporting = async () => {
		stopTimer();
		const r = reporter;
		reporter = undefined;
		await r?.stop();
	};

	/** The binary, or an Error saying how to get it. */
	const need = (): ResolvedBinary => {
		const b = binary();
		if (!b) throw new Error(NO_BINARY);
		return b;
	};

	const runLines = async (r: RunInfo): Promise<string[]> => [formatRunInfo(r, Date.now()), ...(r.status === "failed" && r.error ? [`  ${r.error.split("\n").slice(-5).join("\n  ")}`] : [])];

	/** For the tools: no binary starts a background build when `autoInstall` is on, else says how to get one. */
	const needOrInstall = async (): Promise<ResolvedBinary> => {
		const b = binary();
		if (b) return b;
		if (!config.autoInstall) throw new Error(NO_BINARY);
		const r = installHooks.start();
		throw new Error(r.ok ? `clockwerk-cli was not found; building it in the background (log: ${r.log}). Try again in a few minutes.` : r.message);
	};

	const launch = async (dir: string, workflow: string, request: string, key?: string): Promise<string> => {
		if (!config.enabled) throw new Error("clockwerk is off. Ask the user to run /clockwerk on.");
		const res = await cli.runStart((await needOrInstall()).path, workflow, request, { cwd: dir, key });
		if (!res.ok) throw new Error(res.error);
		return `${res.data.reused ? `Already started: ${workflow} is ${res.data.run_id}` : `Started ${workflow} as ${res.data.run_id}`}. Do not edit the same files meanwhile; check with clockwerk_status.`;
	};

	const statusReport = async (dir: string, id?: string): Promise<string> => {
		const bin = (await needOrInstall()).path;
		const lines: string[] = [];
		if (id) {
			const r = await cli.runStatus(bin, id, { cwd: dir });
			if (!r.ok) throw new Error(r.error);
			lines.push(...(await runLines(r.data)));
		} else {
			const r = await cli.runList(bin, 5, { cwd: dir });
			if (r.ok) for (const run of r.data) lines.push(...(await runLines(run)));
			if (lines.length === 0) lines.push("no runs yet");
		}
		const live = await cli.live(bin);
		lines.push("", ...(live.ok ? formatAgents(live.data, Date.now(), sessionId) : [`agents unavailable: ${live.error}`]));
		return lines.join("\n");
	};

	pi.on(
		"session_start",
		safe(async (_event: unknown, ctx: Ctx) => {
			const { config: loaded, problem } = await readConfig();
			config = loaded;
			ui = ctx.ui;
			cwd = ctx.cwd;
			if (problem) ctx.ui.notify(`clockwerk: ${problem}; using the defaults`, "warning");
			if (config.enabled) await startReporting(ctx);
			else draw();
		}),
	);
	pi.on(
		"before_agent_start",
		safe((e: unknown) => reporter?.update({ state: "thinking", prompt: clip((e as { prompt?: unknown } | undefined)?.prompt) })),
	);
	pi.on(
		"agent_start",
		safe(() => reporter?.update({ state: "thinking" })),
	);
	pi.on(
		"tool_execution_start",
		safe((e: { toolName: string }) => reporter?.update({ state: "tool", tool: String(e?.toolName ?? ""), toolCalls: reporter.current.toolCalls + 1 })),
	);
	pi.on(
		"tool_execution_end",
		safe(() => reporter?.update({ state: "thinking", tool: "" })),
	);
	pi.on(
		"turn_end",
		safe((_e: unknown, ctx: Ctx) => reporter?.update({ turns: reporter.current.turns + 1, tokens: ctx?.getContextUsage?.()?.tokens ?? reporter.current.tokens })),
	);
	pi.on(
		"agent_settled",
		safe(() => reporter?.update({ state: "idle", tool: "" })),
	);
	pi.on(
		"session_shutdown",
		safe(async () => {
			await stopReporting();
			ui?.setWidget?.(WIDGET, undefined);
		}),
	);

	pi.registerTool({
		name: "clockwerk_run",
		label: "Clockwerk run",
		description: RUN_DESCRIPTION,
		parameters: Type.Object({
			workflow: Type.String({ description: "Workflow name, e.g. scout. See /clockwerk workflows." }),
			request: Type.String({ description: "What the factory should do, in plain words." }),
		}),
		async execute(id: string, params: { workflow: string; request: string }, _signal: unknown, _update: unknown, ctx: Ctx) {
			return text(await launch(ctx.cwd, params.workflow, params.request, id ? `pi-${id}` : undefined));
		},
	} as never);

	pi.registerTool({
		name: "clockwerk_status",
		label: "Clockwerk status",
		description: STATUS_DESCRIPTION,
		parameters: Type.Object({ id: Type.Optional(Type.String({ description: "A run id from clockwerk_run." })) }),
		async execute(_id: string, params: { id?: string }, _signal: unknown, _update: unknown, ctx: Ctx) {
			return text(await statusReport(ctx?.cwd ?? cwd, params?.id));
		},
	} as never);

	pi.registerTool({
		name: "clockwerk_routines",
		label: "Clockwerk routines",
		description: ROUTINES_DESCRIPTION,
		parameters: Type.Object({}),
		async execute(_id: string, _params: unknown, _signal: unknown, _update: unknown, ctx: Ctx) {
			const r = await cli.routines((await needOrInstall()).path, { cwd: ctx?.cwd ?? cwd });
			if (!r.ok) throw new Error(r.error);
			return text(formatRoutines(r.data, Date.now()).join("\n"));
		},
	} as never);

	pi.registerTool({
		name: "clockwerk_routine_add",
		label: "Clockwerk routine add",
		description: ROUTINE_ADD_DESCRIPTION,
		parameters: Type.Object({ toml: Type.String({ description: "The complete text of the routine file." }) }),
		async execute(_id: string, params: { toml: string }, _signal: unknown, _update: unknown, ctx: Ctx & { ui: { confirm?: (t: string, m: string) => Promise<boolean> } }) {
			const body = String(params?.toml ?? "").trim();
			if (!body) throw new Error("The routine text is empty.");
			if (!config.enabled) throw new Error("clockwerk is off. Ask the user to run /clockwerk on.");
			const bin = (await needOrInstall()).path;
			// the person decides: no dialog available means no routine
			const ok = await ctx.ui.confirm?.("Schedule this routine?", body.slice(0, 1500));
			if (!ok) throw new Error("The user did not confirm, so nothing was scheduled.");
			const dir = await mkdtemp(join(tmpdir(), "clockwerk-routine-"));
			try {
				const file = join(dir, "routine.toml");
				await writeFile(file, `${body}\n`, "utf8");
				const r = await cli.routineAdd(bin, file, { cwd: ctx.cwd });
				if (!r.ok) throw new Error(r.error);
				return text(`Scheduled: ${r.data.created}`);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
	} as never);

	pi.registerCommand("clockwerk", {
		description: "Clockwerk: status, agents, watch, runs, workflows, run, kill, doctor, open, on, off, help",
		getArgumentCompletions: (prefix: string) => completions(prefix),
		handler: async (args: string, ctx: Ctx) => {
			const cmd = parseCommand(args);
			ui = ctx.ui;
			cwd = ctx.cwd;
			const say = (t: string, level = "info") => ctx.ui.notify(t, level);
			try {
				switch (cmd.kind) {
					case "status": {
						await refresh();
						const b = binary();
						say(`${statusText(config, agents, running, !!b)}\nbinary: ${b ? `${b.source} (${b.path})` : "none"} · stale after ${config.staleSeconds}s`, b ? "info" : "warning");
						return;
					}
					case "on":
					case "off": {
						config.enabled = cmd.kind === "on";
						try {
							await saveConfig(config);
						} catch (error) {
							say(`clockwerk: could not save the setting (${(error as Error)?.message ?? String(error)}); it applies to this session only`, "warning");
						}
						if (config.enabled) await startReporting(ctx);
						else {
							await stopReporting();
							draw();
						}
						say(`clockwerk ${config.enabled ? "on" : "off"}`);
						return;
					}
					case "agents": {
						const live = await cli.live(need().path);
						if (!live.ok) throw new Error(live.error);
						agents = live.data;
						say(formatAgents(agents, Date.now(), sessionId).join("\n"));
						return;
					}
					case "watch":
						watching = !watching;
						await refresh();
						draw();
						say(`clockwerk: live list ${watching ? "shown" : "hidden"}`);
						return;
					case "runs": {
						const r = await cli.runList(need().path, 10, { cwd: ctx.cwd });
						if (!r.ok) throw new Error(r.error);
						say(r.data.length ? r.data.map((x) => formatRunInfo(x, Date.now())).join("\n") : "no runs yet");
						return;
					}
					case "workflows": {
						const bin = need().path;
						const w = await cli.workflows(bin);
						if (!w.ok) throw new Error(w.error);
						const lines = w.data.map((x) => `${x.name} — ${x.description}${x.example ? `\n    e.g. ${x.example}` : ""}`);
						// your own recipes, run as `recipe:<name>`; a failing recipe list must not hide the built-ins
						const rec = await cli.recipes(bin, { cwd: ctx.cwd });
						if (rec.ok) for (const r of rec.data) lines.push(`recipe:${r.name} — ${r.description || r.steps.map((s) => s.name).join(" → ")}${r.read_only ? " (read-only)" : ""}`);
						else lines.push(`recipes unavailable: ${rec.error}`);
						say(lines.join("\n"));
						return;
					}
					case "run":
						say(await launch(ctx.cwd, cmd.workflow, cmd.request));
						return;
					case "kill": {
						const r = await cli.runKill(need().path, cmd.id, { cwd: ctx.cwd });
						if (!r.ok) return say(r.error, "warning");
						say(r.data.killed ? `stopped ${cmd.id}` : `${cmd.id} was not running`, r.data.killed ? "info" : "warning");
						return;
					}
					case "logs": {
						const r = await cli.runLogs(need().path, cmd.id, 30, { cwd: ctx.cwd });
						if (!r.ok) return say(r.error, "warning");
						say(r.data.lines.length ? r.data.lines.join("\n") : `${cmd.id} has printed nothing`);
						return;
					}
					case "decide": {
						const r = await (cmd.approve ? cli.runApprove(need().path, cmd.id, { cwd: ctx.cwd }) : cli.runReject(need().path, cmd.id, { cwd: ctx.cwd }));
						if (!r.ok) return say(r.error, "warning");
						say(`${cmd.approve ? "approved" : "rejected"} ${cmd.id}`);
						return;
					}
					case "routines": {
						const r = await cli.routines(need().path, { cwd: ctx.cwd });
						if (!r.ok) throw new Error(r.error);
						say(formatRoutines(r.data, Date.now()).join("\n"));
						return;
					}
					case "routine": {
						const bin = need().path;
						const o = { cwd: ctx.cwd };
						if (cmd.action === "run") {
							const r = await cli.routineRun(bin, cmd.name, o);
							if (!r.ok) return say(r.error, "warning");
							return say(`started ${cmd.name} as ${r.data.run_id}`);
						}
						const r = await (cmd.action === "pause" ? cli.routinePause(bin, cmd.name, o) : cli.routineResume(bin, cmd.name, o));
						if (!r.ok) return say(r.error, "warning");
						return say(`${cmd.action === "pause" ? "paused" : "resumed"} ${cmd.name}`);
					}
					case "doctor": {
						const d = await cli.doctor(need().path, { cwd: ctx.cwd });
						if (!d.ok) throw new Error(d.error);
						const mark = (b: boolean) => (b ? "ok" : "MISSING");
						say([`clockwerk-cli ${d.data.version} (${binary()?.source})`, `models: ${mark(d.data.models)}`, `repository set up: ${mark(d.data.stamped)}`, `database: ${mark(d.data.database)}`, `heartbeat directory: ${mark(d.data.live_dir)}`, ...d.data.problems.map((p) => `! ${p}`)].join("\n"), d.data.problems.length ? "warning" : "info");
						return;
					}
					case "open": {
						const res = await openWeb(join(agentDir(), "clockwerk", "web"));
						say(res.ok ? `opened ${res.url}${res.started ? " (started clockwerk-web)" : ""}` : res.error, res.ok ? "info" : "warning");
						return;
					}
					case "install": {
						const b = binary();
						if (b) return say(`clockwerk-cli is already available: ${b.source} (${b.path})`);
						const plan = installHooks.plan();
						if (!plan) return say("cargo was not found. Install Rust from https://rustup.rs, then run /clockwerk install again.", "warning");
						if (!config.autoInstall) {
							const ok = await (ctx.ui as unknown as { confirm?: (t: string, m: string) => Promise<boolean> }).confirm?.("Install clockwerk-cli?", `Runs: ${plan.cmd} ${plan.args.join(" ")}\nFrom: ${plan.from}\nIt builds in the background and takes a few minutes.`);
							if (!ok) return say("not installed", "warning");
						}
						const r = installHooks.start();
						say(r.ok ? `building clockwerk-cli in the background; log: ${r.log}` : r.message, r.ok ? "info" : "warning");
						return;
					}
					case "help":
						say(HELP.join("\n"));
						return;
					case "invalid":
						say(cmd.message, "warning");
						return;
				}
			} catch (e) {
				say(`clockwerk: ${(e as Error)?.message ?? String(e)}`, "warning");
			}
		},
	} as never);
}
