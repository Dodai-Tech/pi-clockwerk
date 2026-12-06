import { describe, expect, test } from "bun:test";
import { activity, ago, compact, formatAgents, formatRoutines, formatRunInfo, inTime, type LiveAgent, type RoutineRow, summary } from "../extensions/core/format.ts";
import type { Heartbeat } from "../extensions/core/heartbeat.ts";

const hb = (o: Partial<Heartbeat> = {}): Heartbeat => ({ v: 1, session: "s", pid: 10, cwd: "/w", repo: "app", branch: "main", model: "p/m", state: "idle", tool: "", prompt: "", turns: 0, toolCalls: 0, tokens: 0, startedAt: 0, lastSeen: 100_000, ...o });
const agent = (o: Partial<LiveAgent> = {}): LiveAgent => ({ ...hb(), silent: false, ...o });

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

	test("an agent from another machine shows its host", () => {
		expect(formatAgents([agent({ host: "nas" })], 0)[0]).toContain("· [nas] app@main ·");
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
		expect(formatRunInfo({ run_id: "x1", workflow: "scout", status: "running", started_at: "1970-01-01T00:00:05Z", phase: "build" }, 15_000)).toBe("x1 · scout · running · 10s · build");
		expect(formatRunInfo({ run_id: "x1", workflow: "scout", status: "passed", started_at: "garbage" }, 0)).toBe("x1 · scout · passed");
		expect(formatRunInfo({ run_id: "x1", workflow: "build", status: "passed", branch: "clockwerk/x1" }, 0)).toBe("x1 · build · passed · branch clockwerk/x1");
		expect(formatRunInfo({ run_id: "x2", workflow: "build", status: "paused", awaiting_approval: { phase: "commit", summary: "add x" } }, 0)).toBe("x2 · build · paused · waiting for approval before commit: add x");
		expect(formatRunInfo({ run_id: "x1", workflow: "scout", status: "failed", exit_code: 3, request: "r".repeat(80) }, 0)).toContain("failed (exit 3) · \"rrr");
		expect(formatRunInfo({ run_id: "x1", workflow: "scout", status: "failed", exit_code: null }, 0)).toBe("x1 · scout · failed");
	});
});

describe("formatRoutines", () => {
	const row = (o: Partial<RoutineRow> = {}): RoutineRow => ({ name: "nightly", schedule: "0 3 * * *", timezone: "UTC", target: "scout", status: "ok", ...o });

	test("an empty list says where to add one", () => {
		expect(formatRoutines([], 0)[0]).toContain("clockwerk/clockwerk_config/routines/");
	});

	test("status, schedule, target, next, last run and streak on one line", () => {
		const line = formatRoutines([row({ next: 3 * 3600_000, last_run_id: "r1", streak_ok: 4 })], 0)[0]!;
		expect(line).toBe("ok       nightly · 0 3 * * * (UTC) · scout · next in 3h · last r1 · 4 ok in a row");
	});

	test("failing and paused routines say why; unscheduled and never-run ones too", () => {
		expect(formatRoutines([row({ status: "failing", streak_fail: 2, next: 60_000 })], 0)[0]).toContain("2 failed in a row");
		const paused = formatRoutines([row({ status: "paused", paused_reason: "3 failures in a row", next: null })], 0)[0]!;
		expect(paused).toContain("not scheduled");
		expect(paused).toContain("never run");
		expect(paused).toContain("no runs yet");
		expect(paused).toEndWith("· 3 failures in a row");
	});

	test("inTime", () => {
		expect([inTime(0), inTime(-5), inTime(120_000)]).toEqual(["now", "now", "2m"]);
	});
});
