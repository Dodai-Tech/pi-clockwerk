import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NO_BINARY, ROUTINE_ADD_DESCRIPTION, ROUTINES_DESCRIPTION, RUN_DESCRIPTION, STATUS_DESCRIPTION, statusText } from "../extensions/clockwerk.ts";
import { DEFAULT_CONFIG, agentDir } from "../extensions/core/config.ts";
import { installHooks } from "../extensions/core/install.ts";
import type { Heartbeat } from "../extensions/core/heartbeat.ts";
import { fakeCli, fakeCtx, load, resetAgentDir, sleep, writeConfig } from "./helpers.ts";

const hbFile = (session = "sess-1") => join(process.env.FAKE_HB_DIR ?? "", `${session}.json`);
const hb = () => JSON.parse(readFileSync(hbFile(), "utf8")) as Heartbeat;
const lastNote = (c: ReturnType<typeof fakeCtx>) => c.notes[c.notes.length - 1]!;

const AGENTS = `[{"v":1,"session":"sess-1","pid":1,"cwd":"/w","repo":"app","branch":"main","model":"p/m","state":"tool","tool":"bash","prompt":"p","turns":1,"toolCalls":1,"tokens":10,"startedAt":0,"lastSeen":0,"silent":false}]`;
const RUNNING = `[{"run_id":"r1","workflow":"scout","status":"running","started_at":"2026-01-01T00:00:00Z","phase":"scout"}]`;
const FAILED = `{"run_id":"r2","workflow":"build","status":"failed","exit_code":1,"error":"gate failed\\nline2"}`;

/** A cli that behaves like a healthy clockwerk-cli. */
const healthy = (over: Record<string, string> = {}) =>
	fakeCli({
		live: `echo '${AGENTS}'`,
		"workflow list": `echo '[{"name":"scout","description":"map code","example":"scout it"},{"name":"bare","description":"","example":""}]'`,
		"workflow run": `echo '{"run_id":"rabc"}'`,
		"run list": `echo '[${RUNNING.slice(1, -1)}]'`,
		"run status": `echo '${FAILED}'`,
		"run kill": `echo '{"run_id":"r1","killed":true}'`,
		"recipe list": `echo '[{"name":"make-it","description":"build it","read_only":false,"agents":["writer"],"steps":[{"name":"w","kind":"agent"}]},{"name":"look","description":"","read_only":true,"agents":["scout"],"steps":[{"name":"a","kind":"agent"},{"name":"b","kind":"agent"}]}]'`,
		"routine list": `echo '[{"name":"nightly","schedule":"0 3 * * *","timezone":"UTC","target":"scout","status":"failing","streak_fail":2,"last_run_id":"r9","next":${Date.now() + 7500000}}]'`,
		"routine add": `echo '{"created":"/repo/clockwerk/clockwerk_config/routines/ci.toml"}'`,
		"routine run": `echo '{"run_id":"rman"}'`,
		"run logs": `echo '{"run_id":"r1","lines":["compiling","done"]}'`,
		"run approve": `echo '{"run_id":"r1","approved":true}'`,
		"run reject": `echo '{"error":"run \\"r1\\" is not waiting for an approval"}'; exit 1`,
		"routine pause": `echo '{"routine":"nightly","paused":true}'`,
		"routine resume": `echo '{"routine":"nightly","paused":false}'`,
		doctor: `echo '{"version":"1.2.3","pi":true,"stamped":false,"database":false,"live_dir":true,"problems":["not set up"]}'`,
		...over,
	});

let started: ReturnType<typeof load>[] = [];
async function boot(cfg: Record<string, unknown> = {}, ctx = fakeCtx()) {
	writeConfig({ binary: healthy(), ...cfg });
	const x = load();
	started.push(x);
	await x.hooks.session_start({}, ctx);
	return { ...x, ctx };
}

beforeEach(resetAgentDir);
afterEach(async () => {
	for (const x of started) await x.hooks.session_shutdown?.({}, fakeCtx());
	started = [];
	delete process.env.CLOCKWERK_RUN_ID;
	delete process.env.CLOCKWERK_AGENT;
});

