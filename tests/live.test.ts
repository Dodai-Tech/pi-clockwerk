import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Heartbeat } from "../extensions/core/heartbeat.ts";
import { activity, ago, compact, formatAgents, formatRunInfo, type LiveAgent, summary } from "../extensions/core/format.ts";
import { pidAlive, readLive } from "../extensions/core/live.ts";

const hb = (o: Partial<Heartbeat> = {}): Heartbeat => ({ v: 1, session: "s", pid: 10, cwd: "/w", repo: "app", branch: "main", model: "p/m", state: "idle", tool: "", prompt: "", turns: 0, toolCalls: 0, tokens: 0, startedAt: 0, lastSeen: 100_000, ...o });
const agent = (o: Partial<LiveAgent> = {}): LiveAgent => ({ ...hb(), silent: false, ...o });

const put = (dir: string, name: string, body: unknown) => writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));

describe("pidAlive", () => {
	test("this process is alive, a huge pid is not, EPERM counts as alive", () => {
		expect(pidAlive(process.pid)).toBe(true);
		expect(pidAlive(2 ** 30)).toBe(false);
		const orig = process.kill;
		process.kill = (() => {
			throw Object.assign(new Error("x"), { code: "EPERM" });
		}) as never;
		try {
			expect(pidAlive(1)).toBe(true);
		} finally {
			process.kill = orig;
		}
	});

	test("a throw without a code is dead", () => {
		const orig = process.kill;
		process.kill = (() => {
			throw null;
		}) as never;
		try {
			expect(pidAlive(1)).toBe(false);
		} finally {
			process.kill = orig;
		}
	});
});

describe("readLive", () => {
	const opts = { now: 110_000, staleMs: 60_000, alive: (pid: number) => pid !== 99 };

	test("a missing directory gives nothing", async () => {
		expect(await readLive("/definitely/not/here", opts)).toEqual([]);
	});

	test("skips junk, drops dead pids (and deletes their file), marks silent, sorts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "live-"));
		put(dir, "a.json", hb({ session: "a", state: "idle", lastSeen: 109_000 }));
		put(dir, "b.json", hb({ session: "b", state: "tool", tool: "bash", lastSeen: 100_000 }));
		put(dir, "c.json", hb({ session: "c", state: "tool", lastSeen: 10_000 })); // silent
		put(dir, "d.json", hb({ session: "d", pid: 99 })); // dead
		put(dir, "e.json", "{ not json");
		put(dir, "f.json", { v: 7 });
		put(dir, "g.txt", "ignored");
		put(dir, "h.json", hb({ session: "h", state: "idle", lastSeen: 109_000 }));
		const got = await readLive(dir, opts);
		expect(got.map((x) => x.session)).toEqual(["b", "a", "h", "c"]); // working, then newest, tie by session; silent not "working"
		expect(got.find((x) => x.session === "c")!.silent).toBe(true);
		expect(existsSync(join(dir, "d.json"))).toBe(false);
		expect(existsSync(join(dir, "e.json"))).toBe(true);
	});

	test("the default liveness check is the real one", async () => {
		const dir = mkdtempSync(join(tmpdir(), "live-"));
		put(dir, "a.json", hb({ session: "a", pid: process.pid }));
		expect(await readLive(dir, { now: 100_000, staleMs: 1000 })).toHaveLength(1);
	});
});

describe("formatting", () => {
	test("ago", () => {
		expect([ago(Number.NaN), ago(500), ago(5000), ago(120_000), ago(3 * 3600_000), ago(72 * 3600_000)]).toEqual(["now", "now", "5s", "2m", "3h", "3d"]);
	});

	test("compact", () => {
		expect([compact(12), compact(1000), compact(1500), compact(38211), compact(2_000_000), compact(2_500_000)]).toEqual(["12", "1k", "1.5k", "38.2k", "2M", "2.5M"]);
	});

	test("activity", () => {
		expect(activity(agent({ silent: true }))).toBe("silent");
		expect(activity(agent({ state: "tool", tool: "bash" }))).toBe("tool bash");
		expect(activity(agent({ state: "tool", tool: "" }))).toBe("tool ?");
		expect(activity(agent({ state: "thinking" }))).toBe("thinking");
	});

	test("formatAgents", () => {
		expect(formatAgents([], 0)).toEqual(["no agents reporting"]);
		const lines = formatAgents([agent({ session: "me", state: "thinking", turns: 2, tokens: 1500, prompt: "do it", startedAt: 0 }), agent({ repo: "", branch: "", cwd: "/x", model: "", silent: true })], 5000, "me");
		expect(lines[0]).toBe('▶(this) app@main · p/m · thinking · 2 turns · 1.5k tok · 5s up · "do it"');
		expect(lines[1]).toBe("· /x · ? · silent · 0 turns · 0 tok · 5s up");
		expect(formatAgents([agent({ branch: "" })], 0)[0]).toContain(" app · ");
	});

	test("summary", () => {
		expect(summary([])).toBe("0 agents");
		expect(summary([agent()])).toBe("1 agent");
		expect(summary([agent({ state: "tool" }), agent({ state: "thinking" }), agent({ state: "tool", silent: true })])).toBe("3 agents, 2 working");
	});
});

describe("formatRunInfo", () => {
	test("status, exit code on failure, age, clipped request", () => {
		expect(formatRunInfo({ run_id: "x1", workflow: "scout", status: "running", started_at: 0 }, 5000)).toBe("x1 · scout · running · 5s");
		expect(formatRunInfo({ run_id: "x1", workflow: "scout", status: "failed", exit_code: 3, request: "r".repeat(80) }, 0)).toContain("failed (exit 3) · \"rrr");
		expect(formatRunInfo({ run_id: "x1", workflow: "scout", status: "failed", exit_code: null }, 0)).toBe("x1 · scout · failed");
	});
});
