/** A fake `pi` and contexts, so tests drive the extension the way pi would. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ext from "../extensions/clockwerk.ts";
import { agentDir } from "../extensions/core/config.ts";

type Handler = (event: any, ctx: any) => Promise<any> | any;
export type Command = { description: string; handler: (args: string, ctx: any) => Promise<void>; getArgumentCompletions: (p: string) => { value: string; label: string }[] | null };
export type Tool = { name: string; description: string; parameters: unknown; execute: (id: string, params: any, signal: unknown, update: unknown, ctx: any) => Promise<{ content: { type: string; text: string }[] }> };

export function load() {
	const hooks: Record<string, Handler> = {};
	const commands: Record<string, Command> = {};
	const tools: Record<string, Tool> = {};
	ext({
		on: (n: string, h: Handler) => (hooks[n] = h),
		registerCommand: (n: string, c: Command) => (commands[n] = c),
		registerTool: (t: Tool) => (tools[t.name] = t),
	} as any);
	return { hooks, commands, tools };
}

/** A context that records notifications, the status line and the widget. */
export function fakeCtx(o: { cwd?: string; session?: string; tokens?: number | null } = {}) {
	const notes: [string, string][] = [];
	const status: Record<string, string> = {};
	const widgets: Record<string, string[] | undefined> = {};
	return {
		notes,
		status,
		widgets,
		cwd: o.cwd ?? tmp("cwd-"),
		model: { provider: "prov", id: "mod" },
		sessionManager: { getSessionId: () => o.session ?? "sess-1" },
		getContextUsage: () => ({ tokens: o.tokens === undefined ? 1234 : o.tokens }),
		ui: {
			notify: (m: string, level: string) => notes.push([m, level]),
			setStatus: (k: string, t: string) => (status[k] = t),
			setWidget: (k: string, c: string[] | undefined) => (widgets[k] = c),
		},
	};
}

export const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

/** Forget everything a previous test left in the (temporary) agent dir. */
export function resetAgentDir() {
	rmSync(join(agentDir(), "clockwerk"), { recursive: true, force: true });
	rmSync(join(agentDir(), "clockwerk.json"), { force: true });
}

export function writeConfig(c: Record<string, unknown>) {
	mkdirSync(agentDir(), { recursive: true });
	writeFileSync(join(agentDir(), "clockwerk.json"), JSON.stringify(c));
}

/** A `#!/bin/sh` stand-in for the clockwerk binary: `workflow list` prints the list, anything else runs `body`. */
export function fakeBinary(body: string, workflows = '[{"name":"scout","description":"map code","example":"scout it"}]') {
	const bin = join(tmp("bin-"), "clockwerk");
	writeFileSync(bin, `#!/bin/sh\nif [ "$1" = workflow ] && [ "$2" = list ]; then echo '${workflows}'; exit 0; fi\n${body}\n`);
	chmodSync(bin, 0o755);
	return bin;
}

/** A repository the factory accepts. */
export function stampedRepo() {
	const d = tmp("repo-");
	mkdirSync(join(d, "clockwerk", "clockwerk_config"), { recursive: true });
	writeFileSync(join(d, "clockwerk", "clockwerk_config", "clockwerk.config.yaml"), "");
	return d;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(fn: () => Promise<boolean> | boolean, ms = 5000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await fn()) return;
		await sleep(30);
	}
	throw new Error("condition not met in time");
}
