/** `/clockwerk ...`: parsing and argument completion. Pure: the handler in clockwerk.ts acts on the result. */

export type Command =
	| { kind: "status" }
	| { kind: "on" }
	| { kind: "off" }
	| { kind: "agents" }
	| { kind: "watch" }
	| { kind: "runs" }
	| { kind: "workflows" }
	| { kind: "doctor" }
	| { kind: "open" }
	| { kind: "install" }
	| { kind: "routines" }
	| { kind: "logs"; id: string }
	| { kind: "decide"; approve: boolean; id: string }
	| { kind: "routine"; action: "run" | "pause" | "resume"; name: string }
	| { kind: "run"; workflow: string; request: string }
	| { kind: "kill"; id: string }
	| { kind: "help" }
	| { kind: "invalid"; message: string };

export const USAGE = "Usage: /clockwerk [status] · agents · watch · runs · workflows · run <workflow> <request> · kill <id> · logs <id> · approve <id> · reject <id> · routines · routine run|pause|resume <name> · doctor · open · install · on · off · help";

export const HELP: string[] = [
	"/clockwerk — agents at work and factory runs",
	"/clockwerk agents — every pi session reporting, what it is doing",
	"/clockwerk watch — show or hide the live agent list above the editor",
	"/clockwerk runs — recent factory runs and how they ended",
	"/clockwerk workflows — workflows the clockwerk binary offers",
	"/clockwerk run scout \"map where auth is handled; change nothing\" — start a factory run",
	"/clockwerk kill <run id> — stop a running factory run",
	"/clockwerk logs <run id> — the last lines a run printed",
	"/clockwerk approve|reject <run id> — answer a run that is waiting for your yes before a commit",
	"/clockwerk routines — repeating tasks: schedule, what runs, next and last run, status",
	"/clockwerk routine run|pause|resume <name> — fire a routine now, stop it, or let it fire again",
	"/clockwerk doctor — check the binary, pi, this repository and the heartbeat directory",
	"/clockwerk open — open the web view of every agent (needs clockwerk-web)",
	"/clockwerk install — build clockwerk-cli with cargo when no binary came with the plugin",
	"/clockwerk on | off — report this session and offer the tools, or not",
];

const RUN_USAGE = 'Usage: /clockwerk run <workflow> <request>   e.g. /clockwerk run scout "map where auth is handled; change nothing"';

export function parseCommand(args: string | undefined): Command {
	const text = (args ?? "").trim();
	const [cmd, ...rest] = text.split(/\s+/).filter(Boolean);
	switch (cmd?.toLowerCase()) {
		case undefined:
		case "status":
			return { kind: "status" };
		case "on":
		case "enable":
			return { kind: "on" };
		case "off":
		case "disable":
			return { kind: "off" };
		case "agents":
			return { kind: "agents" };
		case "watch":
			return { kind: "watch" };
		case "runs":
			return { kind: "runs" };
		case "workflows":
			return { kind: "workflows" };
		case "doctor":
			return { kind: "doctor" };
		case "open":
			return { kind: "open" };
		case "install":
			return { kind: "install" };
		case "logs": {
			const id = rest[0];
			if (id && /^[A-Za-z0-9_-]{1,64}$/.test(id)) return { kind: "logs", id };
			return { kind: "invalid", message: "Usage: /clockwerk logs <run id>   (ids: /clockwerk runs)" };
		}
		case "approve":
		case "reject": {
			const id = rest[0];
			if (id && /^[A-Za-z0-9_-]{1,64}$/.test(id)) return { kind: "decide", approve: cmd.toLowerCase() === "approve", id };
			return { kind: "invalid", message: `Usage: /clockwerk ${cmd.toLowerCase()} <run id>   (ids: /clockwerk runs)` };
		}
		case "routines":
			return { kind: "routines" };
		case "routine": {
			const action = rest[0]?.toLowerCase();
			const name = rest[1];
			if ((action === "run" || action === "pause" || action === "resume") && name && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) return { kind: "routine", action, name };
			return { kind: "invalid", message: "Usage: /clockwerk routine run|pause|resume <name>   (names: /clockwerk routines)" };
		}
		case "run": {
			const afterCmd = text.slice(cmd.length).trim();
			const workflow = rest[0];
			if (!workflow || !/^(recipe:[a-z0-9][a-z0-9_-]{0,63}|[a-z][a-z0-9-]{0,40})$/.test(workflow)) return { kind: "invalid", message: RUN_USAGE };
			let request = afterCmd.slice(workflow.length).trim();
			if (request.length >= 2 && request.startsWith('"') && request.endsWith('"')) request = request.slice(1, -1).trim();
			return request ? { kind: "run", workflow, request } : { kind: "invalid", message: RUN_USAGE };
		}
		case "kill":
			return rest[0] ? { kind: "kill", id: rest[0] } : { kind: "invalid", message: "Usage: /clockwerk kill <run id>   (ids: /clockwerk runs)" };
		case "help":
		case "?":
			return { kind: "help" };
		default:
			return { kind: "invalid", message: `Unknown option "${cmd}". ${USAGE}` };
	}
}

