import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { packagedBinary, packageName, PLATFORMS, resolveBinary } from "../extensions/core/binary.ts";

const installed = (path = "/n/@pi-clockwerk/linux-x64/package.json") => ({ resolve: () => path, exists: () => true });

describe("packageName", () => {
	test("the five platforms have a package, others do not", () => {
		expect(PLATFORMS).toHaveLength(5);
		expect(packageName("linux", "x64")).toBe("@pi-clockwerk/linux-x64");
		expect(packageName("win32", "x64")).toBe("@pi-clockwerk/win32-x64");
		expect(packageName("freebsd", "x64")).toBeUndefined();
		expect(packageName("linux", "riscv64")).toBeUndefined();
		expect(packageName()).toBeDefined();
	});
});

describe("packagedBinary", () => {
	test("found next to the package.json", () => {
		expect(packagedBinary({ platform: "linux", arch: "x64", ...installed() })).toBe(join("/n/@pi-clockwerk/linux-x64", "bin", "clockwerk"));
	});

	test("windows adds .exe", () => {
		expect(packagedBinary({ platform: "win32", arch: "x64", ...installed("/n/p/package.json") })).toBe(join("/n/p", "bin", "clockwerk.exe"));
	});

	test("not installed, file missing, or unsupported platform: undefined, never a throw", () => {
		expect(packagedBinary({ platform: "linux", arch: "x64", resolve: () => { throw new Error("MODULE_NOT_FOUND"); } })).toBeUndefined();
		expect(packagedBinary({ platform: "linux", arch: "x64", resolve: () => "/n/p/package.json", exists: () => false })).toBeUndefined();
		expect(packagedBinary({ platform: "plan9", arch: "x64", ...installed() })).toBeUndefined();
	});

	test("the real lookup finds nothing here (no platform package is installed)", () => {
		expect(packagedBinary()).toBeUndefined();
	});
});

describe("resolveBinary", () => {
	test("config wins, then packaged, then PATH", () => {
		const env = { platform: "linux", arch: "x64", ...installed() };
		expect(resolveBinary(" /opt/cw ", env)).toEqual({ path: "/opt/cw", source: "config" });
		expect(resolveBinary("", env)).toEqual({ path: join("/n/@pi-clockwerk/linux-x64", "bin", "clockwerk"), source: "packaged" });
		expect(resolveBinary("  ", { platform: "linux", arch: "x64", resolve: () => { throw new Error("x"); } })).toEqual({ path: "clockwerk", source: "path" });
	});
});
