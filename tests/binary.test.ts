import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CORE_VERSION, call, cli, onPath, packagedBinary, packageName, PLATFORMS, type RunFile, resolveBinary } from "../extensions/core/binary.ts";
import { fakeCli } from "./helpers.ts";

const installed = (path = "/n/@pi-clockwerk/linux-x64/package.json") => ({ resolve: () => path, exists: () => true });
const none = { resolve: () => { throw new Error("MODULE_NOT_FOUND"); }, exists: () => false };

describe("packageName and packagedBinary", () => {
	test("the five platforms have a package, others do not", () => {
		expect(PLATFORMS).toHaveLength(5);
		expect(packageName("linux", "x64")).toBe("@pi-clockwerk/linux-x64");
		expect(packageName("win32", "x64")).toBe("@pi-clockwerk/win32-x64");
		expect(packageName("freebsd", "x64")).toBeUndefined();
		expect(packageName()).toBeDefined();
	});

	test("found next to the package.json, .exe on windows", () => {
		expect(packagedBinary({ platform: "linux", arch: "x64", ...installed() })).toBe(join("/n/@pi-clockwerk/linux-x64", "bin", "clockwerk-cli"));
		expect(packagedBinary({ platform: "win32", arch: "x64", ...installed("/n/p/package.json") })).toBe(join("/n/p", "bin", "clockwerk-cli.exe"));
	});

	test("not installed, file missing, unsupported platform: undefined, never a throw", () => {
		expect(packagedBinary({ platform: "linux", arch: "x64", ...none })).toBeUndefined();
		expect(packagedBinary({ platform: "linux", arch: "x64", resolve: () => "/n/p/package.json", exists: () => false })).toBeUndefined();
		expect(packagedBinary({ platform: "plan9", arch: "x64", ...installed() })).toBeUndefined();
		expect(packagedBinary()).toBeUndefined(); // the real lookup: no platform package here
	});
});

describe("onPath and resolveBinary", () => {
	test("PATH lookup skips empty entries, adds .exe on windows", () => {
		const exists = (p: string) => p === join("/b", "clockwerk-cli");
		expect(onPath("clockwerk-cli", { pathVar: `::/a:/b`, exists })).toBe(join("/b", "clockwerk-cli"));
		expect(onPath("clockwerk-cli", { pathVar: "/a", exists })).toBeUndefined();
		expect(onPath("x", { platform: "win32", pathVar: "C:\\a", exists: (p) => p.endsWith("x.exe") })).toContain("x.exe");
		expect(onPath("x", { pathVar: "" , exists: () => true })).toBeUndefined();
		expect(onPath("definitely-not-a-binary-xyz")).toBeUndefined();
	});

	test("setting, then packaged, then clockwerk-cli on PATH, then clockwerk on PATH, then nothing", () => {
		const env = { platform: "linux", arch: "x64", pathVar: "/p" };
		expect(resolveBinary(" /opt/cw ", { ...env, ...installed() })).toEqual({ path: "/opt/cw", source: "config" });
		expect(resolveBinary("", { ...env, ...installed() })).toEqual({ path: join("/n/@pi-clockwerk/linux-x64", "bin", "clockwerk-cli"), source: "packaged" });
		const both = (p: string) => p === join("/p", "clockwerk-cli") || p === join("/p", "clockwerk");
		expect(resolveBinary("", { ...env, resolve: none.resolve, exists: both })).toEqual({ path: join("/p", "clockwerk-cli"), source: "path" });
		expect(resolveBinary("", { ...env, resolve: none.resolve, exists: (p) => p === join("/p", "clockwerk") })).toEqual({ path: join("/p", "clockwerk"), source: "path" });
		expect(resolveBinary("", { ...env, ...none })).toBeUndefined();
	});
});

describe("call", () => {
	const ran = (r: Partial<{ stdout: string; stderr: string; code: number }>): RunFile => async () => ({ stdout: "", stderr: "", code: 0, ...r });

	test("parses JSON and appends --json", async () => {
		let seen: string[] = [];
		const run: RunFile = async (_f, args) => {
			seen = args;
			return { stdout: '{"a":1}', stderr: "", code: 0 };
		};
		expect(await call("b", ["live"], {}, run)).toEqual({ ok: true, data: { a: 1 } });
		expect(seen).toEqual(["live", "--json"]);
	});

	test("a failing exit with {error} gives that message and the code", async () => {
		expect(await call("b", ["x"], {}, ran({ stdout: '{"error":"no run"}', code: 2 }))).toEqual({ ok: false, code: 2, error: "no run" });
		expect(await call("b", ["x"], {}, ran({ stdout: "{}", stderr: " boom ", code: 1 }))).toEqual({ ok: false, code: 1, error: "boom" });
		expect(await call("b", ["x"], {}, ran({ stdout: "[]", code: 3 }))).toEqual({ ok: false, code: 3, error: "exit 3" });
		expect(await call("b", ["x"], {}, ran({ stdout: "null", code: 3 }))).toMatchObject({ ok: false, error: "exit 3" });
	});

	test("no JSON on stdout is an error, with stderr when there is some", async () => {
		expect(await call("b", ["x"], {}, ran({ stdout: "oops", stderr: "usage" }))).toEqual({ ok: false, code: 0, error: "usage" });
		expect(await call("b", ["x"], {}, ran({ stdout: "" }))).toMatchObject({ ok: false, error: "b printed no JSON (exit 0)" });
	});

	test("a missing binary or a spawn failure never throws", async () => {
		const r = await call("/no/such/clockwerk-cli", ["x"]);
		expect(r).toMatchObject({ ok: false });
		expect(!r.ok && r.error).toContain("could not run /no/such/clockwerk-cli (ENOENT)");
		const odd = await call("b", ["x"], {}, async () => { throw new Error("kaput"); });
		expect(!odd.ok && odd.error).toContain("kaput");
		const str = await call("b", ["x"], {}, async () => { throw "plain"; });
		expect(!str.ok && str.error).toContain("plain");
	});

	test("a slow binary times out", async () => {
		const bin = fakeCli({ live: "sleep 5" });
		const r = await call(bin, ["live"], { timeoutMs: 100 });
		expect(r.ok).toBe(false);
	});
});

