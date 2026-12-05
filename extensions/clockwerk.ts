/**
 * pi-clockwerk: Dashboard of every pi agent at work, and a bridge that hands tasks to the Clockwerk software factory
 *
 * Pure logic lives in core/ and command/ (tested directly). This file only wires it to pi:
 * heartbeat hooks, the clockwerk_run / clockwerk_status tools, the /clockwerk command, the status line
 * and the live widget. Every hook fails open: a throwing handler would block the tool in pi.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { completions, HELP, parseCommand } from "./command/parse.ts";
import { resolveBinary } from "./core/binary.ts";
import { type Config, DEFAULT_CONFIG, readConfig, saveConfig } from "./core/config.ts";
import { clip, gitInfo, liveDir, Reporter } from "./core/heartbeat.ts";
import { formatAgents, type LiveAgent, summary } from "./core/format.ts";
import { pidAlive, readLive } from "./core/live.ts";
import { findRun, formatRun, isStamped, killRun, listRuns, listWorkflows, runsDir, startRun, tail } from "./core/runs.ts";

export const RUN_DESCRIPTION =
	"Hand a task to the Clockwerk software factory: starts a workflow (scout, plan, build, review...) as a background process in the current repository. Agents with tools edit files there, so do not edit the same files meanwhile. Returns a run id at once; check it with clockwerk_status. Needs a repo set up with clockwerk.";
export const STATUS_DESCRIPTION =
	"Say how Clockwerk factory runs ended (passed or failed, with the last error lines) and which pi agents are working now. Pass id for one run. Never returns code.";

const WIDGET = "clockwerk";
const TICK_MS = 2000;

export const statusText = (c: Config, agents: LiveAgent[], running: number): string =>
	c.enabled ? `clockwerk: ${summary(agents)}${running > 0 ? ` · ${running} run${running === 1 ? "" : "s"}` : ""}` : "clockwerk: off";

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

	const binary = () => resolveBinary(config.binary).path;
	const live = () => readLive(liveDir(), { now: Date.now(), staleMs: config.staleSeconds * 1000 });
	const runsRunning = async () => (await listRuns(runsDir(), pidAlive, 50)).filter((r) => r.state === "running").length;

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

	const refresh = async () => {
		if (!ui) return;
		if (!config.enabled) {
			ui.setStatus("clockwerk", "");
			ui.setWidget?.(WIDGET, undefined);
			return;
		}
		const agents = await live();
		if (config.showStatus) ui.setStatus("clockwerk", statusText(config, agents, await runsRunning()));
		else ui.setStatus("clockwerk", "");
		ui.setWidget?.(WIDGET, watching ? formatAgents(agents, Date.now(), sessionId) : undefined);
	};

	const stopTimer = () => {
		if (timer) clearInterval(timer);
		timer = undefined;
	};

	const startReporting = async (ctx: Ctx) => {
		ui = ctx.ui;
		sessionId = ctx.sessionManager.getSessionId();
		const git = await gitInfo(ctx.cwd);
		reporter = new Reporter(liveDir(), {
			session: sessionId,
			pid: process.pid,
			cwd: ctx.cwd,
			repo: git.repo,
			branch: git.branch,
			model: ctx.model?.provider && ctx.model.id ? `${ctx.model.provider}/${ctx.model.id}` : (ctx.model?.id ?? ""),
		});
		await reporter.update();
		stopTimer();
		timer = setInterval(
			safe(async () => {
				if (reporter && Date.now() - reporter.current.lastSeen >= (config.staleSeconds / 3) * 1000) await reporter.touch();
				await refresh();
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

	/** Shared by the tool and the command: every refusal is an Error with an instruction. */
	const launch = async (cwd: string, workflow: string, request: string): Promise<string> => {
		if (!config.enabled) throw new Error("clockwerk is off. Ask the user to run /clockwerk on.");
		if (!isStamped(cwd)) throw new Error(`${cwd} has no clockwerk config. Set the repository up first (see the clockwerk docs), then retry.`);
		const known = await listWorkflows(binary());
		if (known.length > 0 && !known.some((w) => w.name === workflow)) throw new Error(`Unknown workflow "${workflow}". Available: ${known.map((w) => w.name).join(", ")}.`);
		const run = await startRun(runsDir(), { binary: binary(), workflow, request, cwd });
		return `Started ${workflow} as ${run.id}. Do not edit the same files meanwhile; check with clockwerk_status.`;
	};

	const statusReport = async (id?: string): Promise<string> => {
		const dir = runsDir();
		const lines: string[] = [];
		const statuses = id ? [await findRun(dir, id, pidAlive)].filter((s) => !!s) : await listRuns(dir, pidAlive, 5);
		if (id && statuses.length === 0) throw new Error(`No run "${id}". Use clockwerk_status without id to list runs.`);
		for (const s of statuses) {
			lines.push(formatRun(s, Date.now()));
			if (s.state === "failed") {
				const err = await tail(dir, s.run.id);
				if (err) lines.push(...err.split("\n").map((l) => `  ${l}`));
			}
		}
		if (statuses.length === 0) lines.push("no runs yet");
		lines.push("", ...formatAgents(await live(), Date.now(), sessionId));
		return lines.join("\n");
	};

	pi.on(
		"session_start",
		safe(async (_event: unknown, ctx: Ctx) => {
			const { config: loaded, problem } = await readConfig();
			config = loaded;
			ui = ctx.ui;
			if (problem) ctx.ui.notify(`clockwerk: ${problem}; using the defaults`, "warning");
			if (config.enabled) await startReporting(ctx);
			else await refresh();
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
		async execute(_id: string, params: { workflow: string; request: string }, _signal: unknown, _update: unknown, ctx: Ctx) {
			return text(await launch(ctx.cwd, params.workflow, params.request));
		},
	} as never);

	pi.registerTool({
		name: "clockwerk_status",
		label: "Clockwerk status",
		description: STATUS_DESCRIPTION,
		parameters: Type.Object({ id: Type.Optional(Type.String({ description: "A run id from clockwerk_run." })) }),
		async execute(_id: string, params: { id?: string }) {
			return text(await statusReport(params?.id));
		},
	} as never);

	pi.registerCommand("clockwerk", {
		description: "Clockwerk: status, agents, watch, runs, workflows, run, kill, on, off, help",
		getArgumentCompletions: (prefix: string) => completions(prefix),
		handler: async (args: string, ctx: Ctx) => {
			const cmd = parseCommand(args);
			ui = ctx.ui;
			const say = (t: string, level = "info") => ctx.ui.notify(t, level);
			try {
				switch (cmd.kind) {
					case "status": {
						const agents = await live();
						say(`${statusText(config, agents, await runsRunning())}\nbinary: ${resolveBinary(config.binary).source} (${binary()}) · stale after ${config.staleSeconds}s`);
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
						else await stopReporting();
						await refresh();
						say(`clockwerk ${config.enabled ? "on" : "off"}`);
						return;
					}
					case "agents":
						say(formatAgents(await live(), Date.now(), sessionId).join("\n"));
						return;
					case "watch":
						watching = !watching;
						await refresh();
						say(`clockwerk: live list ${watching ? "shown" : "hidden"}`);
						return;
					case "runs": {
						const runs = await listRuns(runsDir(), pidAlive);
						say(runs.length ? runs.map((r) => formatRun(r, Date.now())).join("\n") : "no runs yet");
						return;
					}
					case "workflows": {
						const w = await listWorkflows(binary());
						say(w.length ? w.map((x) => `${x.name} — ${x.description}${x.example ? `\n    e.g. ${x.example}` : ""}`).join("\n") : `no workflows: is "${binary()}" installed? (cargo install clockwerk --locked, or set "binary" in clockwerk.json)`, w.length ? "info" : "warning");
						return;
					}
					case "run":
						say(await launch(ctx.cwd, cmd.workflow, cmd.request));
						return;
					case "kill": {
						const s = await findRun(runsDir(), cmd.id, pidAlive);
						if (!s) return say(`no run "${cmd.id}" (see /clockwerk runs)`, "warning");
						if (s.state !== "running") return say(`${cmd.id} is not running (${s.state})`, "warning");
						say(killRun(s.run) ? `asked ${cmd.id} to stop` : `could not stop ${cmd.id}`);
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

