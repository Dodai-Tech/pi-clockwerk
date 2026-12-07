import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clip, gitInfo, heartbeatArgs, type Heartbeat, MIN_WRITE_MS, Reporter, type Send } from "../extensions/core/heartbeat.ts";

const base: Heartbeat = { v: 1, session: "s1", pid: 42, cwd: "/w", repo: "w", branch: "main", model: "p/m", state: "idle", tool: "", prompt: "", turns: 0, toolCalls: 0, tokens: 0, startedAt: 1, lastSeen: 2 };
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

/** A Send that records every call, and the last report as fields. */
const recorder = () => {
	const calls: string[][] = [];
	const send: Send = async (args) => {
		calls.push(args);
		return true;
	};
	const last = (): Record<string, string> => {
		const fields: Record<string, string> = {};
		for (const a of [...calls].reverse().find((c) => !c.includes("--remove")) ?? []) {
			const [k, ...v] = a.slice(2).split("=");
			fields[k!] = v.join("=");
		}
		return fields;
	};
	return { calls, send, last };
};

describe("names and text", () => {
	test("secrets are masked before a prompt is clipped and written", () => {
		expect(clip("use sk-proj-abcdefghijklmnopqrstuvwx now")).toBe("use [redacted] now");
		expect(clip("password=hunter2222 and Bearer abcdef1234567890xyz")).toBe("password=[redacted] and Bearer [redacted]");
		expect(clip("AKIAIOSFODNN7EXAMPLE and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop")).toBe("[redacted] and [redacted]");
		expect(clip(`${"x".repeat(100)} sk-proj-abcdefghijklmnopqrstuvwx`)).not.toContain("sk-proj");
		expect(clip("the password field is required, and fn token_count() works")).toBe("the password field is required, and fn token_count() works");
	});

	test("clip flattens whitespace and cuts with an ellipsis", () => {
		expect(clip(" a \n b ")).toBe("a b");
		expect(clip("x".repeat(200))).toHaveLength(120);
		expect(clip("x".repeat(200)).endsWith("…")).toBe(true);
		expect(clip(5)).toBe("");
	});
});

describe("gitInfo", () => {
	test("reads the branch from a .git directory, from a subfolder", async () => {
		const root = tmp("git-");
		mkdirSync(join(root, ".git"));
		writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/feat/x\n");
		mkdirSync(join(root, "a", "b"), { recursive: true });
		expect(await gitInfo(join(root, "a", "b"))).toEqual({ repo: root.split("/").pop()!, branch: "feat/x" });
	});

	test("a detached HEAD shows 7 characters", async () => {
		const root = tmp("git-");
		mkdirSync(join(root, ".git"));
		writeFileSync(join(root, ".git", "HEAD"), "0123456789abcdef\n");
		expect((await gitInfo(root)).branch).toBe("0123456");
	});

	test("a worktree .git file points at the git dir (absolute and relative)", async () => {
		const root = tmp("git-");
		const gd = join(root, "real");
		mkdirSync(gd);
		writeFileSync(join(gd, "HEAD"), "ref: refs/heads/wt\n");
		const w1 = join(root, "w1");
		mkdirSync(w1);
		writeFileSync(join(w1, ".git"), `gitdir: ${gd}\n`);
		expect((await gitInfo(w1)).branch).toBe("wt");
		const w2 = join(root, "w2");
		mkdirSync(w2);
		writeFileSync(join(w2, ".git"), "gitdir: ../real\n");
		expect((await gitInfo(w2)).branch).toBe("wt");
	});

	test("a bad .git file, a missing HEAD, or no repo falls back to the folder name", async () => {
		const root = tmp("git-");
		const bad = join(root, "bad");
		mkdirSync(bad);
		writeFileSync(join(bad, ".git"), "nonsense");
		expect(await gitInfo(bad)).toEqual({ repo: "bad", branch: "" });
		const nohead = join(root, "nohead");
		mkdirSync(join(nohead, ".git"), { recursive: true });
		expect(await gitInfo(nohead)).toEqual({ repo: "nohead", branch: "" });
		expect((await gitInfo("/")).branch).toBe("");
	});
});

