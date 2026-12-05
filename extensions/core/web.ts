/**
 * `/clockwerk open`: show the web view of every agent. Starts `clockwerk-web` when nothing answers on
 * its port, then opens the browser. Everything that touches the machine is injectable.
 */
import { spawn } from "node:child_process";
import { onPath } from "./binary.ts";

export const WEB_PORT = 4600;

export interface WebDeps {
	/** Path of `clockwerk-web`, or undefined. */
	find?: () => string | undefined;
	/** Does anything answer at this URL? */
	answers?: (url: string) => Promise<boolean>;
	/** Start the server detached. */
	start?: (bin: string, args: string[]) => void;
	/** Open the default browser. */
	browse?: (url: string) => void;
	sleep?: (ms: number) => Promise<void>;
}

/** A spawn error (no such program) must not crash pi. */
const ignore = (): void => undefined;

const defaultAnswers = async (url: string): Promise<boolean> => {
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(800) });
		return res.status < 500;
	} catch {
		return false;
	}
};

const defaultStart = (bin: string, args: string[]): void => {
	const child = spawn(bin, args, { detached: true, stdio: "ignore" });
	child.on("error", ignore);
	child.unref();
};

export const defaultBrowse = (url: string, platform: string = process.platform, spawnFn: typeof spawn = spawn): void => {
	const [cmd, args] = platform === "darwin" ? ["open", [url]] : platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
	const child = spawnFn(cmd as string, args as string[], { detached: true, stdio: "ignore" });
	child.on("error", ignore);
	child.unref();
};

export type OpenResult = { ok: true; url: string; started: boolean } | { ok: false; error: string };

/** `repoRoot` is where clockwerk-web keeps its own files (it scaffolds a stamp there, so not your repository). */
export async function openWeb(repoRoot: string, d: WebDeps = {}, port: number = WEB_PORT): Promise<OpenResult> {
	const base = `http://127.0.0.1:${port}`;
	const url = `${base}/live`;
	const answers = d.answers ?? defaultAnswers;
	// CLOCKWERK_NO_BROWSER=1 keeps tests (and headless machines) from opening a window
	const browse = d.browse ?? ((u: string) => (process.env.CLOCKWERK_NO_BROWSER ? undefined : defaultBrowse(u)));
	let started = false;
	if (!(await answers(base))) {
		const bin = (d.find ?? (() => onPath("clockwerk-web")))();
		if (!bin) return { ok: false, error: "clockwerk-web was not found on PATH. Install it with: cargo install clockwerk-web --locked" };
		(d.start ?? defaultStart)(bin, ["--port", String(port), "--repo-root", repoRoot]);
		started = true;
		const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
		let up = false;
		for (let i = 0; i < 25 && !up; i++) {
			await sleep(200);
			up = await answers(base);
		}
		if (!up) return { ok: false, error: `clockwerk-web did not answer on ${base} within 5 s` };
	}
	browse(url);
	return { ok: true, url, started };
}
