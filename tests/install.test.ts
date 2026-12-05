import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CORE_VERSION } from "../extensions/core/binary.ts";
import { installPlan, lockHeld, lockPath, logPath, startInstall } from "../extensions/core/install.ts";
import { tmp } from "./helpers.ts";

describe("installPlan", () => {
	test("no cargo, no plan", () => {
		expect(installPlan({ cargo: () => undefined })).toBeUndefined();
	});

	test("a local checkout is built from source, otherwise the tested version comes from crates.io", () => {
		const checkout = join("/h", "Projects", "clockwerk-sw-factory", "crates", "clockwerk-cli");
		const local = installPlan({ home: "/h", cargo: () => "/c/cargo", exists: (p) => p === join(checkout, "Cargo.toml") });
		expect(local).toEqual({ cmd: "/c/cargo", args: ["install", "--path", checkout, "--locked", "--force"], from: checkout });
		const remote = installPlan({ home: "/h", cargo: () => "/c/cargo", exists: () => false });
		expect(remote?.args).toEqual(["install", "clockwerk-cli", "--locked", "--version", CORE_VERSION]);
		expect(() => installPlan()).not.toThrow();
	});
});

describe("lockHeld", () => {
	test("held by a live process only", () => {
		const dir = tmp("lock-");
		const f = join(dir, "l");
		expect(lockHeld(f, () => true)).toBe(false); // no file
		writeFileSync(f, "123");
		expect(lockHeld(f, (p) => p === 123)).toBe(true);
		expect(lockHeld(f, () => false)).toBe(false); // stale: its owner is gone
		writeFileSync(f, "garbage");
		expect(lockHeld(f, () => true)).toBe(false);
	});
});

describe("startInstall", () => {
	const plan = { cmd: "cargo", args: ["install", "x"], from: "here" };
	const fakeSpawn = () => {
		const child = Object.assign(new EventEmitter(), { pid: 4242, unref() {} });
		return { child, spawnFn: (() => child) as never };
	};

	test("without cargo it says so", () => {
		const r = startInstall(tmp("agent-"), { plan: undefined });
		expect(r).toMatchObject({ ok: false, reason: "no-cargo" });
	});

	test("starts in the background, holds the lock, releases it when the build ends", () => {
		const dir = tmp("agent-");
		const { child, spawnFn } = fakeSpawn();
		const r = startInstall(dir, { plan, spawnFn, alive: () => false });
		expect(r).toEqual({ ok: true, log: logPath(dir) });
		expect(readFileSync(lockPath(dir), "utf8")).toBe("4242");
		child.emit("exit", 0);
		expect(existsSync(lockPath(dir))).toBe(false);
	});

	test("a second install while one runs is refused", () => {
		const dir = tmp("agent-");
		mkdirSync(join(dir, "clockwerk"), { recursive: true });
		writeFileSync(lockPath(dir), "77");
		const r = startInstall(dir, { plan, spawnFn: (() => { throw new Error("must not spawn"); }) as never, alive: (p) => p === 77 });
		expect(r).toMatchObject({ ok: false, reason: "busy" });
	});

	test("a stale lock is taken over; a failing build or a spawn error releases the lock", () => {
		const dir = tmp("agent-");
		mkdirSync(join(dir, "clockwerk"), { recursive: true });
		writeFileSync(lockPath(dir), "77");
		const { child, spawnFn } = fakeSpawn();
		expect(startInstall(dir, { plan, spawnFn, alive: () => false }).ok).toBe(true);
		child.emit("error", new Error("ENOENT"));
		expect(existsSync(lockPath(dir))).toBe(false);
		const boom = startInstall(dir, { plan, spawnFn: (() => { throw new Error("nope"); }) as never, alive: () => false });
		expect(boom).toMatchObject({ ok: false, reason: "error" });
		expect(existsSync(lockPath(dir))).toBe(false);
		const str = startInstall(dir, { plan, spawnFn: (() => { throw "plain"; }) as never, alive: () => false });
		expect(str.ok === false && str.message).toContain("plain");
	});

	test("the default liveness check sees this very process", () => {
		const dir = tmp("agent-");
		mkdirSync(join(dir, "clockwerk"), { recursive: true });
		writeFileSync(lockPath(dir), String(process.pid));
		expect(startInstall(dir, { plan })).toMatchObject({ ok: false, reason: "busy" });
		writeFileSync(lockPath(dir), String(2 ** 30)); // no such process: stale
		const { spawnFn } = fakeSpawn();
		expect(startInstall(dir, { plan, spawnFn }).ok).toBe(true);
	});

	test("a child without a pid still locks (with ours)", () => {
		const dir = tmp("agent-");
		const child = Object.assign(new EventEmitter(), { pid: undefined, unref() {} });
		startInstall(dir, { plan, spawnFn: (() => child) as never, alive: () => false });
		expect(readFileSync(lockPath(dir), "utf8")).toBe(String(process.pid));
	});

	test("the real spawn runs a real command and leaves a log", async () => {
		const dir = tmp("agent-");
		const r = startInstall(dir, { plan: { cmd: "sh", args: ["-c", "echo built"], from: "test" }, alive: () => false });
		expect(r.ok).toBe(true);
		for (let i = 0; i < 50 && existsSync(lockPath(dir)); i++) await new Promise((x) => setTimeout(x, 40));
		expect(readFileSync(logPath(dir), "utf8")).toContain("built");
		expect(existsSync(lockPath(dir))).toBe(false);
	});
});
