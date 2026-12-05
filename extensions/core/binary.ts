/**
 * Which `clockwerk` binary to run: the one named in clockwerk.json, else the one packaged with this
 * plugin (an optional npm dependency `@pi-clockwerk/<platform>-<arch>`, installed only on the matching
 * machine, like esbuild and Biome), else `clockwerk` on PATH.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export type BinarySource = "config" | "packaged" | "path";

export interface ResolvedBinary {
	/** What to execute: an absolute path, or the bare name for PATH lookup. */
	path: string;
	source: BinarySource;
}

/** Platforms with a packaged binary. */
export const PLATFORMS = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "win32-x64"] as const;

export const packageName = (platform: string = process.platform, arch: string = process.arch): string | undefined => {
	const key = `${platform}-${arch}`;
	return (PLATFORMS as readonly string[]).includes(key) ? `@pi-clockwerk/${key}` : undefined;
};

export interface BinaryEnv {
	platform?: string;
	arch?: string;
	/** Resolves `<package>/package.json` to a path; throws when the package is not installed. */
	resolve?: (id: string) => string;
	exists?: (path: string) => boolean;
}

const defaultResolve = (id: string): string => createRequire(import.meta.url).resolve(id);

/** The binary inside the platform package, or undefined when it is not installed. Never throws. */
export function packagedBinary(env: BinaryEnv = {}): string | undefined {
	const platform = env.platform ?? process.platform;
	const name = packageName(platform, env.arch ?? process.arch);
	if (!name) return undefined;
	try {
		const pkgJson = (env.resolve ?? defaultResolve)(`${name}/package.json`);
		const bin = join(dirname(pkgJson), "bin", platform === "win32" ? "clockwerk.exe" : "clockwerk");
		return (env.exists ?? existsSync)(bin) ? bin : undefined;
	} catch {
		return undefined;
	}
}

/** `configured` is the `binary` setting: empty means "not set". */
export function resolveBinary(configured: string, env: BinaryEnv = {}): ResolvedBinary {
	if (configured.trim() !== "") return { path: configured.trim(), source: "config" };
	const packaged = packagedBinary(env);
	return packaged ? { path: packaged, source: "packaged" } : { path: "clockwerk", source: "path" };
}
