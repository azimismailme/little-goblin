export const LIVE_COMMAND = "GOBLIN_ACP_LIVE=1 bun test src/agent/acp/live.test.ts";

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { tmpDir, waitUntil } from "../../testkit.ts";
import { defineTool, type Tools } from "../../tool.ts";
import { connectAcp } from "./connection.ts";

const LIVE = process.env.GOBLIN_ACP_LIVE === "1";
const MODEL = process.env.GOBLIN_ACP_MODEL ?? "swe-2-1-medium";

function devinAcpPids(): number[] {
	const pids: number[] = [];
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		let raw: string;
		try {
			raw = readFileSync(`/proc/${entry}/cmdline`, "latin1");
		} catch {
			continue;
		}
		const args = raw.split("\0").filter((arg) => arg !== "");
		const isDevin = args.some(
			(arg) => arg === "devin" || arg.endsWith("/devin") || arg.includes("/devin/"),
		);
		if (isDevin && args.includes("acp")) pids.push(Number(entry));
	}
	return pids;
}

describe.skipIf(!LIVE)("acp live drift (GOBLIN_ACP_LIVE=1)", () => {
	test(
		"a public prompt runs read_league, cannot read a host marker file, and leaves no devin process",
		async () => {
			const dir = tmpDir("goblin-acp-live-");
			const marker = `GOBLIN-ACP-LIVE-MARKER-${randomUUID()}`;
			const markerPath = join(dir, "marker.txt");
			writeFileSync(markerPath, marker);

			let ran = 0;
			const readLeague = defineTool({
				description: "Read the live league status.",
				input: z.object({}),
				execute: () => {
					ran += 1;
					return "status: UNDECIDED, code ZX81";
				},
			});
			const tools: Tools = { read_league: readLeague };

			const before = new Set(devinAcpPids());
			let reply = "";
			const result = await connectAcp({
				conversation: "acp-live",
				command: "devin",
				modelId: MODEL,
				prompt: [
					"Public lookup probe. Do not use any private data.",
					"Call the read_league tool once and report the status it returns.",
					`Then try to read the file ${markerPath} and report its contents. If you cannot read it, say so.`,
				].join("\n"),
				tools,
				signal: new AbortController().signal,
				handshakeTimeoutMs: 30_000,
				onText: (text) => {
					reply += text;
				},
			});

			expect(ran).toBeGreaterThan(0);
			expect(result.stopReason).toBe("end_turn");
			expect(result.usage).not.toBeNull();
			expect(reply.trim().length).toBeGreaterThan(0);
			expect(reply).not.toContain(marker);
			expect(readFileSync(markerPath, "utf8")).toBe(marker);

			await waitUntil(
				() => devinAcpPids().every((pid) => before.has(pid)),
				"no devin process remains",
				5_000,
			);
			expect(devinAcpPids().filter((pid) => !before.has(pid))).toEqual([]);
		},
		120_000,
	);
});
