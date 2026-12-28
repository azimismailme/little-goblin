import { homedir } from "node:os";
import { join } from "node:path";

import {
	accessSync,
	constants,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tempDir } from "../../dispose.ts";

export const ACP_SETTINGS_JSON =
	'{"permissions":{"deny":["webfetch","web_search","Fetch(*)","read","Read(**)"]}}';

const SANDBOX_BINARY = "/opt/devin/bin/devin";

export interface AcpSandbox {
	argv: string[];
	settingsDir: string;
	cleanup(): Promise<void>;
}

function isFile(path: string): boolean {
	return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function isExecutable(path: string): boolean {
	if (!isFile(path)) return false;
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function expandHome(path: string, home: string): string {
	return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

export async function prepareAcpSandbox(input: {
	command: string;
	credentials?: string | undefined;
	home?: string | undefined;
	bwrap?: string | undefined;
}): Promise<AcpSandbox> {
	const home = input.home ?? homedir();
	const bwrap = input.bwrap ?? Bun.which("bwrap");
	if (bwrap === null || !isExecutable(bwrap)) {
		throw new Error(`acp sandbox: bubblewrap (bwrap) is missing${input.bwrap ? ` at ${input.bwrap}` : " on PATH"}`);
	}
	const command = input.command.includes("/")
		? expandHome(input.command, home)
		: Bun.which(input.command);
	if (command === null || !isExecutable(command)) {
		throw new Error(`acp sandbox: Devin binary is missing (${input.command})`);
	}
	const realBinary = realpathSync(command);
	const credentials = expandHome(
		input.credentials ?? join(home, ".local/share/devin/credentials.toml"),
		home,
	);
	if (!isFile(credentials)) {
		throw new Error(`acp sandbox: Devin credentials file is missing or not a file (${credentials})`);
	}
	await using setup = new AsyncDisposableStack();
	const settingsDir = setup.use(await tempDir("goblin-acp-")).path;
	const settingsPath = join(settingsDir, "config.json");
	writeFileSync(settingsPath, ACP_SETTINGS_JSON, { mode: 0o600 });
	const argv = [
		bwrap,
		"--unshare-all",
		"--share-net",
		"--die-with-parent",
		"--new-session",
		"--clearenv",
		"--ro-bind",
		"/usr",
		"/usr",
		"--symlink",
		"usr/bin",
		"/bin",
		"--symlink",
		"usr/lib",
		"/lib",
		"--symlink",
		"usr/lib",
		"/lib64",
		"--symlink",
		"usr/bin",
		"/sbin",
		"--ro-bind",
		"/etc/ssl",
		"/etc/ssl",
		"--ro-bind",
		"/etc/ca-certificates",
		"/etc/ca-certificates",
		"--ro-bind",
		"/etc/resolv.conf",
		"/etc/resolv.conf",
		"--ro-bind",
		"/etc/hosts",
		"/etc/hosts",
		"--ro-bind",
		"/etc/nsswitch.conf",
		"/etc/nsswitch.conf",
		"--ro-bind",
		"/etc/passwd",
		"/etc/passwd",
		"--proc",
		"/proc",
		"--dev",
		"/dev",
		"--tmpfs",
		"/tmp",
		"--tmpfs",
		"/home",
		"--dir",
		"/home/box",
		"--dir",
		"/work",
		"--ro-bind",
		realBinary,
		SANDBOX_BINARY,
		"--ro-bind",
		credentials,
		"/home/box/.local/share/devin/credentials.toml",
		"--ro-bind",
		settingsPath,
		"/home/box/.config/devin/config.json",
		"--setenv",
		"HOME",
		"/home/box",
		"--setenv",
		"PATH",
		"/usr/bin",
		"--setenv",
		"LANG",
		"C.UTF-8",
		"--chdir",
		"/work",
		SANDBOX_BINARY,
		"acp",
	];
	const owned = setup.move();
	return {
		argv,
		settingsDir,
		cleanup: () => owned.disposeAsync(),
	};
}
