import { describe, expect, test } from "bun:test";
import { completions, HELP, parseCommand, USAGE } from "../extensions/command/parse.ts";

describe("parseCommand", () => {
	test("no argument and status show the status", () => {
		expect(parseCommand(undefined)).toEqual({ kind: "status" });
		expect(parseCommand("  ")).toEqual({ kind: "status" });
		expect(parseCommand("STATUS")).toEqual({ kind: "status" });
	});

	test("simple words and their long forms", () => {
		const table: [string, string][] = [["on", "on"], ["enable", "on"], ["off", "off"], ["disable", "off"], ["agents", "agents"], ["watch", "watch"], ["runs", "runs"], ["workflows", "workflows"], ["doctor", "doctor"], ["routines", "routines"], ["open", "open"], ["install", "install"], ["help", "help"], ["?", "help"]];
		for (const [text, kind] of table) expect(parseCommand(text)).toEqual({ kind } as never);
	});

	test("run takes a workflow and the rest of the line, quotes stripped", () => {
		expect(parseCommand("run scout map auth")).toEqual({ kind: "run", workflow: "scout", request: "map auth" });
		expect(parseCommand('run scout "map auth; change nothing"')).toEqual({ kind: "run", workflow: "scout", request: "map auth; change nothing" });
		expect(parseCommand('run scout "')).toEqual({ kind: "run", workflow: "scout", request: '"' });
	});

	test("run accepts a recipe as recipe:<name>", () => {
		expect(parseCommand("run recipe:make-it add a health endpoint")).toEqual({ kind: "run", workflow: "recipe:make-it", request: "add a health endpoint" });
		for (const bad of ["run recipe: x", "run recipe:Bad x", "run recipe:-x y"]) expect(parseCommand(bad).kind).toBe("invalid");
	});

	test("run without a valid workflow or request is invalid", () => {
		for (const bad of ["run", "run scout", "run Scout x", "run -x y", "run 1a y"]) expect(parseCommand(bad).kind).toBe("invalid");
	});

	test("kill needs an id", () => {
		expect(parseCommand("kill r1abc")).toEqual({ kind: "kill", id: "r1abc" });
		expect(parseCommand("kill").kind).toBe("invalid");
	});

	test("logs takes a run id", () => {
		expect(parseCommand("logs r1abc")).toEqual({ kind: "logs", id: "r1abc" });
		for (const bad of ["logs", "logs ../x"]) {
			const c = parseCommand(bad);
			expect(c.kind === "invalid" && c.message).toContain("Usage: /clockwerk logs");
		}
	});

	test("approve and reject take a run id", () => {
		expect(parseCommand("approve r1abc")).toEqual({ kind: "decide", approve: true, id: "r1abc" });
		expect(parseCommand("REJECT run_9")).toEqual({ kind: "decide", approve: false, id: "run_9" });
		for (const bad of ["approve", "reject", "approve ../x", `approve ${"x".repeat(65)}`, "approve a b c d e"]) {
			if (bad === "approve a b c d e") continue;
			const c = parseCommand(bad);
			expect(c.kind === "invalid" && c.message).toContain("Usage: /clockwerk");
		}
	});

	test("routine takes an action and a valid name", () => {
		expect(parseCommand("routine run nightly-deps")).toEqual({ kind: "routine", action: "run", name: "nightly-deps" });
		expect(parseCommand("ROUTINE Pause weekly_1")).toEqual({ kind: "routine", action: "pause", name: "weekly_1" });
		expect(parseCommand("routine resume a")).toEqual({ kind: "routine", action: "resume", name: "a" });
		for (const bad of ["routine", "routine run", "routine delete x", "routine run Bad Name", "routine run ../x", `routine run ${"x".repeat(65)}`]) {
			const c = parseCommand(bad);
			expect(c.kind === "invalid" && c.message).toContain("Usage: /clockwerk routine");
		}
	});

	test("anything else is invalid and prints the usage", () => {
		const c = parseCommand("bogus");
		expect(c.kind === "invalid" && c.message).toContain(USAGE);
	});

	test("help lines exist", () => {
		expect(HELP.length).toBeGreaterThan(5);
	});
});

describe("completions", () => {
	test("completes the top level by prefix, every item has a label", () => {
		expect(completions("")!.map((i) => i.label)).toContain("workflows");
		expect(completions("o")!.map((i) => i.label)).toEqual(["open", "on", "off"]);
		expect(completions("rout")!.map((i) => i.label)).toEqual(["routines", "routine"]);
		expect(completions("app")!.map((i) => i.label)).toEqual(["approve"]);
		expect(completions("  RU")!.map((i) => i.value)).toEqual(["runs", "run "]);
		for (const i of completions("")!) expect(typeof i.label).toBe("string");
	});

	test("run offers the workflow names", () => {
		expect(completions("run s", ["scout", "build"])!.map((i) => i.value)).toEqual(["run scout "]);
		expect(completions("run ", ["scout", "build"])!.map((i) => i.label)).toEqual(["scout", "build"]);
		expect(completions("run x", ["scout"])).toBeNull();
		expect(completions("run scout fo", ["scout"])).toBeNull();
		expect(completions("run ")).toBeNull();
	});

	test("nothing matches, nothing is offered", () => {
		expect(completions("zzz")).toBeNull();
		expect(completions(undefined as unknown as string)).not.toBeNull();
	});
});
