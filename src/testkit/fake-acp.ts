import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { AcpConnect, AcpConnectInput, AcpPromptResult } from "../agent/acp/connection.ts";
import { connectAcp } from "../agent/acp/connection.ts";
import { sleep } from "../timing.ts";

export type FakeAcpStep =
	| { type: "text"; text: string }
	| { type: "thought"; text: string }
	| {
			type: "permission";
			rule?: string | null;
			omitMeta?: boolean;
			options?: Array<{ optionId: string; kind: string }>;
	  }
	| {
			type: "tool";
			name: string;
			arguments?: unknown;
			options?: Array<{ optionId: string; kind: string }>;
			skipPermission?: boolean;
	  }
	| { type: "mode"; mode: string; via?: "current_mode_update" | "config_option_update" }
	| { type: "list-tools" }
	| { type: "flood"; chars: number }
	| { type: "hold" };

export interface FakeAcpUsage {
	totalTokens?: number;
	inputTokens?: number;
	outputTokens?: number;
	cachedReadTokens?: number;
}

export interface FakeAcpScript {
	steps?: FakeAcpStep[];
	modelReported?: string;
	ignoreSetMode?: boolean;
	modeConfirm?: "current_mode_update" | "config_option_update";
	silentOn?: string[];
	exitOn?: string;
	exitCode?: number;
	usage?: FakeAcpUsage | null;
	stopReason?: string;
	cancelBehavior?: "exit" | "ignore";
}

export interface FakeAcpWireEntry {
	type: string;
	method?: string;
	id?: number | string | null;
	pid?: number;
	rule?: string | null;
	omitMeta?: boolean;
	options?: string[];
	response?: unknown;
	selectedKind?: string | null;
	mcpMethod?: string;
	status?: number;
	body?: unknown;
	names?: string[];
	sessionId?: string | null;
	mcpUrl?: string;
	exitCode?: number;
	error?: string;
	[key: string]: unknown;
}

export interface FakeAcpHandle {
	connect: AcpConnect;
	wirePath: string;
	wire(): FakeAcpWireEntry[];
}

const DEFAULT_USAGE: FakeAcpUsage = {
	totalTokens: 123,
	inputTokens: 100,
	outputTokens: 23,
	cachedReadTokens: 40,
};

interface ChildScript extends FakeAcpScript {
	wireLog: string;
}

interface JsonRpcMessage {
	jsonrpc?: string;
	id?: string | number;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: unknown;
}

