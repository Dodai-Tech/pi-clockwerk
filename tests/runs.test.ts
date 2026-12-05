import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_FILE, findRun, formatRun, isRunId, isStamped, killRun, listRuns, listWorkflows, newRunId, OLD_CONFIG_FILE, type Run, runsDir, runStatus, tail } from "../extensions/core/runs.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "runs-"));
const run = (o: Partial<Run> = {}): Run => ({ id: "rabc123", workflow: "scout", request: "map", cwd: "/w", pid: 50, startedAt: 1000, ...o });
const save = (dir: string, r: Run, files: Record<string, string> = {}) => {
	writeFileSync(join(dir, `${r.id}.json`), JSON.stringify(r));
	for (const [ext, body] of Object.entries(files)) writeFileSync(join(dir, `${r.id}.${ext}`), body);
};
const yes = () => true;
const no = () => false;

describe("ids and layout", () => {
	test("run ids", () => {
		expect(newRunId(0, 0)).toBe("r0000");
		expect(isRunId(newRunId())).toBe(true);
		expect(isRunId("x1234")).toBe(false);
		expect(isRunId("r12")).toBe(false);
		expect(isRunId("r../../etc")).toBe(false);
		expect(runsDir("/a")).toBe(join("/a", "clockwerk", "runs"));
		expect(runsDir()).toContain("runs");
	});

	test("a repository is stamped with the new or the old layout", () => {
		const d = tmp();
		expect(isStamped(d)).toBe(false);
		mkdirSync(join(d, "adws", "adw_config"), { recursive: true });
		writeFileSync(join(d, OLD_CONFIG_FILE), "");
		expect(isStamped(d)).toBe(true);
		const e = tmp();
		mkdirSync(join(e, "clockwerk", "clockwerk_config"), { recursive: true });
		writeFileSync(join(e, CONFIG_FILE), "");
		expect(isStamped(e)).toBe(true);
	});
});

describe("runStatus", () => {
	test("the result line decides: passed, failed, not accepted", async () => {
		const d = tmp();
		const r = run();
		save(d, r, { out: 'log\n{"run_id":"x1","workflow":"scout","accepted":true,"exit_code":0}\n' });
		expect(await runStatus(d, r, no)).toEqual({ run: r, state: "passed", exitCode: 0, runId: "x1", accepted: true });
		save(d, r, { out: '{"adw_id":"old","exit_code":0,"accepted":false}' });
		expect(await runStatus(d, r, no)).toMatchObject({ state: "failed", runId: "old", accepted: false });
		save(d, r, { out: '{"exit_code":3}' });
		expect(await runStatus(d, r, no)).toMatchObject({ state: "failed", exitCode: 3 });
	});

	test("without a result line the .exit file decides", async () => {
		const d = tmp();
		const r = run();
		save(d, r, { out: "not json at all", exit: "1" });
		expect(await runStatus(d, r, yes)).toMatchObject({ state: "failed", exitCode: 1 });
		save(d, r, { out: "garbage\nnull", exit: "0" });
		expect(await runStatus(d, r, yes)).toMatchObject({ state: "passed", exitCode: 0 });
		save(d, r, { out: "", exit: "2\n" });
		expect(await runStatus(d, r, yes)).toMatchObject({ state: "failed", exitCode: 2 });
		save(d, r, { out: '{"exit_code":"x"}', exit: "zzz" });
		expect(await runStatus(d, r, yes)).toMatchObject({ state: "running" });
	});

	test("running while the pid lives, unknown when it died without a result or the pid is 0", async () => {
		const d = tmp();
		save(d, run());
		expect((await runStatus(d, run(), yes)).state).toBe("running");
		expect((await runStatus(d, run(), no)).state).toBe("unknown");
		expect((await runStatus(d, run({ pid: 0 }), yes)).state).toBe("unknown");
	});

	test("a throwing liveness check gives unknown", async () => {
		const d = tmp();
		expect((await runStatus(d, run(), () => { throw new Error("x"); })).state).toBe("unknown");
	});
});

