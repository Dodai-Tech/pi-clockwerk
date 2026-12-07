// A stand-in for `clockwerk-cli heartbeat`: the tests run it through the fake binary, and read what it "wrote" from FAKE_HB_DIR.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_HB_DIR ?? "";
const args = process.argv.slice(2).filter((a) => a !== "--json");
const field = (name: string): string | undefined => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const session = field("session") ?? "";
const file = join(dir, `${session.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
if (args.includes("--remove")) {
	rmSync(file, { force: true });
} else {
	const now = Date.now();
	const num = (n: string) => Number(field(n) ?? 0);
	const hb: Record<string, unknown> = { v: 1, session, pid: num("pid"), cwd: field("cwd"), repo: field("repo"), branch: field("branch"), model: field("model"), state: field("state"), tool: field("tool"), prompt: field("prompt"), turns: num("turns"), toolCalls: num("tool-calls"), tokens: num("tokens"), startedAt: now, lastSeen: now };
	if (field("run-id")) hb.runId = field("run-id");
	if (field("agent")) hb.agent = field("agent");
	mkdirSync(dir, { recursive: true });
	writeFileSync(file, JSON.stringify(hb));
}
console.log("{}");
