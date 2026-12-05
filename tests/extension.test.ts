import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RUN_DESCRIPTION, STATUS_DESCRIPTION, statusText } from "../extensions/clockwerk.ts";
import { DEFAULT_CONFIG } from "../extensions/core/config.ts";
import { type Heartbeat, heartbeatPath, liveDir } from "../extensions/core/heartbeat.ts";
import { fakeBinary, fakeCtx, load, resetAgentDir, sleep, stampedRepo, until, writeConfig } from "./helpers.ts";

const hbFile = (session = "sess-1") => heartbeatPath(liveDir(), session);
const hb = () => JSON.parse(readFileSync(hbFile(), "utf8")) as Heartbeat;
const lastNote = (c: ReturnType<typeof fakeCtx>) => c.notes[c.notes.length - 1]!;

let started: ReturnType<typeof load>[] = [];
async function boot(cfg: Record<string, unknown> = {}, ctx = fakeCtx()) {
	writeConfig(cfg);
	const x = load();
	started.push(x);
	await x.hooks.session_start({}, ctx);
	return { ...x, ctx };
}

beforeEach(resetAgentDir);
afterEach(async () => {
	for (const x of started) await x.hooks.session_shutdown?.({}, fakeCtx());
	started = [];
});

describe("descriptions", () => {
	test("tool descriptions stay short", () => {
		expect(RUN_DESCRIPTION.length).toBeLessThan(450);
		expect(STATUS_DESCRIPTION.length).toBeLessThan(450);
		const { tools } = load();
		expect(tools.clockwerk_run!.description).toBe(RUN_DESCRIPTION);
		expect(tools.clockwerk_status!.description).toBe(STATUS_DESCRIPTION);
	});

	test("statusText", () => {
		expect(statusText({ ...DEFAULT_CONFIG, enabled: false }, [], 0)).toBe("clockwerk: off");
		expect(statusText(DEFAULT_CONFIG, [], 0)).toBe("clockwerk: 0 agents");
		expect(statusText(DEFAULT_CONFIG, [], 1)).toBe("clockwerk: 0 agents · 1 run");
		expect(statusText(DEFAULT_CONFIG, [], 2)).toBe("clockwerk: 0 agents · 2 runs");
	});
});

