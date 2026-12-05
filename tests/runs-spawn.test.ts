import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findRun, startRun } from "../extensions/core/runs.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "spawn-"));
const fake = (script: string) => {
	const bin = join(tmp(), "clockwerk");
	writeFileSync(bin, `#!/bin/sh\n${script}\n`);
	chmodSync(bin, 0o755);
	return bin;
};
const alive = () => false;

async function settle(dir: string, id: string, until: (s: Awaited<ReturnType<typeof findRun>>) => boolean) {
	for (let i = 0; i < 100; i++) {
		const s = await findRun(dir, id, alive);
		if (until(s)) return s!;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error("run did not settle");
}

describe("startRun with a fake binary", () => {
	test("prints the result JSON and exits 0: passed", async () => {
		const dir = tmp();
		const bin = fake(`echo '{"run_id":"f1","workflow":"scout","accepted":true,"exit_code":0}'`);
		const run = await startRun(dir, { binary: bin, workflow: "scout", request: "map it", cwd: tmp() });
		expect(run.pid).toBeGreaterThan(0);
		const s = await settle(dir, run.id, (x) => x?.state === "passed");
		expect(s.runId).toBe("f1");
	});

	test("receives the arguments, with -- so a request may start with a dash", async () => {
		const dir = tmp();
		const bin = fake(`echo "$@" >&2; echo '{"exit_code":0}'`);
		const run = await startRun(dir, { binary: bin, workflow: "scout", request: "-x y", cwd: tmp() });
		await settle(dir, run.id, (x) => x?.state === "passed");
		expect(readFileSync(join(dir, `${run.id}.err`), "utf8").trim()).toBe("workflow run -- scout -x y");
	});

	test("exits 3 with stderr: failed, the exit code kept", async () => {
		const dir = tmp();
		const bin = fake(`echo boom >&2; exit 3`);
		const run = await startRun(dir, { binary: bin, workflow: "scout", request: "x", cwd: tmp() });
		const s = await settle(dir, run.id, (x) => x?.state === "failed");
		expect(s.exitCode).toBe(3);
		expect(readFileSync(join(dir, `${run.id}.err`), "utf8")).toContain("boom");
	});

	test("prints nothing and exits 2: failed with exit 2", async () => {
		const dir = tmp();
		const run = await startRun(dir, { binary: fake("exit 2"), workflow: "scout", request: "x", cwd: tmp() });
		expect((await settle(dir, run.id, (x) => x?.state === "failed")).exitCode).toBe(2);
	});

	test("a missing binary rejects with an install hint and leaves no files", async () => {
		const dir = tmp();
		await expect(startRun(dir, { binary: "/no/such/clockwerk", workflow: "scout", request: "x", cwd: tmp() })).rejects.toThrow(/could not start .*cargo install clockwerk/);
		expect(readdirSync(dir)).toEqual([]);
	});

	test("a spawn that throws synchronously is reported the same way", async () => {
		const dir = tmp();
		const boom = (() => { throw new Error("nope"); }) as never;
		await expect(startRun(dir, { binary: "x", workflow: "w", request: "r", cwd: "/" }, boom)).rejects.toThrow(/could not start "x" \(nope\)/);
		expect(existsSync(join(dir, "r.json"))).toBe(false);
		const str = (() => { throw "plain"; }) as never;
		await expect(startRun(dir, { binary: "x", workflow: "w", request: "r", cwd: "/" }, str)).rejects.toThrow(/plain/);
	});
});

describe("startRun with a fake child", () => {
	test("a late error and an exit are absorbed; the exit is recorded, a failing write is ignored", async () => {
		const dir = tmp();
		const child = Object.assign(new EventEmitter(), { pid: 77, unref() {} });
		const fakeSpawn = (() => {
			queueMicrotask(() => child.emit("spawn"));
			return child;
		}) as never;
		const run = await startRun(dir, { binary: "x", workflow: "w", request: "r", cwd: "/" }, fakeSpawn);
		expect(run.pid).toBe(77);
		child.emit("error", new Error("late")); // would throw without a listener
		child.emit("exit", 4);
		await new Promise((r) => setTimeout(r, 50));
		expect(readFileSync(join(dir, `${run.id}.exit`), "utf8")).toBe("4");
		const dir2 = tmp();
		const child2 = Object.assign(new EventEmitter(), { pid: undefined, unref() {} });
		const run2 = await startRun(dir2, { binary: "x", workflow: "w", request: "r", cwd: "/" }, (() => { queueMicrotask(() => child2.emit("spawn")); return child2; }) as never);
		expect(run2.pid).toBe(0);
		rmSync(dir2, { recursive: true });
		child2.emit("exit", null); // the directory is gone: the write fails and is ignored
		await new Promise((r) => setTimeout(r, 50));
	});
});