function runChild(script: ChildScript): void {
	const log = (entry: FakeAcpWireEntry): void => {
		appendFileSync(script.wireLog, `${JSON.stringify(entry)}\n`);
	};
	const send = (msg: JsonRpcMessage): void => {
		process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
	};
	let sessionId = "fake-session-1";
	let mcpUrl = "";
	let mcpAuth = "";
	let childRequestId = 0;
	let mcpRequestId = 0;
	let activeSessionId: string | null = null;
	const pending = new Map<number, (msg: JsonRpcMessage) => void>();
	const holdWaiters: Array<() => void> = [];

	const requestParent = (method: string, params: unknown): Promise<JsonRpcMessage> =>
		new Promise((resolve) => {
			const id = ++childRequestId;
			pending.set(id, resolve);
			send({ id, method, params });
		});

	const mcpPost = async (
		method: string,
		params: unknown,
	): Promise<{ status: number; ok: boolean; body: unknown }> => {
		const res = await fetch(mcpUrl, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: mcpAuth,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: ++mcpRequestId,
				method,
				params,
			}),
		});
		const text = await res.text();
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			body = text;
		}
		return { status: res.status, ok: res.ok, body };
	};

	const outcomeKind = (
		response: JsonRpcMessage,
		options: Array<{ optionId: string; kind: string }>,
	): string | null => {
		const result = response.result as
			| { outcome?: { outcome?: string; optionId?: string } }
			| undefined;
		const outcome = result?.outcome;
		if (outcome?.outcome === "selected") {
			return options.find((o) => o.optionId === outcome.optionId)?.kind ?? null;
		}
		return outcome?.outcome ?? null;
	};

	const permissionOptions = (over?: Array<{ optionId: string; kind: string }>) =>
		over ?? [
			{ optionId: "allow-1", kind: "allow_once" },
			{ optionId: "reject-1", kind: "reject_once" },
		];

	const askPermission = async (
		toolCall: Record<string, unknown>,
		options: Array<{ optionId: string; kind: string }>,
		entry: Partial<FakeAcpWireEntry>,
	): Promise<string | null> => {
		const response = await requestParent("session/request_permission", {
			sessionId,
			toolCall,
			options,
		});
		const selectedKind = outcomeKind(response, options);
		log({
			type: "permission",
			rule: entry.rule ?? null,
			omitMeta: entry.omitMeta === true,
			options: options.map((o) => o.kind),
			response: response.result ?? response.error ?? null,
			selectedKind,
		});
		return selectedKind;
	};

	const runPromptSteps = async (): Promise<void> => {
		const steps = script.steps ?? [];
		for (let i = 0; i < steps.length; i++) {
			const step = steps[i]!;
			if (step.type === "text" || step.type === "thought") {
				send({
					method: "session/update",
					params: {
						sessionId,
						update: {
							sessionUpdate:
								step.type === "text" ? "agent_message_chunk" : "agent_thought_chunk",
							content: { type: "text", text: step.text },
						},
					},
				});
				continue;
			}
			if (step.type === "permission") {
				const toolCall: Record<string, unknown> = {
					toolCallId: `fake-tool-${i}`,
					title: "fake permission",
					...(step.omitMeta
						? {}
						: {
								_meta:
									step.rule === undefined
										? {}
										: { "cognition.ai/permissionRule": step.rule },
							}),
				};
				const options = permissionOptions(step.options);
				await askPermission(toolCall, options, {
					rule: step.rule ?? null,
					omitMeta: step.omitMeta === true,
				});
				continue;
			}
			if (step.type === "tool") {
				if (step.skipPermission !== true) {
					const rule = `mcp__goblin__${step.name}`;
					const options = permissionOptions(step.options);
					const selectedKind = await askPermission(
						{
							toolCallId: `fake-tool-${i}`,
							title: `call ${step.name}`,
							_meta: { "cognition.ai/permissionRule": rule },
						},
						options,
						{ rule, omitMeta: false },
					);
					if (selectedKind !== "allow_once") continue;
				}
				try {
					const res = await mcpPost("tools/call", {
						name: step.name,
						arguments: step.arguments ?? {},
					});
					log({
						type: "mcp",
						mcpMethod: "tools/call",
						name: step.name,
						status: res.status,
						body: res.body,
					});
				} catch (err) {
					log({
						type: "mcpError",
						mcpMethod: "tools/call",
						name: step.name,
						error: err instanceof Error ? err.message : String(err),
					});
				}
				continue;
			}
			if (step.type === "mode") {
				const via = step.via ?? "current_mode_update";
				send({
					method: "session/update",
					params: {
						sessionId,
						update:
							via === "config_option_update"
								? {
										sessionUpdate: "config_option_update",
										configOptions: [{ id: "mode", currentValue: step.mode }],
									}
								: {
										sessionUpdate: "current_mode_update",
										currentModeId: step.mode,
									},
					},
				});
				log({ type: "mode", mode: step.mode, via });
				await sleep(25);
				continue;
			}
			if (step.type === "flood") {
				process.stdout.write("x".repeat(step.chars));
				continue;
			}
			if (step.type === "list-tools") {
				try {
					const res = await mcpPost("tools/list", {});
					const result = (res.body as { result?: { tools?: Array<{ name?: string }> } } | null)
						?.result;
					const names = (result?.tools ?? [])
						.map((t) => t.name)
						.filter((n): n is string => typeof n === "string");
					log({
						type: "mcp",
						mcpMethod: "tools/list",
						status: res.status,
						names,
						body: res.body,
					});
				} catch (err) {
					log({
						type: "mcpError",
						mcpMethod: "tools/list",
						error: err instanceof Error ? err.message : String(err),
					});
				}
				continue;
			}
			if (step.type === "hold") {
				await new Promise<void>((resolve) => {
					holdWaiters.push(resolve);
				});
			}
		}
	};

	const handlePrompt = async (msg: JsonRpcMessage): Promise<void> => {
		if (msg.id === undefined) return;
		if (script.silentOn?.includes("session/prompt")) return;
		if (script.exitOn === "session/prompt") {
			log({ type: "exit", exitCode: script.exitCode ?? 7 });
			process.exit(script.exitCode ?? 7);
		}
		const params = msg.params as
			| { sessionId?: string; prompt?: Array<{ type?: string; text?: string }> }
			| undefined;
		activeSessionId = params?.sessionId ?? sessionId;
		const promptText = (params?.prompt ?? [])
			.map((part) => (typeof part?.text === "string" ? part.text : ""))
			.join("");
		log({ type: "prompt", sessionId: activeSessionId, text: promptText });
		try {
			await runPromptSteps();
		} catch (err) {
			log({ type: "stepError", error: err instanceof Error ? err.message : String(err) });
		}
		if (activeSessionId === null) return;
		const usage =
			script.usage === undefined
				? DEFAULT_USAGE
				: script.usage === null
					? null
					: script.usage;
		send({
			id: msg.id,
			result: {
				stopReason: script.stopReason ?? "end_turn",
				...(usage === null ? {} : { usage }),
			},
		});
	};

	const handle = async (msg: JsonRpcMessage): Promise<void> => {
		if (msg.method === undefined) {
			if (typeof msg.id === "number") {
				const resolve = pending.get(msg.id);
				if (resolve !== undefined) {
					pending.delete(msg.id);
					resolve(msg);
				}
			}
			return;
		}
		if (msg.id === undefined) {
			if (msg.method === "session/cancel") {
				const params = msg.params as { sessionId?: string } | undefined;
				log({
					type: "cancel",
					sessionId: params?.sessionId ?? null,
				});
				for (const resolve of holdWaiters.splice(0)) resolve();
				if (script.cancelBehavior !== "ignore") process.exit(0);
			}
			return;
		}
		log({ type: "method", method: msg.method, id: msg.id });
		if (script.silentOn?.includes(msg.method)) return;
		if (script.exitOn === msg.method) {
			log({ type: "exit", exitCode: script.exitCode ?? 7 });
			process.exit(script.exitCode ?? 7);
		}
		if (msg.method === "initialize") {
			send({
				id: msg.id,
				result: {
					protocolVersion: 1,
					agentCapabilities: { loadSession: false },
					authMethods: [],
				},
			});
			return;
		}
		if (msg.method === "session/new") {
			const params = msg.params as
				| {
						mcpServers?: Array<{
							url?: string;
							headers?: Array<{ name?: string; value?: string }>;
						}>;
				  }
				| undefined;
			const server = params?.mcpServers?.[0];
			mcpUrl = server?.url ?? "";
			mcpAuth =
				server?.headers?.find((h) => h.name?.toLowerCase() === "authorization")?.value ?? "";
			log({ type: "session", sessionId, mcpUrl });
			send({
				id: msg.id,
				result: {
					sessionId,
					configOptions: [
						{ id: "mode", currentValue: "normal", options: [] },
						{ id: "model", currentValue: "swe-2-1-medium", options: [] },
					],
				},
			});
			return;
		}
		if (msg.method === "session/set_config_option") {
			const params = msg.params as { configId?: string; value?: string } | undefined;
			const value = params?.value ?? "";
			log({ type: "setConfig", method: msg.method, configId: params?.configId, value });
			const reported = script.modelReported ?? value;
			send({
				id: msg.id,
				result: {
					configOptions: [
						{ id: "mode", currentValue: "normal" },
						{ id: "model", currentValue: reported },
					],
				},
			});
			return;
		}
		if (msg.method === "session/set_mode") {
			const params = msg.params as { modeId?: string } | undefined;
			log({ type: "setMode", method: msg.method, modeId: params?.modeId });
			send({ id: msg.id, result: {} });
			if (!script.ignoreSetMode) {
				if (script.modeConfirm === "config_option_update") {
					send({
						method: "session/update",
						params: {
							sessionId,
							update: {
								sessionUpdate: "config_option_update",
								configOptions: [{ id: "mode", currentValue: "ask" }],
							},
						},
					});
				} else {
					send({
						method: "session/update",
						params: {
							sessionId,
							update: {
								sessionUpdate: "current_mode_update",
								currentModeId: "ask",
							},
						},
					});
				}
			}
			return;
		}
		if (msg.method === "session/prompt") {
			void handlePrompt(msg);
			return;
		}
		send({ id: msg.id, error: { code: -32601, message: "method not found" } });
	};

	log({ type: "started", pid: process.pid });
	const rl = createInterface({ input: process.stdin });
	rl.on("line", (line) => {
		const trimmed = line.trim();
		if (trimmed === "") return;
		let msg: JsonRpcMessage;
		try {
			msg = JSON.parse(trimmed) as JsonRpcMessage;
		} catch {
			log({ type: "invalidJson" });
			return;
		}
		void handle(msg);
	});
	rl.on("close", () => {
		process.exit(0);
	});
}

if (import.meta.main) {
	const flag = process.argv.indexOf("--child");
	if (flag < 0) throw new Error("fake-acp child needs --child <json>");
	const raw = process.argv[flag + 1];
	if (raw === undefined) throw new Error("fake-acp child needs script JSON");
	runChild(JSON.parse(raw) as ChildScript);
}

export async function fakeAcp(script: FakeAcpScript = {}): Promise<FakeAcpHandle> {
	const { tmpDir } = await import("../testkit.ts");
	const dir = tmpDir("goblin-fake-acp-");
	const wirePath = join(dir, "wire.jsonl");
	const connect: AcpConnect = (input: AcpConnectInput): Promise<AcpPromptResult> =>
		connectAcp(input, {
			argv: [
				process.execPath,
				import.meta.path,
				"--child",
				JSON.stringify({ ...script, wireLog: wirePath }),
			],
			cleanup() {},
		});
	return {
		connect,
		wirePath,
		wire: () => {
			try {
				const text = readFileSync(wirePath, "utf8");
				return text
					.split("\n")
					.filter((line) => line.trim() !== "")
					.map((line) => JSON.parse(line) as FakeAcpWireEntry);
			} catch {
				return [];
			}
		},
	};
}
