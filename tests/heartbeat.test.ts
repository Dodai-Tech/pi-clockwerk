import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clip, gitInfo, type Heartbeat, heartbeatPath, liveDir, MIN_WRITE_MS, Reporter, removeHeartbeat, safeName, sanitizeHeartbeat, writeHeartbeat } from "../extensions/core/heartbeat.ts";

const base: Heartbeat = { v: 1, session: "s1", pid: 42, cwd: "/w", repo: "w", branch: "main", model: "p/m", state: "idle", tool: "", prompt: "", turns: 0, toolCalls: 0, tokens: 0, startedAt: 1, lastSeen: 2 };
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

describe("names and text", () => {
	test("safeName replaces odd characters, cuts, never empty", () => {
		expect(safeName("a/b c")).toBe("a_b_c");
		expect(safeName("x".repeat(300))).toHaveLength(100);
		expect(safeName("")).toBe("unknown");
		expect(heartbeatPath("/d", "a b")).toBe(join("/d", "a_b.json"));
		expect(liveDir("/a")).toBe(join("/a", "clockwerk", "live"));
		expect(liveDir()).toContain("clockwerk");
	});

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

describe("sanitizeHeartbeat", () => {
	test("a valid heartbeat survives", () => {
		expect(sanitizeHeartbeat(base)).toEqual(base);
	});

	test("bad identity drops the file", () => {
		for (const raw of [null, 5, [], {}, { ...base, v: 2 }, { ...base, session: "" }, { ...base, pid: 0 }, { ...base, pid: 1.5 }, { ...base, startedAt: "x" }, { ...base, lastSeen: Number.NaN }]) expect(sanitizeHeartbeat(raw)).toBeUndefined();
	});

	test("bad optional fields are defaulted", () => {
		const hb = sanitizeHeartbeat({ ...base, state: "dancing", cwd: 5, turns: -3, tokens: 2.9, prompt: "x".repeat(900) })!;
		expect(hb.state).toBe("idle");
		expect(hb.cwd).toBe("");
		expect(hb.turns).toBe(0);
		expect(hb.tokens).toBe(2);
		expect(hb.prompt).toHaveLength(500);
		expect(sanitizeHeartbeat({ ...base, state: "tool" })!.state).toBe("tool");
		expect(sanitizeHeartbeat({ ...base, state: "thinking" })!.state).toBe("thinking");
	});
});

describe("write and remove", () => {
	test("write is atomic-by-rename and leaves no temp file; remove deletes", async () => {
		const dir = join(tmp("hb-"), "live");
		expect(await writeHeartbeat(dir, base)).toBe(true);
		expect(readdirSync(dir)).toEqual(["s1.json"]);
		expect(JSON.parse(readFileSync(join(dir, "s1.json"), "utf8"))).toEqual(base);
		await removeHeartbeat(dir, "s1");
		expect(readdirSync(dir)).toEqual([]);
		await removeHeartbeat(dir, "missing"); // no throw
	});

	test("concurrent writes all succeed", async () => {
		const dir = tmp("hb-");
		const r = await Promise.all([1, 2, 3, 4, 5].map((n) => writeHeartbeat(dir, { ...base, turns: n })));
		expect(r.every(Boolean)).toBe(true);
		expect(readdirSync(dir)).toEqual(["s1.json"]);
	});

	test("a failed write returns false and leaves nothing", async () => {
		const parent = tmp("hb-");
		const dir = join(parent, "d");
		mkdirSync(join(dir, "s1.json"), { recursive: true }); // rename onto a directory fails
		expect(await writeHeartbeat(dir, base)).toBe(false);
		expect(readdirSync(dir)).toEqual(["s1.json"]);
		writeFileSync(join(parent, "file"), "");
		expect(await writeHeartbeat(join(parent, "file", "sub"), base)).toBe(false); // mkdir fails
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

describe("Reporter", () => {
	let dir: string;
	let t: number;
	const init = { session: "s1", pid: 42, cwd: "/w", repo: "w", branch: "main", model: "p/m" };
	const make = () => new Reporter(dir, init, () => t);
	const file = () => JSON.parse(readFileSync(join(dir, "s1.json"), "utf8")) as Heartbeat;
	beforeEach(() => {
		dir = tmp("rep-");
		t = 1000;
	});

	test("the first update writes; same state within a second does not; a change does", async () => {
		const r = make();
		await r.update();
		expect(file().state).toBe("idle");
		t += 100;
		await r.update({ turns: 1 });
		expect(file().turns).toBe(0); // throttled
		expect(r.current.turns).toBe(1);
		t += 100;
		await r.update({ state: "tool", tool: "bash" });
		expect(file()).toMatchObject({ state: "tool", tool: "bash", turns: 1 });
		await r.update({ tool: "read" });
		expect(file().tool).toBe("read");
		t += MIN_WRITE_MS;
		await r.update({ tokens: 9 });
		expect(file().tokens).toBe(9);
	});

	test("touch always writes and refreshes lastSeen", async () => {
		const r = make();
		await r.touch();
		t += 10;
		await r.touch();
		expect(file().lastSeen).toBe(1010);
	});

	test("stop removes the file and later calls do nothing", async () => {
		const r = make();
		await r.update();
		await r.stop();
		expect(existsSync(join(dir, "s1.json"))).toBe(false);
		await r.update({ state: "tool" });
		await r.touch();
		expect(existsSync(join(dir, "s1.json"))).toBe(false);
	});

	test("an unwritable directory never throws", async () => {
		const parent = tmp("rep-");
		writeFileSync(join(parent, "f"), "");
		const r = new Reporter(join(parent, "f", "x"), init, () => t);
		await r.update({ state: "tool" });
		await r.touch();
		await r.stop();
	});

	test("a throwing clock never throws out of update or touch", async () => {
		let n = 0;
		const r = new Reporter(dir, init, () => {
			if (n++ > 0) throw new Error("clock");
			return 1;
		});
		await r.update({ state: "tool" });
		await r.touch();
	});
});

describe("run link", () => {
	test("runId and agent survive sanitizing and are dropped when empty", () => {
		expect(sanitizeHeartbeat({ ...base, runId: "r1", agent: "builder" })).toMatchObject({ runId: "r1", agent: "builder" });
		expect(sanitizeHeartbeat({ ...base, runId: "", agent: 5 })).not.toHaveProperty("runId");
		expect(sanitizeHeartbeat({ ...base, host: "nas" })).toMatchObject({ host: "nas" });
	});

	test("the reporter writes them from its init", async () => {
		const dir = tmp("hb-");
		const r = new Reporter(dir, { session: "s1", pid: 1, cwd: "/", repo: "r", branch: "", model: "", runId: "r9", agent: "scout" });
		await r.update();
		expect(JSON.parse(readFileSync(join(dir, "s1.json"), "utf8"))).toMatchObject({ runId: "r9", agent: "scout" });
	});
});
