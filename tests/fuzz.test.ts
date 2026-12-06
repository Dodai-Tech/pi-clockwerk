// Randomised robustness tests ("fuzzing" without extra dependencies).
//
// The generator is seeded, so a failure prints a seed that reproduces it exactly:
//
//   FUZZ_SEED=12345 bun test tests/fuzz.test.ts --config=bunfig.fuzz.toml
//   FUZZ_ITERS=200000 bun test tests/fuzz.test.ts --config=bunfig.fuzz.toml   (the nightly workflow)
//
// One property per parser or pure function: assert what must ALWAYS hold, not one example.
import { describe, expect, it } from "bun:test";
import { parseCommand } from "../extensions/command/parse.ts";
import { sanitizeConfig } from "../extensions/core/config.ts";
import { sanitizeHeartbeat } from "../extensions/core/heartbeat.ts";

const ITERS = Number(process.env.FUZZ_ITERS ?? 400);
const SEED = Number(process.env.FUZZ_SEED ?? Math.floor(Math.random() * 2 ** 31));

/** mulberry32: small, fast, seedable. */
function rng(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Printable ASCII, mostly; sometimes control characters and lone surrogates. */
function text(r: () => number, max = 24): string {
	const len = Math.floor(r() * max);
	let s = "";
	for (let i = 0; i < len; i++) s += String.fromCharCode(r() < 0.8 ? 32 + Math.floor(r() * 95) : Math.floor(r() * 0xd800));
	return s;
}

/** Run `fn` ITERS times; on failure say which iteration and how to reproduce it. */
function fuzz(name: string, fn: (r: () => number) => void, iters = ITERS) {
	it(`${name} (seed ${SEED}, ${iters} runs)`, () => {
		const r = rng(SEED);
		for (let i = 0; i < iters; i++) {
			try {
				fn(r);
			} catch (e) {
				throw new Error(`iteration ${i}, reproduce with FUZZ_SEED=${SEED}: ${(e as Error).message}`);
			}
		}
	});
}

const kinds = ["status", "on", "off", "agents", "watch", "runs", "workflows", "doctor", "open", "install", "routines", "routine", "decide", "logs", "run", "kill", "help", "invalid"];

/** Random JSON-ish value: numbers, text, nested objects and arrays. */
function value(r: () => number, depth = 0): unknown {
	const k = Math.floor(r() * (depth > 2 ? 5 : 7));
	if (k === 0) return text(r);
	if (k === 1) return Math.floor(r() * 2e6 - 1e6) / (r() < 0.5 ? 1 : 7);
	if (k === 2) return r() < 0.5;
	if (k === 3) return null;
	if (k === 4) return [Number.NaN, Number.POSITIVE_INFINITY, -0][Math.floor(r() * 3)];
	if (k === 5) return Array.from({ length: Math.floor(r() * 3) }, () => value(r, depth + 1));
	return Object.fromEntries(Array.from({ length: Math.floor(r() * 4) }, () => [text(r, 6), value(r, depth + 1)]));
}

describe("fuzz", () => {
	fuzz("parseCommand never throws and always returns a known kind", (r) => {
		expect(kinds).toContain(parseCommand(text(r, 40)).kind);
		const words = ["run", "kill", "scout", "on", "\"", "-x", "agents", "  "];
		const line = Array.from({ length: Math.floor(r() * 5) }, () => words[Math.floor(r() * words.length)]).join(" ");
		expect(kinds).toContain(parseCommand(line).kind);
	});

	fuzz("sanitizeConfig turns any JSON into a valid config", (r) => {
		const raw = r() < 0.5 ? { enabled: value(r), showStatus: value(r), staleSeconds: value(r), binary: value(r) } : value(r);
		const c = sanitizeConfig(raw);
		expect(typeof c.enabled).toBe("boolean");
		expect(typeof c.showStatus).toBe("boolean");
		expect(Number.isInteger(c.staleSeconds) && c.staleSeconds >= 10 && c.staleSeconds <= 600).toBe(true);
		expect(c.binary.length <= 500 && c.binary === c.binary.trim()).toBe(true);
	});

	fuzz("sanitizeHeartbeat never throws; a result is always well formed", (r) => {
		const raw = r() < 0.6 ? { v: 1, session: value(r), pid: value(r), startedAt: value(r), lastSeen: value(r), state: value(r), turns: value(r), tokens: value(r), prompt: value(r) } : value(r);
		const hb = sanitizeHeartbeat(raw);
		if (!hb) return;
		expect(hb.v).toBe(1);
		expect(hb.session.length > 0 && hb.session.length <= 500).toBe(true);
		expect(Number.isInteger(hb.pid) && hb.pid > 0).toBe(true);
		expect(["idle", "thinking", "tool"]).toContain(hb.state);
		for (const n of [hb.turns, hb.toolCalls, hb.tokens]) expect(Number.isInteger(n) && n >= 0).toBe(true);
		expect(hb.prompt.length).toBeLessThanOrEqual(500);
	});
});
