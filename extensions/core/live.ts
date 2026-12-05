/**
 * The live view: read every heartbeat file, drop the dead, and format the agents as a table.
 */
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Heartbeat, sanitizeHeartbeat } from "./heartbeat.ts";
import { working } from "./format.ts";

/** A process that exists but belongs to another user (EPERM) is still alive. */
export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as { code?: string } | null)?.code === "EPERM";
	}
}

export type { LiveAgent } from "./format.ts";
import type { LiveAgent } from "./format.ts";

export interface LiveOptions {
	now: number;
	staleMs: number;
	alive?: (pid: number) => boolean;
}

/** Every live agent, working ones first, then the most recently seen. A dead agent's file is removed. Never throws. */
export async function readLive(dir: string, opts: LiveOptions): Promise<LiveAgent[]> {
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return [];
	}
	const alive = opts.alive ?? pidAlive;
	const agents: LiveAgent[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const path = join(dir, name);
		let hb: Heartbeat | undefined;
		try {
			hb = sanitizeHeartbeat(JSON.parse(await readFile(path, "utf8")));
		} catch {
			continue;
		}
		if (!hb) continue;
		if (!alive(hb.pid)) {
			try {
				await rm(path, { force: true });
			} catch {
				// not allowed to delete: skip it
			}
			continue;
		}
		agents.push({ ...hb, silent: opts.now - hb.lastSeen > opts.staleMs });
	}
	return agents.sort((a, b) => Number(working(b)) - Number(working(a)) || b.lastSeen - a.lastSeen || (a.session < b.session ? -1 : a.session > b.session ? 1 : 0));
}