describe("typed wrappers against a fake binary", () => {
	const bin = fakeCli({
		live: `echo '[{"session":"s"}]'`,
		"workflow list": `echo '[{"name":"scout","description":"d","example":"e"}]'`,
		"workflow run": `echo '{"run_id":"abc"}'`,
		"run list": `echo '[{"run_id":"a","workflow":"scout","status":"running"}]'`,
		"run status": `echo '{"error":"no run"}'; exit 2`,
		"run kill": `echo '{"run_id":"abc","killed":true}'`,
		doctor: `echo '{"version":"1","models":true,"stamped":true,"database":true,"live_dir":true,"problems":[]}'`,
		"run logs": `echo '{"run_id":"r1","lines":["a","b"]}'`,
		"run approve": `echo '{"run_id":"r1","approved":true}'`,
		"run reject": `echo '{"run_id":"r1","approved":false}'`,
		"recipe list": `echo '[{"name":"make-it","description":"build it","read_only":false,"agents":["writer"],"steps":[{"name":"w","kind":"agent"}]}]'`,
		"routine list": `echo '[{"name":"nightly","schedule":"0 3 * * *","timezone":"UTC","target":"scout","status":"ok"}]'`,
		"routine run": `echo '{"run_id":"rman","reused":false}'`,
		"routine pause": `echo '{"routine":"nightly","paused":true}'`,
		"routine resume": `echo '{"routine":"nightly","paused":false}'`,
	});

	test("each wrapper calls its command and returns the JSON", async () => {
		expect((await cli.live(bin)).ok).toBe(true);
		expect(await cli.workflows(bin)).toMatchObject({ ok: true });
		expect(await cli.runStart(bin, "scout", "-x y")).toEqual({ ok: true, data: { run_id: "abc" } });
		expect(await cli.runList(bin, 5)).toMatchObject({ ok: true });
		expect(await cli.runStatus(bin, "x")).toEqual({ ok: false, code: 2, error: "no run" });
		expect(await cli.runKill(bin, "abc")).toMatchObject({ ok: true, data: { killed: true } });
		expect(await cli.doctor(bin)).toMatchObject({ ok: true });
		expect(await cli.runLogs(bin, "r1", 30)).toMatchObject({ ok: true, data: { lines: ["a", "b"] } });
		expect(await cli.runApprove(bin, "r1")).toMatchObject({ ok: true, data: { approved: true } });
		expect(await cli.runReject(bin, "r1")).toMatchObject({ ok: true, data: { approved: false } });
		expect(await cli.recipes(bin)).toMatchObject({ ok: true, data: [{ name: "make-it" }] });
		expect(await cli.routines(bin)).toMatchObject({ ok: true, data: [{ name: "nightly" }] });
		expect(await cli.routineRun(bin, "nightly")).toMatchObject({ ok: true, data: { run_id: "rman" } });
		expect(await cli.routinePause(bin, "nightly")).toMatchObject({ ok: true, data: { paused: true } });
		expect(await cli.routineResume(bin, "nightly")).toMatchObject({ ok: true, data: { paused: false } });
	});

	test("a recipe name becomes --recipe and the placeholder workflow", async () => {
		const logged = fakeCli({ "workflow run": `echo "$@" >> "$0.log"; echo '{"run_id":"abc"}'` });
		await cli.runStart(logged, "recipe:make-it", "go", { key: "k1" });
		expect((await Bun.file(`${logged}.log`).text()).trim()).toBe("workflow run --detach --key k1 --recipe make-it -- recipe go --json");
	});

	test("run start puts -- before the request so it may start with a dash", async () => {
		const logged = fakeCli({ "workflow run": `echo "$@" >> "$0.log"; echo '{"run_id":"abc"}'` });
		await cli.runStart(logged, "scout", "-x y");
		await cli.runStart(logged, "scout", "z", { key: "pi-call-9" });
		expect((await Bun.file(`${logged}.log`).text()).trim().split("\n")).toEqual(["workflow run --detach -- scout -x y --json", "workflow run --detach --key pi-call-9 -- scout z --json"]);
	});
});

describe("the packaged binaries are pinned to the core this plugin was tested with", () => {
	const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { optionalDependencies?: Record<string, string> };

	test("package.json lists exactly the five platform packages at CORE_VERSION", () => {
		expect(Object.keys(pkg.optionalDependencies ?? {}).sort()).toEqual(PLATFORMS.map((p) => `@pi-clockwerk/${p}`).sort());
		for (const v of Object.values(pkg.optionalDependencies ?? {})) expect(v).toBe(CORE_VERSION);
	});
});