describe("heartbeatArgs", () => {
	test("every field travels as --key=value, so a prompt that starts with a dash is still a value", () => {
		expect(heartbeatArgs({ ...base, state: "tool", tool: "bash", prompt: "-x --rm", turns: 3, toolCalls: 5, tokens: 99 })).toEqual([
			"--session=s1", "--pid=42", "--state=tool", "--tool=bash", "--prompt=-x --rm", "--model=p/m", "--cwd=/w", "--repo=w", "--branch=main", "--turns=3", "--tool-calls=5", "--tokens=99",
		]);
	});

	test("the run link is sent only when there is one", () => {
		expect(heartbeatArgs({ ...base, runId: "r9", agent: "scout" }).slice(-2)).toEqual(["--run-id=r9", "--agent=scout"]);
		expect(heartbeatArgs(base).some((a) => a.startsWith("--run-id") || a.startsWith("--agent"))).toBe(false);
	});
});

describe("Reporter", () => {
	let t: number;
	const init = { session: "s1", pid: 42, cwd: "/w", repo: "w", branch: "main", model: "p/m" };
	beforeEach(() => {
		t = 1000;
	});

	test("the first update reports; same state within a second does not; a change does", async () => {
		const rec = recorder();
		const r = new Reporter(rec.send, init, () => t);
		await r.update();
		expect(rec.last().state).toBe("idle");
		t += 100;
		await r.update({ turns: 1 });
		expect(rec.calls).toHaveLength(1); // throttled
		expect(r.current.turns).toBe(1);
		t += 100;
		await r.update({ state: "tool", tool: "bash" });
		expect(rec.last()).toMatchObject({ state: "tool", tool: "bash", turns: "1" });
		await r.update({ tool: "read" });
		expect(rec.last().tool).toBe("read");
		t += MIN_WRITE_MS;
		await r.update({ tokens: 9 });
		expect(rec.last().tokens).toBe("9");
	});

	test("touch always reports and refreshes lastSeen", async () => {
		const rec = recorder();
		const r = new Reporter(rec.send, init, () => t);
		await r.touch();
		t += 10;
		await r.touch();
		expect(rec.calls).toHaveLength(2);
		expect(r.current.lastSeen).toBe(1010);
	});

	test("stop removes the heartbeat and later calls do nothing", async () => {
		const rec = recorder();
		const r = new Reporter(rec.send, init, () => t);
		await r.update();
		await r.stop();
		expect(rec.calls.at(-1)).toEqual(["--session=s1", "--remove"]);
		const n = rec.calls.length;
		await r.update({ state: "tool" });
		await r.touch();
		expect(rec.calls).toHaveLength(n);
	});

	test("a send that fails or throws never throws out of the reporter", async () => {
		const failing = new Reporter(async () => false, init, () => t);
		await failing.update({ state: "tool" });
		await failing.touch();
		await failing.stop();
		const throwing = new Reporter(async () => {
			throw new Error("spawn");
		}, init, () => t);
		await throwing.update({ state: "tool" });
		await throwing.touch();
		await throwing.stop();
	});

	test("a throwing clock never throws out of update or touch", async () => {
		let n = 0;
		const r = new Reporter(recorder().send, init, () => {
			if (n++ > 0) throw new Error("clock");
			return 1;
		});
		await r.update({ state: "tool" });
		await r.touch();
	});

	test("the run link comes from the init", async () => {
		const rec = recorder();
		const r = new Reporter(rec.send, { ...init, runId: "r9", agent: "scout" });
		await r.update();
		expect(rec.last()).toMatchObject({ "run-id": "r9", agent: "scout" });
	});
});