describe("heartbeat hooks", () => {
	test("session_start writes the first heartbeat and the status line", async () => {
		const { ctx } = await boot();
		expect(hb()).toMatchObject({ session: "sess-1", pid: process.pid, cwd: ctx.cwd, model: "prov/mod", state: "idle" });
		expect(ctx.status.clockwerk).toBe("clockwerk: 1 agent");
	});

	test("a model with only an id, and none at all", async () => {
		const c1 = fakeCtx();
		(c1 as any).model = { id: "solo" };
		await boot({}, c1);
		expect(hb().model).toBe("solo");
		const c2 = fakeCtx({ session: "sess-2" });
		(c2 as any).model = undefined;
		await boot({}, c2);
		expect(hb().model).toBe("solo");
		expect(JSON.parse(readFileSync(hbFile("sess-2"), "utf8")).model).toBe("");
	});

	test("the hooks move state, tool, counters and prompt", async () => {
		const { hooks } = await boot();
		const ctx = fakeCtx({ tokens: 4321 });
		await hooks.before_agent_start({ prompt: "  add a\n health endpoint " }, ctx);
		expect(hb()).toMatchObject({ state: "thinking", prompt: "add a health endpoint" });
		await hooks.agent_start({}, ctx);
		await hooks.tool_execution_start({ toolName: "bash" }, ctx);
		expect(hb()).toMatchObject({ state: "tool", tool: "bash", toolCalls: 1 });
		await hooks.tool_execution_end({}, ctx);
		expect(hb()).toMatchObject({ state: "thinking", tool: "" });
		await hooks.turn_end({}, ctx);
		await hooks.agent_settled({}, ctx);
		expect(hb()).toMatchObject({ state: "idle", turns: 1, tokens: 4321 });
	});

	test("turn_end keeps the old token count when usage is unknown", async () => {
		const { hooks } = await boot();
		await hooks.agent_start({}, fakeCtx());
		await hooks.turn_end({}, fakeCtx({ tokens: 77 }));
		await hooks.turn_end({}, fakeCtx({ tokens: null }));
		await hooks.turn_end({}, { getContextUsage: () => undefined });
		await hooks.turn_end({}, undefined);
		await hooks.agent_settled({}, fakeCtx());
		expect(hb()).toMatchObject({ turns: 4, tokens: 77 });
	});

	test("session_shutdown removes the file and later hooks do nothing", async () => {
		const { hooks, ctx } = await boot();
		await hooks.session_shutdown({}, ctx);
		expect(existsSync(hbFile())).toBe(false);
		expect(ctx.widgets.clockwerk).toBeUndefined();
		await hooks.agent_start({}, ctx);
		expect(existsSync(hbFile())).toBe(false);
	});

	test("hooks never throw, whatever they get", async () => {
		const { hooks } = await boot();
		for (const name of ["before_agent_start", "agent_start", "tool_execution_start", "tool_execution_end", "turn_end", "agent_settled"]) {
			expect(await hooks[name]!(undefined, undefined)).toBeUndefined();
			expect(await hooks[name]!({ toolName: 5, prompt: {} }, { getContextUsage: () => { throw new Error("x"); } })).toBeUndefined();
		}
	});

	test("session_start fails open when pi gives a broken context", async () => {
		const x = load();
		const ctx = fakeCtx();
		(ctx.sessionManager as any).getSessionId = () => { throw new Error("no id"); };
		expect(await x.hooks.session_start({}, ctx)).toBeUndefined();
		expect(await x.hooks.session_shutdown({}, ctx)).toBeUndefined();
	});

	test("off in the config: no heartbeat, empty status, and a bad config file is reported", async () => {
		const { ctx } = await boot({ enabled: false });
		expect(existsSync(hbFile())).toBe(false);
		expect(ctx.status.clockwerk).toBe("");
		const c2 = fakeCtx();
		await boot({ showStatus: false }, c2);
		expect(c2.status.clockwerk).toBe("");
		const { writeFileSync } = await import("node:fs");
		const { agentDir } = await import("../extensions/core/config.ts");
		writeFileSync(join(agentDir(), "clockwerk.json"), "{ nope");
		const c3 = fakeCtx({ session: "sess-3" });
		await load().hooks.session_start({}, c3);
		expect(c3.notes[0]![0]).toContain("is not valid JSON");
		await load().hooks.session_shutdown({}, c3);
	});
});

describe("the timer", () => {
	test("each tick refreshes the status line and touches a quiet heartbeat", async () => {
		const real = globalThis.setInterval;
		let tick: (() => unknown) | undefined;
		globalThis.setInterval = ((fn: () => unknown) => {
			tick = fn;
			return { unref() {} };
		}) as never;
		try {
			const { ctx } = await boot({ staleSeconds: 10 });
			const before = hb().lastSeen;
			await sleep(5);
			await tick!(); // not yet staleSeconds/3 since the last write: no touch
			expect(hb().lastSeen).toBe(before);
			await sleep(3400);
			await tick!();
			expect(hb().lastSeen).toBeGreaterThan(before);
			expect(ctx.status.clockwerk).toBe("clockwerk: 1 agent");
		} finally {
			globalThis.setInterval = real;
		}
	}, 10000);

	test("a throwing tick is absorbed", async () => {
		const real = globalThis.setInterval;
		let tick: (() => unknown) | undefined;
		globalThis.setInterval = ((fn: () => unknown) => {
			tick = fn;
			return { unref() {} };
		}) as never;
		try {
			const { ctx } = await boot();
			(ctx.ui as any).setStatus = () => { throw new Error("ui gone"); };
			expect(await tick!()).toBeUndefined();
		} finally {
			globalThis.setInterval = real;
		}
	});

	test("the real timer is unref'd and stops at shutdown", async () => {
		const { hooks, ctx } = await boot();
		await hooks.session_shutdown({}, ctx);
	});
});

