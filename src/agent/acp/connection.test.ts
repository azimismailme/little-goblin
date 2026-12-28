import { describe, expect, test } from "bun:test";
import { z } from "zod";
import type { MessageChunk } from "../../message.ts";
import { defineTool, type Tools } from "../../tool.ts";
import type { EngineInput } from "../../turn/engine.ts";
import { openLive, type MemberSettlement, type WireMember } from "../../turn/live-wire.ts";
import { openStepRules } from "../../turn/step-rules.ts";
import { TurnState } from "../../turn/state.ts";
import { fakeAcp, type FakeAcpScript } from "../../testkit/fake-acp.ts";
import { waitUntil } from "../../testkit.ts";
import { createAcpEngine } from "./engine.ts";
import type { AcpStep } from "./step.ts";

interface RecMember extends WireMember {
	chunks: MessageChunk[];
}

function member(): RecMember {
	const chunks: MessageChunk[] = [];
	return {
		seq: 1,
		message: { id: "u-1", role: "user", parts: [{ type: "text", text: "do the thing" }] },
		sink: {
			delivery: "stream",
			onTextDelta() {},
			onReasoningDelta() {},
			onToolCall() {},
			onStreamChunk: (c) => chunks.push(c),
			onDone() {},
		},
		chunks,
	};
}

function headSink() {
	return {
		text: "",
		reasoning: "",
		calls: [] as Array<{ tool: string; input: unknown }>,
		onTextDelta(d: string) {
			this.text += d;
		},
		onReasoningDelta(d: string) {
			this.reasoning += d;
		},
		onToolCall(toolName: string, input: unknown) {
			this.calls.push({ tool: toolName, input });
		},
		onRetract(lost: { text: number; reasoning: number }) {
			this.text = this.text.slice(0, this.text.length - lost.text);
			this.reasoning = this.reasoning.slice(0, this.reasoning.length - lost.reasoning);
		},
	};
}

const STEP: AcpStep = {
	engine: "acp",
	label: "devin/swe-2-1-medium",
	modelId: "swe-2-1-medium",
	agent: "devin",
	command: "devin",
	system: "test system",
	carries: () => false,
};

function rig(over: Partial<EngineInput<RecMember>> = {}) {
	const head = headSink();
	const members = [member()];
	const live = openLive();
	const settlements: Array<{ m: RecMember; done: MemberSettlement }> = [];
	const signal = over.signal ?? new AbortController().signal;
	const state = new TurnState({ convId: "c-acp", watchdog: null, request: "do the thing" });
	const rules = openStepRules({
		convId: "c-acp",
		epoch: 1,
		model: STEP.label,
		state,
		signal,
		contextWindow: STEP.contextWindow,
		priorInputTokens: null,
		filterRetryUsed: false,
		maxRetries: undefined,
		transientRetryDelayMs: undefined,
		overflowRecoverable: false,
		assertAuthority: () => {},
		holdsAuthority: () => true,
	});
	const input: EngineInput<RecMember> & { step: AcpStep } = {
		convId: "c-acp",
		epoch: 1,
		head,
		members,
		live,
		state,
		assertAuthority: () => {},
		holdsAuthority: () => true,
		step: STEP,
		messages: [{ role: "user", content: "do the thing" }],
		tools: {},
		view: {
			convId: "c-acp",
			modelRef: STEP.label,
			tools: {},
			modalities: new Set(["text"]),
			carries: () => false,
			skillRef: () => {
				throw new Error("no skill parts expected in this fixture");
			},
		},
		claimSteers: () => [],
		unrequeueSteers: () => {},
		settle: (m, done) => settlements.push({ m, done }),
		steerMarkSeed: 0,
		ownedInputSeqs: [],
		sourceInputSeq: () => null,
		partial: null,
		seenText: false,
		toolCalls: [],
		digest: [],
		overflowRecoverable: false,
		rules,
		evidence: undefined,
		runId: "run-acp-1",
		saveStep: () => {},
		turnStartMs: Date.now(),
		signal,
		...over,
	};
	return { input, head, members, live, settlements, signal };
}