export interface CompletionItem {
	value: string;
	/** Required by pi: it calls `label.endsWith(...)` when applying a completion. */
	label: string;
	description?: string;
}

const TOP_LEVEL: CompletionItem[] = [
	{ value: "status", label: "status", description: "Show whether Clockwerk is on and what is running" },
	{ value: "agents", label: "agents", description: "Every pi session reporting, and what it is doing" },
	{ value: "watch", label: "watch", description: "Show or hide the live agent list" },
	{ value: "runs", label: "runs", description: "Recent factory runs and how they ended" },
	{ value: "workflows", label: "workflows", description: "Workflows the clockwerk binary offers" },
	{ value: "run ", label: "run", description: "Start a factory run: /clockwerk run <workflow> <request>" },
	{ value: "kill ", label: "kill", description: "Stop a running factory run: /clockwerk kill <run id>" },
	{ value: "logs ", label: "logs", description: "The last lines a run printed: /clockwerk logs <run id>" },
	{ value: "approve ", label: "approve", description: "Let a run that waits for your yes go on: /clockwerk approve <run id>" },
	{ value: "reject ", label: "reject", description: "Stop a run that waits for your yes: /clockwerk reject <run id>" },
	{ value: "routines", label: "routines", description: "Repeating tasks: schedule, status, next and last run" },
	{ value: "routine ", label: "routine", description: "Fire, pause or resume a routine: /clockwerk routine run|pause|resume <name>" },
	{ value: "doctor", label: "doctor", description: "Check the binary, pi, this repository and the heartbeat directory" },
	{ value: "open", label: "open", description: "Open the web view of every agent" },
	{ value: "install", label: "install", description: "Build clockwerk-cli with cargo when none came with the plugin" },
	{ value: "on", label: "on", description: "Report this session and offer the tools" },
	{ value: "off", label: "off", description: "Stop reporting and hide the tools" },
	{ value: "help", label: "help", description: "Show every command with examples" },
];

/** `prefix` is the whole argument text typed so far (pi replaces it with `value`). */
export function completions(prefix: string, workflows: string[] = []): CompletionItem[] | null {
	const text = (prefix ?? "").replace(/^\s+/, "").toLowerCase();
	if (text.startsWith("run ")) {
		const partial = text.slice(4);
		if (/\s/.test(partial)) return null;
		const out = workflows.filter((n) => n.toLowerCase().startsWith(partial)).map((name) => ({ value: `run ${name} `, label: name }));
		return out.length ? out : null;
	}
	const out = TOP_LEVEL.filter((i) => i.value.startsWith(text));
	return out.length > 0 ? out : null;
}