describe("listing and finding", () => {
	test("lists newest first, skips junk, honours the limit", async () => {
		const d = tmp();
		save(d, run({ id: "raaaa1", startedAt: 1 }));
		save(d, run({ id: "rbbbb2", startedAt: 3 }));
		save(d, run({ id: "rcccc3", startedAt: 2 }));
		writeFileSync(join(d, "rbad.json"), "{ no");
		writeFileSync(join(d, "rnull.json"), "null");
		writeFileSync(join(d, "rtype.json"), JSON.stringify({ id: "rtype1", workflow: 1 }));
		writeFileSync(join(d, "rnum.json"), JSON.stringify({ id: "rnum12", workflow: "a", request: "b", cwd: "c", pid: "x", startedAt: 1 }));
		writeFileSync(join(d, "rbadid.json"), JSON.stringify(run({ id: "../x" })));
		expect((await listRuns(d, no)).map((s) => s.run.id)).toEqual(["rbbbb2", "rcccc3", "raaaa1"]);
		expect(await listRuns(d, no, 1)).toHaveLength(1);
		expect(await listRuns(join(d, "missing"), no)).toEqual([]);
	});

	test("findRun validates the id", async () => {
		const d = tmp();
		save(d, run());
		expect((await findRun(d, "rabc123", yes))?.state).toBe("running");
		expect(await findRun(d, "rnone1", yes)).toBeUndefined();
		expect(await findRun(d, "../../x", yes)).toBeUndefined();
	});
});

describe("killRun", () => {
	test("kills the group, falls back to the process, reports failure", () => {
		const calls: number[] = [];
		expect(killRun(run(), (pid) => void calls.push(pid))).toBe(true);
		expect(calls).toEqual([-50]);
		const calls2: number[] = [];
		expect(killRun(run(), (pid) => { calls2.push(pid); if (pid < 0) throw new Error("x"); })).toBe(true);
		expect(calls2).toEqual([-50, 50]);
		expect(killRun(run(), () => { throw new Error("x"); })).toBe(false);
		expect(killRun(run({ pid: 0 }), () => {})).toBe(false);
	});
});

describe("tail", () => {
	test("last lines, clipped, empty when missing", async () => {
		const d = tmp();
		save(d, run(), { err: "a\n\nb\nc\nd\ne\nf\n" });
		expect(await tail(d, "rabc123", 3)).toBe("d\ne\nf");
		save(d, run(), { err: "x".repeat(2000) });
		expect(await tail(d, "rabc123")).toHaveLength(600);
		expect(await tail(d, "rnone11")).toBe("");
		save(d, run(), { err: "" });
		expect(await tail(d, "rabc123")).toBe("");
	});
});

describe("listWorkflows", () => {
	test("parses and filters", async () => {
		const exec = async () => ({ stdout: JSON.stringify([{ name: "scout", description: "d", example: "e" }, { name: "" }, null, { name: "x" }, 5]) });
		expect(await listWorkflows("cw", exec)).toEqual([{ name: "scout", description: "d", example: "e" }, { name: "x", description: "", example: "" }]);
	});

	test("failure, bad json and non-arrays give an empty list", async () => {
		expect(await listWorkflows("cw", async () => { throw new Error("x"); })).toEqual([]);
		expect(await listWorkflows("cw", async () => ({ stdout: "nope" }))).toEqual([]);
		expect(await listWorkflows("cw", async () => ({ stdout: "{}" }))).toEqual([]);
	});

	test("the default exec reports a missing binary as empty", async () => {
		expect(await listWorkflows("/no/such/clockwerk-binary")).toEqual([]);
	});

	test("the default exec runs a real binary", async () => {
		const d = tmp();
		const bin = join(d, "fake");
		writeFileSync(bin, `#!/bin/sh\necho '[{"name":"scout"}]'\n`, { mode: 0o755 });
		expect((await listWorkflows(bin)).map((w) => w.name)).toEqual(["scout"]);
	});
});

describe("formatRun", () => {
	test("formats state, exit code, factory id, age and a clipped request", () => {
		const s = { run: run({ request: "r".repeat(80), startedAt: 0 }), state: "failed" as const, exitCode: 3, runId: "x1" };
		const line = formatRun(s, 45_000);
		expect(line).toContain("rabc123 · scout · failed (exit 3) · factory run x1 · 45s");
		expect(line).toContain("…");
		expect(formatRun({ run: run({ startedAt: 0 }), state: "running" }, 5 * 60_000)).toBe('rabc123 · scout · running · 5m · "map"');
		expect(formatRun({ run: run({ startedAt: 0 }), state: "passed" }, 2 * 3600_000)).toContain("2h");
	});
});
