// The heartbeat is the contract between this plugin (the writer) and clockwerk-core (the reader):
// what Reporter writes must validate against the schema core generates from its Rust type, and the copy
// kept here must be the one in the clockwerk-sw-factory checkout (contract.md §4).
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Reporter } from "../extensions/core/heartbeat.ts";
import { tmp } from "./helpers.ts";

const fixture = join(import.meta.dir, "fixtures", "heartbeat.schema.json");
const schema = JSON.parse(readFileSync(fixture, "utf8")) as { required: string[]; properties: Record<string, { type: string | string[]; minimum?: number }>; additionalProperties?: boolean };

/** The few JSON Schema keywords core's schema uses: type (with null), integer, minimum, required. */
function validate(value: Record<string, unknown>): string[] {
	const errors: string[] = [];
	for (const key of schema.required) if (!(key in value)) errors.push(`missing ${key}`);
	for (const [key, v] of Object.entries(value)) {
		const prop = schema.properties[key];
		if (!prop) {
			if (schema.additionalProperties === false) errors.push(`unknown ${key}`);
			continue;
		}
		const types = Array.isArray(prop.type) ? prop.type : [prop.type];
		const ok = types.some((t) => (t === "null" ? v === null : t === "integer" ? Number.isInteger(v) : t === "string" ? typeof v === "string" : typeof v === t));
		if (!ok) errors.push(`${key}: ${JSON.stringify(v)} is not ${types.join("|")}`);
		if (typeof v === "number" && prop.minimum !== undefined && v < prop.minimum) errors.push(`${key} below ${prop.minimum}`);
	}
	return errors;
}

describe("heartbeat schema", () => {
	test("a heartbeat written by Reporter validates, idle and busy, with and without a run", async () => {
		const dir = tmp("schema-");
		const r = new Reporter(dir, { session: "s1", pid: process.pid, cwd: "/w", repo: "w", branch: "main", model: "p/m" });
		await r.update();
		expect(validate(JSON.parse(readFileSync(join(dir, "s1.json"), "utf8")))).toEqual([]);
		const r2 = new Reporter(dir, { session: "s2", pid: process.pid, cwd: "/w", repo: "w", branch: "", model: "", runId: "r1", agent: "builder" });
		await r2.update({ state: "tool", tool: "bash", prompt: "x", turns: 2, toolCalls: 3, tokens: 99 });
		expect(validate(JSON.parse(readFileSync(join(dir, "s2.json"), "utf8")))).toEqual([]);
	});

	test("the validator itself catches what it should", () => {
		expect(validate({ v: 1 })).toContain("missing session");
		expect(validate({ v: 1, session: "s", pid: 1.5, startedAt: 0, lastSeen: 0 })).toEqual(['pid: 1.5 is not integer']);
		expect(validate({ v: 1, session: "s", pid: -1, startedAt: 0, lastSeen: 0 })).toContain("pid below 0");
		expect(validate({ v: 1, session: "s", pid: 1, startedAt: 0, lastSeen: 0, runId: null, extra: 1 })).toEqual([]);
	});

	test("the copy here is the one in the clockwerk-sw-factory checkout, when there is one", () => {
		const theirs = join(homedir(), "Projects", "clockwerk-sw-factory", "schemas", "heartbeat.schema.json");
		if (!existsSync(theirs)) return;
		expect(readFileSync(fixture, "utf8")).toBe(readFileSync(theirs, "utf8"));
	});
});
