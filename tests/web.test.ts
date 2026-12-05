import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { defaultBrowse, openWeb, WEB_PORT } from "../extensions/core/web.ts";

const base = `http://127.0.0.1:${WEB_PORT}`;

describe("openWeb", () => {
	test("a server already answering is reused and the browser opens /live", async () => {
		const opened: string[] = [];
		const r = await openWeb("/r", { answers: async () => true, browse: (u) => opened.push(u), start: () => { throw new Error("must not start"); } });
		expect(r).toEqual({ ok: true, url: `${base}/live`, started: false });
		expect(opened).toEqual([`${base}/live`]);
	});

	test("otherwise clockwerk-web is started with its own repo root, then waited for", async () => {
		let calls = 0;
		const started: [string, string[]][] = [];
		const r = await openWeb("/r", { find: () => "/bin/cw-web", answers: async () => ++calls > 3, start: (b, a) => started.push([b, a]), browse: () => {}, sleep: async () => {} });
		expect(r).toEqual({ ok: true, url: `${base}/live`, started: true });
		expect(started).toEqual([["/bin/cw-web", ["--port", String(WEB_PORT), "--repo-root", "/r"]]]);
	});

	test("the real sleep between polls works", async () => {
		let n = 0;
		const r = await openWeb("/r", { find: () => "/b", answers: async () => n++ > 0, start: () => {}, browse: () => {} });
		expect(r).toMatchObject({ ok: true, started: true });
	});

	test("no clockwerk-web on PATH says how to get it", async () => {
		const r = await openWeb("/r", { find: () => undefined, answers: async () => false });
		expect(!r.ok && r.error).toContain("cargo install clockwerk-web");
	});

	test("a server that never answers is reported", async () => {
		const r = await openWeb("/r", { find: () => "/b", answers: async () => false, start: () => {}, sleep: async () => {} });
		expect(!r.ok && r.error).toContain("did not answer");
	});

	test("the real answers check says yes to a live server", async () => {
		const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
		try {
			const opened: string[] = [];
			const r = await openWeb("/r", { browse: (u) => opened.push(u) }, server.port);
			expect(r).toMatchObject({ ok: true, started: false });
			expect(opened[0]).toContain(`:${server.port}/live`);
		} finally {
			await server.stop(true);
		}
	});

	test("the real answers check says no to a closed port; the real defaults do not throw", async () => {
		const r = await openWeb("/r", { find: () => undefined }, 1);
		expect(r.ok).toBe(false);
	});

	test("browse picks the opener per platform; an opener that cannot start is absorbed", () => {
		const seen: [string, string[]][] = [];
		const stub = ((cmd: string, args: string[]) => {
			seen.push([cmd, args]);
			const child = new EventEmitter() as EventEmitter & { unref(): void };
			child.unref = () => {};
			queueMicrotask(() => child.emit("error", new Error("ENOENT")));
			return child;
		}) as never;
		for (const p of ["darwin", "win32", "linux"]) defaultBrowse("http://x/y", p, stub);
		expect(seen).toEqual([["open", ["http://x/y"]], ["cmd", ["/c", "start", "", "http://x/y"]], ["xdg-open", ["http://x/y"]]]);
	});

	test("the default start swallows a missing binary", async () => {
		let n = 0;
		const r = await openWeb("/r", { find: () => "/no/such/web", answers: async () => n++ > 1, browse: () => {}, sleep: async () => {} });
		expect(r.ok).toBe(true);
		await new Promise((r2) => setTimeout(r2, 100)); // the spawn error arrives later and must not crash
	});
});