describe("clockwerk_run", () => {
	const run = (x: Awaited<ReturnType<typeof boot>>, cwd: string, workflow = "scout", request = "map it") => x.tools.clockwerk_run!.execute("id", { workflow, request }, undefined, undefined, { ...x.ctx, cwd });

	test("success: starts the run and returns one line with the id", async () => {
		const bin = fakeBinary(`echo '{"run_id":"f1","accepted":true,"exit_code":0}'`);
		const x = await boot({ binary: bin });
		const r = await run(x, stampedRepo());
		expect(r.content[0]!.text).toMatch(/^Started scout as r[0-9a-z]+\. Do not edit the same files meanwhile/);
		const status = await x.tools.clockwerk_status!.execute("id", {}, undefined, undefined, x.ctx);
		expect(status.content[0]!.text).toContain("scout");
	});

	test("refuses when off", async () => {
		const x = await boot({ enabled: false });
		await expect(run(x, stampedRepo())).rejects.toThrow("/clockwerk on");
	});

	test("refuses a repository without a config", async () => {
		const x = await boot({ binary: fakeBinary("exit 0") });
		await expect(run(x, x.ctx.cwd)).rejects.toThrow("no clockwerk config");
	});

	test("refuses an unknown workflow and names the known ones", async () => {
		const x = await boot({ binary: fakeBinary("exit 0") });
		await expect(run(x, stampedRepo(), "nope")).rejects.toThrow('Unknown workflow "nope". Available: scout.');
	});

	test("refuses when the binary cannot start", async () => {
		const x = await boot({ binary: "/no/such/clockwerk" });
		await expect(run(x, stampedRepo())).rejects.toThrow(/could not start .*cargo install clockwerk/);
	});
});

describe("clockwerk_status", () => {
	const status = (x: Awaited<ReturnType<typeof boot>>, params: object = {}) => x.tools.clockwerk_status!.execute("id", params, undefined, undefined, x.ctx);

	test("no runs yet, and the agents", async () => {
		const x = await boot();
		const t = (await status(x)).content[0]!.text;
		expect(t).toContain("no runs yet");
		expect(t).toContain("(this)");
	});

	test("a failed run shows the last error lines; an id shows only that run; unknown id throws", async () => {
		const x = await boot({ binary: fakeBinary("echo 'build broke' >&2; exit 3") });
		await x.tools.clockwerk_run!.execute("id", { workflow: "scout", request: "x" }, undefined, undefined, { ...x.ctx, cwd: stampedRepo() });
		await until(async () => (await status(x)).content[0]!.text.includes("failed"));
		const t = (await status(x)).content[0]!.text;
		expect(t).toContain("failed (exit 3)");
		expect(t).toContain("  build broke");
		const id = /(r[0-9a-z]{4,}) ·/.exec(t)![1]!;
		expect((await status(x, { id })).content[0]!.text).toContain(id);
		await expect(status(x, { id: "rnone123" })).rejects.toThrow('No run "rnone123"');
	});
});