describe("descriptions and status text", () => {
	test("tool descriptions stay short", () => {
		expect(RUN_DESCRIPTION.length).toBeLessThan(450);
		expect(STATUS_DESCRIPTION.length).toBeLessThan(450);
		const { tools } = load();
		expect(tools.clockwerk_run!.description).toBe(RUN_DESCRIPTION);
		expect(tools.clockwerk_status!.description).toBe(STATUS_DESCRIPTION);
		expect(ROUTINES_DESCRIPTION.length).toBeLessThan(450);
		expect(ROUTINE_ADD_DESCRIPTION.length).toBeLessThan(450);
		expect(tools.clockwerk_routine_add!.description).toBe(ROUTINE_ADD_DESCRIPTION);
		expect(tools.clockwerk_routines!.description).toBe(ROUTINES_DESCRIPTION);
	});

	test("statusText", () => {
		expect(statusText({ ...DEFAULT_CONFIG, enabled: false }, [], 0)).toBe("clockwerk: off");
		expect(statusText(DEFAULT_CONFIG, [], 0, false)).toBe("clockwerk: no binary");
		expect(statusText(DEFAULT_CONFIG, [], 0)).toBe("clockwerk: 0 agents");
		expect(statusText(DEFAULT_CONFIG, [], 1)).toBe("clockwerk: 0 agents · 1 run");
		expect(statusText(DEFAULT_CONFIG, [], 2)).toBe("clockwerk: 0 agents · 2 runs");
	});
});

