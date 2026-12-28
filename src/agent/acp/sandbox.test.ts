import { describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../../testkit.ts";
import { ACP_SETTINGS_JSON, prepareAcpSandbox } from "./sandbox.ts";

function fixture(home: string): {
	versionDir: string;
	binary: string;
	credentials: string;
} {
	const versionDir = join(home, ".local/share/devin/cli/_versions/3000.18.13");
	const binDir = join(versionDir, "bin");
	mkdirSync(binDir, { recursive: true });
	const binary = join(binDir, "devin");
	writeFileSync(binary, "#!/bin/sh\nexit 0\n");
	chmodSync(binary, 0o755);
	const credentials = join(home, ".local/share/devin/credentials.toml");
	mkdirSync(join(home, ".local/share/devin"), { recursive: true });
	writeFileSync(credentials, "fixture-not-a-secret\n");
	return { versionDir, binary, credentials };
}

function flagValues(argv: string[], flag: string): string[][] {
	const out: string[][] = [];
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === flag) {
			out.push([argv[i + 1] ?? "", argv[i + 2] ?? ""]);
		}
	}
	return out;
}

describe("acp sandbox", () => {
	test("binds only the devin program and credentials from home, with net and clean env", async () => {
		const home = tmpDir("goblin-acp-home-");
		const f = fixture(home);
		const sandbox = await prepareAcpSandbox({
			command: f.binary,
			home,
			bwrap: process.execPath,
		});
		try {
			const argv = sandbox.argv;
			expect(argv).toContain("--unshare-all");
			expect(argv).toContain("--share-net");
			expect(argv).toContain("--die-with-parent");
			expect(argv).toContain("--new-session");
			expect(argv).toContain("--clearenv");
			const binds = flagValues(argv, "--ro-bind");
			const homeBinds = binds.filter(([source]) => (source ?? "").startsWith(home));
			expect(homeBinds).toEqual([
				[realpathSync(f.binary), "/opt/devin/bin/devin"],
				[f.credentials, "/home/box/.local/share/devin/credentials.toml"],
			]);
			const settingsBinds = binds.filter(
				([, destination]) => destination === "/home/box/.config/devin/config.json",
			);
			expect(settingsBinds).toHaveLength(1);
			const settingsPath = settingsBinds[0]![0]!;
			expect(settingsPath.startsWith(sandbox.settingsDir)).toBe(true);
			expect((statSync(settingsPath).mode & 0o777).toString(8)).toBe("600");
			expect(await Bun.file(settingsPath).text()).toBe(ACP_SETTINGS_JSON);
			const env = flagValues(argv, "--setenv").map(([key]) => key);
			expect(env).toEqual(["HOME", "PATH", "LANG"]);
			expect(argv.slice(-4)).toEqual([
				"--chdir",
				"/work",
				"/opt/devin/bin/devin",
				"acp",
			]);
		} finally {
			await sandbox.cleanup();
		}
		expect(existsSync(sandbox.settingsDir)).toBe(false);
	});

	test("a program directly in ~/bin or ~/.local/bin never exposes the folder around it", async () => {
		const home = tmpDir("goblin-acp-home-");
		const f = fixture(home);
		for (const dir of ["bin", ".local/bin"]) {
			mkdirSync(join(home, dir), { recursive: true });
			const binary = join(home, dir, "devin");
			writeFileSync(binary, "#!/bin/sh\nexit 0\n");
			chmodSync(binary, 0o755);
			await using stack = new AsyncDisposableStack();
			const sandbox = await prepareAcpSandbox({ command: binary, home, bwrap: process.execPath });
			stack.defer(() => sandbox.cleanup());
			const fromHome = flagValues(sandbox.argv, "--ro-bind")
				.map(([source]) => source ?? "")
				.filter((source) => source.startsWith(realpathSync(home)) || source.startsWith(home));
			expect(fromHome).toEqual([realpathSync(binary), f.credentials]);
		}
	});

	test("missing bwrap, binary or credentials fail with a named error before any spawn", async () => {
		const home = tmpDir("goblin-acp-home-");
		const f = fixture(home);
		await expect(
			prepareAcpSandbox({
				command: f.binary,
				home,
				bwrap: join(home, "missing-bwrap"),
			}),
		).rejects.toThrow(/bubblewrap \(bwrap\) is missing/);
		await expect(
			prepareAcpSandbox({
				command: join(home, "missing-devin/bin/devin"),
				home,
				bwrap: process.execPath,
			}),
		).rejects.toThrow(/Devin binary is missing/);
		await expect(
			prepareAcpSandbox({
				command: "devin-missing-from-path-xyz",
				home,
				bwrap: process.execPath,
			}),
		).rejects.toThrow(/Devin binary is missing/);
		await expect(
			prepareAcpSandbox({
				command: f.binary,
				home,
				credentials: join(home, "no-credentials.toml"),
				bwrap: process.execPath,
			}),
		).rejects.toThrow(/credentials file is missing/);
		await expect(
			prepareAcpSandbox({
				command: f.binary,
				home,
				credentials: join(home, ".local/share"),
				bwrap: process.execPath,
			}),
		).rejects.toThrow(/credentials file is missing or not a file/);
		await expect(
			prepareAcpSandbox({ command: "~/.local/share", home, bwrap: process.execPath }),
		).rejects.toThrow(/Devin binary is missing/);
		const noCredHome = tmpDir("goblin-acp-nocred-");
		const noCredBinary = fixture(noCredHome).binary;
		rmSync(join(noCredHome, ".local/share/devin/credentials.toml"));
		await expect(
			prepareAcpSandbox({
				command: noCredBinary,
				home: noCredHome,
				bwrap: process.execPath,
			}),
		).rejects.toThrow(/credentials file is missing.*credentials\.toml/);
	});

	test("real bwrap cannot read a file outside the sandbox", async () => {
		const bwrap = Bun.which("bwrap");
		if (bwrap === null) {
			console.log("skip real bwrap sandbox test: bwrap not found on PATH");
			return;
		}
		const home = tmpDir("goblin-acp-home-");
		const f = fixture(home);
		const outsideDir = tmpDir("goblin-acp-outside-");
		const marker = join(outsideDir, "marker.txt");
		writeFileSync(marker, "OUTSIDE-MARKER-SECRET");
		const sandbox = await prepareAcpSandbox({ command: f.binary, home });
		try {
			const prefix = sandbox.argv.slice(0, -2);
			const res = Bun.spawnSync([...prefix, "/usr/bin/cat", marker], {
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(res.exitCode).not.toBe(0);
			const out = new TextDecoder().decode(res.stdout);
			const err = new TextDecoder().decode(res.stderr);
			expect(out).not.toContain("OUTSIDE-MARKER-SECRET");
			expect(err).toContain("No such file or directory");
		} finally {
			await sandbox.cleanup();
		}
	});
});