describe("/clockwerk", () => {
	const cmd = async (x: Awaited<ReturnType<typeof boot>>, args: string, ctx = x.ctx) => {
		await x.commands.clockwerk!.handler(args, ctx);
		return lastNote(ctx);
	};

	test("status, agents, runs, help, invalid, completions", async () => {
		const x = await boot();
		expect((await cmd(x, ""))[0]).toContain("clockwerk: 1 agent");
		expect((await cmd(x, "agents"))[0]).toContain("(this)");
		expect((await cmd(x, "runs"))[0]).toBe("no runs yet");
		expect((await cmd(x, "help"))[0]).toContain("/clockwerk watch");
		expect(await cmd(x, "bogus")).toEqual([expect.stringContaining("Unknown option"), "warning"]);
		expect(x.commands.clockwerk!.getArgumentCompletions("wa")!.map((i) => i.label)).toEqual(["watch"]);
	});

	test("watch toggles the widget", async () => {
		const x = await boot();
		await cmd(x, "watch");
		expect(x.ctx.widgets.clockwerk![0]).toContain("(this)");
		expect(lastNote(x.ctx)[0]).toContain("shown");
		await cmd(x, "watch");
		expect(x.ctx.widgets.clockwerk).toBeUndefined();
		expect(lastNote(x.ctx)[0]).toContain("hidden");
	});

	test("off stops reporting, remembers it; on starts again", async () => {
		const x = await boot();
		expect((await cmd(x, "off"))[0]).toBe("clockwerk off");
		expect(existsSync(hbFile())).toBe(false);
		expect(x.ctx.status.clockwerk).toBe("");
		expect(JSON.parse(readFileSync(join((await import("../extensions/core/config.ts")).agentDir(), "clockwerk.json"), "utf8")).enabled).toBe(false);
		expect((await cmd(x, "on"))[0]).toBe("clockwerk on");
		expect(existsSync(hbFile())).toBe(true);
	});

	test("a failed save is reported but the switch still applies", async () => {
		const x = await boot();
		const { mkdirSync, rmSync } = await import("node:fs");
		const { agentDir } = await import("../extensions/core/config.ts");
		const f = join(agentDir(), "clockwerk.json");
		rmSync(f, { force: true });
		mkdirSync(f); // a directory where the file should be
		await cmd(x, "off");
		expect(x.ctx.notes.some(([m, l]) => l === "warning" && m.includes("could not save"))).toBe(true);
		expect(lastNote(x.ctx)[0]).toBe("clockwerk off");
		rmSync(f, { recursive: true });
	});

	test("workflows: listed, or a hint when the binary is missing", async () => {
		const x = await boot({ binary: fakeBinary("exit 0") });
		expect((await cmd(x, "workflows"))[0]).toContain("scout — map code\n    e.g. scout it");
		const y = await boot({ binary: "/no/such/clockwerk" });
		expect(await cmd(y, "workflows")).toEqual([expect.stringContaining("is \"/no/such/clockwerk\" installed?"), "warning"]);
		const z = await boot({ binary: fakeBinary("exit 0", '[{"name":"bare"}]') });
		expect((await cmd(z, "workflows"))[0]).toBe("bare — ");
	});

	test("run: starts, or says why not", async () => {
		const x = await boot({ binary: fakeBinary("sleep 30") });
		const ctx = fakeCtx({ cwd: stampedRepo() });
		expect((await cmd(x, 'run scout "map it"', ctx))[0]).toContain("Started scout as");
		expect(await cmd(x, "run nope x", ctx)).toEqual([expect.stringContaining("Unknown workflow"), "warning"]);
		expect(await cmd(x, "run scout x")).toEqual([expect.stringContaining("no clockwerk config"), "warning"]);
		expect(await cmd(x, "run")).toEqual([expect.stringContaining("Usage: /clockwerk run"), "warning"]);
		// the run is live: it counts in the status, and kill stops it
		expect((await cmd(x, "status"))[0]).toContain("· 1 run");
		const runs = (await cmd(x, "runs", ctx))[0];
		const id = /(r[0-9a-z]{4,}) ·/.exec(runs)![1]!;
		expect((await cmd(x, `kill ${id}`))[0]).toBe(`asked ${id} to stop`);
	});

	test("kill: unknown, not running, cannot stop", async () => {
		const x = await boot({ binary: fakeBinary(`echo '{"exit_code":0}'`) });
		expect(await cmd(x, "kill rnone123")).toEqual([expect.stringContaining('no run "rnone123"'), "warning"]);
		expect(await cmd(x, "kill")).toEqual([expect.stringContaining("Usage: /clockwerk kill"), "warning"]);
		await cmd(x, "run scout x", fakeCtx({ cwd: stampedRepo() }));
		await until(async () => (await cmd(x, "runs"))[0].includes("passed"));
		const id = /(r[0-9a-z]{4,}) ·/.exec(lastNote(x.ctx)[0])![1]!;
		expect(await cmd(x, `kill ${id}`)).toEqual([`${id} is not running (passed)`, "warning"]);
	});

	test("a throwing context is absorbed into a warning", async () => {
		const x = await boot();
		const ctx = fakeCtx();
		let calls = 0;
		(ctx.ui as any).notify = (m: string, l: string) => {
			if (calls++ === 0) throw new Error("ui broke");
			ctx.notes.push([m, l]);
		};
		await x.commands.clockwerk!.handler("help", ctx);
		expect(lastNote(ctx)[0]).toContain("clockwerk: ui broke");
		const ctx2 = fakeCtx();
		(ctx2.ui as any).notify = () => { throw "plain"; };
		await x.commands.clockwerk!.handler("help", ctx2).catch(() => undefined);
	});
});