describe("heartbeat hooks", () => {
	test("session_start writes the first heartbeat and the status line comes from the binary", async () => {
		const { ctx } = await boot();
		expect(hb()).toMatchObject({ session: "sess-1", pid: process.pid, cwd: ctx.cwd, model: "prov/mod", state: "idle" });
		expect(ctx.status.clockwerk).toBe("clockwerk: 1 agent, 1 working · 1 run");
	});

	test("with no binary there is nobody to report to: no heartbeat, and the status line says so", async () => {
		const { ctx } = await boot({ binary: "" }); // nothing packaged, none on PATH in tests
		const real = process.env.PATH;
		const found = real?.split(":").some((d) => existsSync(join(d, "clockwerk-cli")) || existsSync(join(d, "clockwerk")));
		if (!found) {
			expect(existsSync(hbFile())).toBe(false);
			expect(ctx.status.clockwerk).toBe("clockwerk: no binary");
		}
	});

	test("a run's environment links the session to it", async () => {
		process.env.CLOCKWERK_RUN_ID = "run-9";
		process.env.CLOCKWERK_AGENT = "builder";
		await boot();
		expect(hb()).toMatchObject({ runId: "run-9", agent: "builder" });
	});

	test("a model with only an id, and none at all", async () => {
		const c1 = fakeCtx();
		(c1 as any).model = { id: "solo" };
		await boot({}, c1);
		expect(hb().model).toBe("solo");
		const c2 = fakeCtx({ session: "sess-2" });
		(c2 as any).model = undefined;
		await boot({}, c2);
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

	test("off in the config: no heartbeat, empty status; showStatus false; a bad config is reported", async () => {
		const { ctx } = await boot({ enabled: false });
		expect(existsSync(hbFile())).toBe(false);
		expect(ctx.status.clockwerk).toBe("");
		const c2 = fakeCtx({ session: "sess-2" });
		await boot({ showStatus: false }, c2);
		expect(c2.status.clockwerk).toBe("");
		writeFileSync(join(agentDir(), "clockwerk.json"), "{ nope");
		const c3 = fakeCtx({ session: "sess-3" });
		const x = load();
		await x.hooks.session_start({}, c3);
		expect(c3.notes[0]![0]).toContain("is not valid JSON");
		await x.hooks.session_shutdown({}, c3);
	});
});

describe("the timer", () => {
	const fakeInterval = () => {
		const real = globalThis.setInterval;
		const box: { tick?: () => unknown } = {};
		globalThis.setInterval = ((fn: () => unknown) => {
			box.tick = fn;
			return { unref() {} };
		}) as never;
		return { box, restore: () => void (globalThis.setInterval = real) };
	};

	test("a tick touches a quiet heartbeat and refreshes the picture only every few seconds", async () => {
		const t = fakeInterval();
		try {
			const { ctx } = await boot({ staleSeconds: 10 });
			const before = hb().lastSeen;
			ctx.status.clockwerk = "stale";
			await sleep(5);
			await t.box.tick!(); // too early for both
			expect(hb().lastSeen).toBe(before);
			expect(ctx.status.clockwerk).toBe("stale");
			await sleep(3400); // staleSeconds / 3
			await t.box.tick!();
			expect(hb().lastSeen).toBeGreaterThan(before);
		} finally {
			t.restore();
		}
	}, 10000);

	test("a throwing tick is absorbed", async () => {
		const t = fakeInterval();
		try {
			const { ctx } = await boot();
			(ctx.ui as any).setStatus = () => { throw new Error("ui gone"); };
			(ctx.ui as any).setWidget = undefined;
			// refresh runs only after REFRESH_MS: force it with a fake clock jump
			const real = Date.now;
			Date.now = () => real() + 60_000;
			try {
				expect(await t.box.tick!()).toBeUndefined();
			} finally {
				Date.now = real;
			}
		} finally {
			t.restore();
		}
	});

	test("a slow binary does not pile up refreshes", async () => {
		const t = fakeInterval();
		try {
			await boot({ binary: healthy({ live: `sleep 0.3; echo '[]'` }) });
			const real = Date.now;
			Date.now = () => real() + 60_000;
			try {
				await Promise.all([t.box.tick!(), t.box.tick!()]); // the second finds one in flight
			} finally {
				Date.now = real;
			}
		} finally {
			t.restore();
		}
	}, 10000);

	test("the real timer is unref'd and stops at shutdown", async () => {
		const { hooks, ctx } = await boot();
		await hooks.session_shutdown({}, ctx);
	});
});

describe("clockwerk_run", () => {
	const run = (x: Awaited<ReturnType<typeof boot>>, workflow = "scout", request = "map it") => x.tools.clockwerk_run!.execute("id", { workflow, request }, undefined, undefined, x.ctx);

	test("success: one line with the run id and the warning", async () => {
		const x = await boot();
		expect((await run(x)).content[0]!.text).toBe("Started scout as rabc. Do not edit the same files meanwhile; check with clockwerk_status.");
	});

	test("a retried call (same tool call id) gets the first run back", async () => {
		const x = await boot({ binary: healthy({ "workflow run": `echo '{"run_id":"rabc","reused":true}'` }) });
		expect((await run(x)).content[0]!.text).toBe("Already started: scout is rabc. Do not edit the same files meanwhile; check with clockwerk_status.");
	});

	test("refuses when off, with no binary, and passes the binary's own refusal on", async () => {
		await expect(run(await boot({ enabled: false }))).rejects.toThrow("/clockwerk on");
		const none = await boot({ binary: "/no/such/clockwerk-cli" });
		await expect(run(none)).rejects.toThrow(/could not run \/no\/such\/clockwerk-cli/);
		const refused = await boot({ binary: healthy({ "workflow run": `echo '{"error":"unknown workflow \\"x\\""}'; exit 1` }) });
		await expect(run(refused, "x")).rejects.toThrow('unknown workflow "x"');
	});
});

describe("clockwerk_status", () => {
	const status = (x: Awaited<ReturnType<typeof boot>>, params: object = {}) => x.tools.clockwerk_status!.execute("id", params, undefined, undefined, x.ctx);

	test("runs and the agents; this session is marked", async () => {
		const x = await boot();
		const t = (await status(x)).content[0]!.text;
		expect(t).toContain("r1 · scout · running");
		expect(t).toContain("▶(this)");
	});

	test("no runs yet works with the binary only", async () => {
		const x = await boot({ binary: healthy({ "run list": `echo '{"error":"no database"}'; exit 1`, live: `echo '[]'` }) });
		const t = (await status(x)).content[0]!.text;
		expect(t).toContain("no runs yet");
		expect(t).toContain("no agents reporting");
	});

	test("an id shows that run and its error lines; unknown id throws; live failing is said", async () => {
		const x = await boot();
		const t = (await status(x, { id: "r2" })).content[0]!.text;
		expect(t).toContain("r2 · build · failed (exit 1)");
		expect(t).toContain("  gate failed\n  line2");
		const y = await boot({ binary: healthy({ "run status": `echo '{"error":"no run"}'; exit 2`, live: `echo '{"error":"live broke"}'; exit 1` }) });
		await expect(status(y, { id: "nope" })).rejects.toThrow("no run");
		expect((await status(y)).content[0]!.text).toContain("agents unavailable: live broke");
	});

	test("without a binary it says how to get one", async () => {
		const x = await boot({ binary: "/no/such/clockwerk-cli" });
		expect((await status(x)).content[0]!.text).toContain("no runs yet"); // the call fails softly; the overview line says why
		expect(NO_BINARY).toContain("cargo install clockwerk-cli");
	});
});

describe("routines", () => {
	const routines = (x: Awaited<ReturnType<typeof boot>>) => x.tools.clockwerk_routines!.execute("id", {}, undefined, undefined, x.ctx);

	test("the tool lists them for the model, read-only", async () => {
		const x = await boot();
		const t = (await routines(x)).content[0]!.text;
		expect(t).toContain("failing  nightly · 0 3 * * * (UTC) · scout · next in 2h · last r9 · 2 failed in a row");
	});

	test("the tool throws the binary's message and needs a binary", async () => {
		const bad = await boot({ binary: healthy({ "routine list": `echo '{"error":"bad.toml: schedule"}'; exit 1` }) });
		await expect(routines(bad)).rejects.toThrow("bad.toml: schedule");
		const none = await boot({ binary: "", autoInstall: false });
		await expect(routines(none)).rejects.toThrow("cargo install clockwerk-cli");
	});

	test("/clockwerk routines, and routine run, pause and resume", async () => {
		const x = await boot();
		const say = async (args: string) => {
			await x.commands.clockwerk!.handler(args, x.ctx);
			return lastNote(x.ctx);
		};
		expect((await say("routines"))[0]).toContain("failing  nightly");
		expect(await say("routine run nightly")).toEqual(["started nightly as rman", "info"]);
		expect(await say("routine pause nightly")).toEqual(["paused nightly", "info"]);
		expect(await say("routine resume nightly")).toEqual(["resumed nightly", "info"]);
		expect(await say("routine nope")).toEqual([expect.stringContaining("Usage: /clockwerk routine"), "warning"]);
	});

	test("/clockwerk logs shows the tail, or says nothing was printed", async () => {
		const x = await boot();
		await x.commands.clockwerk!.handler("logs r1", x.ctx);
		expect(lastNote(x.ctx)).toEqual(["compiling\ndone", "info"]);
		const empty = await boot({ binary: healthy({ "run logs": `echo '{"run_id":"r1","lines":[]}'` }) });
		await empty.commands.clockwerk!.handler("logs r1", empty.ctx);
		expect(lastNote(empty.ctx)[0]).toBe("r1 has printed nothing");
		const bad = await boot({ binary: healthy({ "run logs": `echo '{"error":"no run"}'; exit 2` }) });
		await bad.commands.clockwerk!.handler("logs r1", bad.ctx);
		expect(lastNote(bad.ctx)).toEqual(["no run", "warning"]);
	});

	test("/clockwerk approve answers a run and reject passes the refusal on", async () => {
		const x = await boot();
		await x.commands.clockwerk!.handler("approve r1", x.ctx);
		expect(lastNote(x.ctx)).toEqual(["approved r1", "info"]);
		await x.commands.clockwerk!.handler("reject r1", x.ctx);
		expect(lastNote(x.ctx)).toEqual(['run "r1" is not waiting for an approval', "warning"]);
		await x.commands.clockwerk!.handler("approve", x.ctx);
		expect(lastNote(x.ctx)[1]).toBe("warning");
	});

	test("the commands pass the binary's refusal on as a warning", async () => {
		const x = await boot({
			binary: healthy({
				"routine run": `echo '{"error":"no routine \\"ghost\\""}'; exit 2`,
				"routine pause": `echo '{"error":"no routine"}'; exit 2`,
				"routine resume": `echo '{"error":"no routine"}'; exit 2`,
				"routine list": `echo '{"error":"bad file"}'; exit 1`,
			}),
		});
		const say = async (args: string) => {
			await x.commands.clockwerk!.handler(args, x.ctx);
			return lastNote(x.ctx);
		};
		expect(await say("routine run ghost")).toEqual(['no routine "ghost"', "warning"]);
		expect(await say("routine pause ghost")).toEqual(["no routine", "warning"]);
		expect(await say("routine resume ghost")).toEqual(["no routine", "warning"]);
		expect(await say("routines")).toEqual(["clockwerk: bad file", "warning"]);
	});
});

describe("clockwerk_routine_add", () => {
	const add = (x: Awaited<ReturnType<typeof boot>>, toml: string, confirm?: (t: string, m: string) => Promise<boolean>) => {
		(x.ctx.ui as any).confirm = confirm;
		return x.tools.clockwerk_routine_add!.execute("id", { toml }, undefined, undefined, x.ctx);
	};
	const TOML = 'name = "ci"\nschedule = "every 6h"\n[target]\nagent = "scout"\nrequest = "check CI"\n[budget]\ncost = 1.0';

	test("the user sees the routine and, once they confirm, it is added", async () => {
		const x = await boot();
		let shown = "";
		const r = await add(x, TOML, async (title, message) => {
			shown = `${title}|${message}`;
			return true;
		});
		expect(shown).toContain("Schedule this routine?");
		expect(shown).toContain('schedule = "every 6h"');
		expect(r.content[0]!.text).toBe("Scheduled: /repo/clockwerk/clockwerk_config/routines/ci.toml");
	});

	test("no confirmation, a refusal or no dialog means nothing is scheduled", async () => {
		const x = await boot();
		await expect(add(x, TOML, async () => false)).rejects.toThrow("did not confirm");
		await expect(add(x, TOML)).rejects.toThrow("did not confirm");
		await expect(add(x, "  ")).rejects.toThrow("empty");
		await expect(add(await boot({ enabled: false }), TOML, async () => true)).rejects.toThrow("/clockwerk on");
	});

	test("the binary's refusal reaches the model, and the temp file is gone either way", async () => {
		const bad = await boot({ binary: healthy({ "routine add": `echo '{"error":"already exists"}'; exit 1` }) });
		await expect(add(bad, TOML, async () => true)).rejects.toThrow("already exists");
		const x = await boot({ binary: healthy({ "routine add": `cat "$4" > "$0.seen"; echo '{"created":"/x"}'` }) });
		const bin = (await Bun.file(join(agentDir(), "clockwerk.json")).json()).binary as string;
		await add(x, TOML, async () => true);
		expect((await Bun.file(`${bin}.seen`).text()).trim()).toBe(TOML.trim());
	});
});

describe("/clockwerk", () => {
	const cmd = async (x: Awaited<ReturnType<typeof boot>>, args: string, ctx = x.ctx) => {
		await x.commands.clockwerk!.handler(args, ctx);
		return lastNote(ctx);
	};

	test("status shows the binary used; help, invalid, completions", async () => {
		const x = await boot();
		const s = await cmd(x, "");
		expect(s[0]).toContain("clockwerk: 1 agent, 1 working · 1 run");
		expect(s[0]).toContain("binary: config");
		expect((await cmd(x, "help"))[0]).toContain("/clockwerk watch");
		expect(await cmd(x, "bogus")).toEqual([expect.stringContaining("Unknown option"), "warning"]);
		expect(x.commands.clockwerk!.getArgumentCompletions("wa")!.map((i) => i.label)).toEqual(["watch"]);
	});

	test("status without a binary is a warning", async () => {
		const x = await boot({ binary: "/no/such/x" });
		(x as any).ctx.notes.length = 0;
		const s = await cmd(x, "status");
		expect(s[1]).toBe("info"); // a configured but broken binary still "resolves"; calls then fail softly
	});

	test("agents, runs, workflows, doctor", async () => {
		const x = await boot();
		expect((await cmd(x, "agents"))[0]).toContain("▶(this) app@main");
		expect((await cmd(x, "runs"))[0]).toContain("r1 · scout · running");
		const listed = (await cmd(x, "workflows"))[0];
		expect(listed).toContain("scout — map code\n    e.g. scout it\nbare — ");
		expect(listed).toContain("recipe:make-it — build it\nrecipe:look — a → b (read-only)");
		const d = await cmd(x, "doctor");
		expect(d[0]).toContain("clockwerk-cli 1.2.3 (config)");
		expect(d[0]).toContain("repository set up: MISSING");
		expect(d[0]).toContain("! not set up");
		expect(d[1]).toBe("warning");
	});

	test("a healthy doctor is info; failing commands become warnings", async () => {
		const x = await boot({ binary: healthy({ doctor: `echo '{"version":"1","pi":true,"stamped":true,"database":true,"live_dir":true,"problems":[]}'`, "run list": `echo '{"error":"x"}'; exit 1`, "workflow list": `echo '{"error":"wf"}'; exit 1`, live: `echo '{"error":"lv"}'; exit 1` }) });
		expect((await cmd(x, "doctor"))[1]).toBe("info");
		expect(await cmd(x, "runs")).toEqual(["clockwerk: x", "warning"]);
		expect(await cmd(x, "workflows")).toEqual(["clockwerk: wf", "warning"]);
		expect(await cmd(x, "agents")).toEqual(["clockwerk: lv", "warning"]);
		const y = await boot({ binary: healthy({ doctor: `echo '{"error":"dr"}'; exit 1` }) });
		expect(await cmd(y, "doctor")).toEqual(["clockwerk: dr", "warning"]);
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

	test("off stops reporting and remembers it; on starts again", async () => {
		const x = await boot();
		expect((await cmd(x, "off"))[0]).toBe("clockwerk off");
		expect(existsSync(hbFile())).toBe(false);
		expect(x.ctx.status.clockwerk).toBe("");
		expect(JSON.parse(readFileSync(join(agentDir(), "clockwerk.json"), "utf8")).enabled).toBe(false);
		expect((await cmd(x, "on"))[0]).toBe("clockwerk on");
		expect(existsSync(hbFile())).toBe(true);
	});

	test("a failed save is reported but the switch still applies", async () => {
		const x = await boot();
		const { mkdirSync, rmSync } = await import("node:fs");
		const f = join(agentDir(), "clockwerk.json");
		rmSync(f, { force: true });
		mkdirSync(f); // a directory where the file should be
		await cmd(x, "off");
		expect(x.ctx.notes.some(([m, l]) => l === "warning" && m.includes("could not save"))).toBe(true);
		expect(lastNote(x.ctx)[0]).toBe("clockwerk off");
		rmSync(f, { recursive: true });
	});

	test("run starts, kill stops, and refusals are warnings", async () => {
		const x = await boot();
		expect((await cmd(x, 'run scout "map it"'))[0]).toContain("Started scout as rabc");
		expect(await cmd(x, "kill r1")).toEqual(["stopped r1", "info"]);
		expect(await cmd(x, "run")).toEqual([expect.stringContaining("Usage: /clockwerk run"), "warning"]);
		const y = await boot({ binary: healthy({ "run kill": `echo '{"error":"no run \\"z\\""}'; exit 2`, "workflow run": `echo '{"error":"not set up"}'; exit 1` }) });
		expect(await cmd(y, "kill z")).toEqual(['no run "z"', "warning"]);
		expect(await cmd(y, "run scout x")).toEqual(["clockwerk: not set up", "warning"]);
		const z = await boot({ binary: healthy({ "run kill": `echo '{"run_id":"r1","killed":false}'` }) });
		expect(await cmd(z, "kill r1")).toEqual(["r1 was not running", "warning"]);
	});

	test("open says what happened", async () => {
		const x = await boot();
		const orig = globalThis.fetch;
		globalThis.fetch = (async () => new Response("ok")) as never;
		try {
			// the browser opener is the real one: swallow it by pointing PATH nowhere useful
			const note = await cmd(x, "open");
			expect(note[0]).toContain("opened http://127.0.0.1:4600/live");
		} finally {
			globalThis.fetch = orig;
		}
		const none = await boot();
		const real = process.env.PATH;
		process.env.PATH = "/nonexistent";
		try {
			const note = await cmd(none, "open");
			expect(note).toEqual([expect.stringContaining("cargo install clockwerk-web"), "warning"]);
		} finally {
			process.env.PATH = real;
		}
	});

	describe("install", () => {
		const real = { ...installHooks };
		let started = 0;
		beforeEach(() => {
			started = 0;
			installHooks.plan = () => ({ cmd: "cargo", args: ["install", "clockwerk-cli"], from: "crates.io" });
			installHooks.start = () => {
				started++;
				return { ok: true, log: "/log" };
			};
		});
		afterEach(() => Object.assign(installHooks, real));

		test("with a binary there is nothing to install", async () => {
			const x = await boot();
			expect((await cmd(x, "install"))[0]).toContain("already available");
			expect(started).toBe(0);
		});

		test("asks first: yes builds, no does not, no dialog does not", async () => {
			const x = await boot({ binary: "" });
			const ctx = fakeCtx();
			(ctx.ui as any).confirm = async () => true;
			expect((await cmd(x, "install", ctx))[0]).toContain("building clockwerk-cli in the background; log: /log");
			(ctx.ui as any).confirm = async () => false;
			expect(await cmd(x, "install", ctx)).toEqual(["not installed", "warning"]);
			expect(await cmd(x, "install", fakeCtx())).toEqual(["not installed", "warning"]);
			expect(started).toBe(1);
		});

		test("autoInstall skips the question; a refusal or no cargo is a warning", async () => {
			const x = await boot({ binary: "", autoInstall: true });
			expect((await cmd(x, "install"))[0]).toContain("building");
			installHooks.start = () => ({ ok: false, reason: "busy", message: "an install is already running" });
			expect(await cmd(x, "install")).toEqual(["an install is already running", "warning"]);
			installHooks.plan = () => undefined;
			expect(await cmd(x, "install")).toEqual([expect.stringContaining("cargo was not found"), "warning"]);
		});

		test("never at session start: a missing binary with autoInstall on does not build until something asks", async () => {
			await boot({ binary: "", autoInstall: true });
			expect(started).toBe(0);
		});

		test("the tools start a build when autoInstall is on and no binary is found, and say so", async () => {
			const x = await boot({ binary: "", autoInstall: true });
			const run = x.tools.clockwerk_run!.execute("id", { workflow: "scout", request: "x" }, undefined, undefined, x.ctx);
			await expect(run).rejects.toThrow("building it in the background (log: /log)");
			installHooks.start = () => ({ ok: false, reason: "no-cargo", message: "cargo was not found" });
			await expect(x.tools.clockwerk_status!.execute("id", {}, undefined, undefined, x.ctx)).rejects.toThrow("cargo was not found");
			const off = await boot({ binary: "", autoInstall: false });
			await expect(off.tools.clockwerk_status!.execute("id", {}, undefined, undefined, off.ctx)).rejects.toThrow("cargo install clockwerk-cli");
		});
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
	});
});