describe("acp connection", () => {
	test("permissions allow only lent goblin tools and reject everything else", async () => {
		const fake = await fakeAcp({
			steps: [
				{ type: "permission", rule: "mcp__goblin__echo" },
				{ type: "permission", rule: "mcp__goblin__other" },
				{ type: "permission", rule: "mcp__other__read" },
				{ type: "permission", rule: "shell" },
				{ type: "permission", omitMeta: true },
				{
					type: "permission",
					rule: "shell",
					options: [{ optionId: "only-allow", kind: "allow_once" }],
				},
				{ type: "text", text: "done" },
			],
		});
		const tools: Tools = {
			echo: defineTool({
				description: "echo",
				input: z.object({ message: z.string() }),
				execute: async ({ message }) => `echo:${message}`,
			}),
		};
		const result = await fake.connect({
			conversation: "c-acp",
			command: "devin",
			modelId: "swe-2-1-medium",
			prompt: "hello",
			tools,
			signal: new AbortController().signal,
		});
		expect(result.stopReason).toBe("end_turn");
		const wire = fake.wire();
		const methods = wire.filter((e) => e.type === "method").map((e) => e.method);
		expect(methods).toEqual([
			"initialize",
			"session/new",
			"session/set_config_option",
			"session/set_mode",
			"session/prompt",
		]);
		const permissions = wire.filter((e) => e.type === "permission");
		expect(permissions.map((p) => p.selectedKind)).toEqual([
			"allow_once",
			"reject_once",
			"reject_once",
			"reject_once",
			"reject_once",
			"cancelled",
		]);
		expect(permissions[0]!.response).toEqual({
			outcome: { outcome: "selected", optionId: "allow-1" },
		});
		expect(permissions[1]!.response).toEqual({
			outcome: { outcome: "selected", optionId: "reject-1" },
		});
		expect(permissions[4]!.omitMeta).toBe(true);
		expect(permissions[4]!.rule).toBeNull();
		expect(permissions[5]!.response).toEqual({
			outcome: { outcome: "cancelled" },
		});
	});

	const failClosed: Array<{ name: string; script: FakeAcpScript; error: RegExp }> = [
		{ name: "ignores set_mode", script: { ignoreSetMode: true }, error: /timed out/ },
		{
			name: "reports another model",
			script: { modelReported: "swe-1-0-low" },
			error: /model was not confirmed/,
		},
		{
			name: "never answers",
			script: { silentOn: ["initialize"] },
			error: /handshake timed out/,
		},
		{
			name: "exits early",
			script: { exitOn: "session/set_mode", exitCode: 9 },
			error: /exited with code 9/,
		},
	];
	for (const failure of failClosed) {
		test(`fails closed before prompt: ${failure.name}`, async () => {
			const fake = await fakeAcp({ ...failure.script, steps: [{ type: "text", text: "no" }] });
			const engine = createAcpEngine({ connect: fake.connect, handshakeTimeoutMs: 250 });
			const r = rig();
			const outcome = await engine.run(r.input);
			expect(outcome.kind).toBe("failed");
			if (outcome.kind === "failed") {
				expect(outcome.errorText).toMatch(failure.error);
			}
			const methods = fake.wire().filter((e) => e.type === "method").map((e) => e.method);
			expect(methods).not.toContain("session/prompt");
		});
	}

	test.each(["current_mode_update", "config_option_update"] as const)(
		"leaving ask mode via %s ends the run, cancels, kills Devin and refuses lent tools",
		async (via) => {
			let calls = 0;
			const tools: Tools = {
				echo: defineTool({
					description: "echo",
					input: z.object({ message: z.string() }),
					execute: async ({ message }) => {
						calls += 1;
						return `echo:${message}`;
					},
				}),
			};
			const fake = await fakeAcp({
				cancelBehavior: "ignore",
				steps: [
					{ type: "mode", mode: "normal", via },
					{ type: "tool", name: "echo", arguments: { message: "after" }, skipPermission: true },
					{ type: "text", text: "never" },
				],
			});
			const run = fake.connect({
				conversation: "c-acp",
				command: "devin",
				modelId: "swe-2-1-medium",
				prompt: "hello",
				tools,
				signal: new AbortController().signal,
			});
			await expect(run).rejects.toThrow("acp left ask mode");
			expect(calls).toBe(0);
			const wire = fake.wire();
			expect(wire.some((entry) => entry.type === "cancel")).toBe(true);
			const pid = wire.find((entry) => entry.type === "started")?.pid;
			expect(typeof pid).toBe("number");
			await waitUntil(() => {
				try {
					process.kill(pid!, 0);
					return false;
				} catch {
					return true;
				}
			}, "devin process killed");
		},
	);

	test("Devin exiting while a lent tool is held aborts the tool's signal", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let seen: AbortSignal | undefined;
		const tools: Tools = {
			hold: defineTool({
				description: "hold",
				input: z.object({}),
				execute: async (_input, context) => {
					seen = context.abortSignal;
					entered.resolve();
					await new Promise<void>((resolve) => {
						if (context.abortSignal?.aborted === true) resolve();
						else context.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
						void release.promise.then(() => resolve());
					});
					return "late";
				},
			}),
		};
		const fake = await fakeAcp({ steps: [{ type: "tool", name: "hold", arguments: {} }] });
		const run = fake.connect({
			conversation: "c-acp",
			command: "devin",
			modelId: "swe-2-1-medium",
			prompt: "hello",
			tools,
			signal: new AbortController().signal,
		});
		await entered.promise;
		const pid = fake.wire().find((entry) => entry.type === "started")?.pid;
		if (typeof pid !== "number") throw new Error("fake Devin did not report its pid");
		process.kill(pid, "SIGKILL");
		const timer = setTimeout(() => release.resolve(), 500);
		try {
			await expect(run).rejects.toThrow();
			expect(seen).toBeDefined();
			expect(seen!.aborted).toBe(true);
		} finally {
			clearTimeout(timer);
			release.resolve();
			await run.catch(() => {});
		}
	});

	test("a Devin that goes silent mid-prompt fails, keeps its text and is killed", async () => {
		const fake = await fakeAcp({ steps: [{ type: "text", text: "half an answer" }, { type: "hold" }] });
		const { input } = rig({ silenceMs: 200 });
		const outcome = await createAcpEngine({ connect: fake.connect }).run(input);
		if (outcome.kind !== "failed") throw new Error(`expected failed, got ${outcome.kind}`);
		expect(outcome.errorText).toStartWith("The model sent nothing for");
		expect(JSON.stringify(outcome.partial)).toContain("half an answer");
		const pid = fake.wire().find((entry) => entry.type === "started")?.pid;
		if (typeof pid !== "number") throw new Error("fake Devin did not report its pid");
		expect(() => process.kill(pid, 0)).toThrow();
	});

	test("a slow lent tool does not count as silence", async () => {
		const tools: Tools = {
			slow: defineTool({
				description: "slow",
				input: z.object({}),
				execute: async () => {
					await Bun.sleep(700);
					return "done";
				},
			}),
		};
		const fake = await fakeAcp({
			steps: [
				{ type: "tool", name: "slow", arguments: {} },
				{ type: "text", text: "finished" },
			],
		});
		const { input } = rig({ tools, silenceMs: 250 });
		const outcome = await createAcpEngine({ connect: fake.connect }).run(input);
		expect(outcome.kind).toBe("ok");
	});

	test("a message that never ends is refused before it can fill memory", async () => {
		const fake = await fakeAcp({
			steps: [{ type: "flood", chars: 17 * 1024 * 1024 }, { type: "hold" }],
		});
		const { input } = rig({ silenceMs: 3_000 });
		const outcome = await createAcpEngine({ connect: fake.connect }).run(input);
		if (outcome.kind !== "failed") throw new Error(`expected failed, got ${outcome.kind}`);
		expect(outcome.errorText).toBe("acp protocol: message is too large");
		const pid = fake.wire().find((entry) => entry.type === "started")?.pid;
		if (typeof pid !== "number") throw new Error("fake Devin did not report its pid");
		expect(() => process.kill(pid, 0)).toThrow();
	});
});
