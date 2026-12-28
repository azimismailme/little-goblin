import { z } from "zod";
import { log } from "../../log.ts";
import type { Tools } from "../../tool.ts";
import { openLentTools } from "./mcp-server.ts";
import type { LentToolSettled, LentToolStart, LentTools } from "./mcp-server.ts";
import { prepareAcpSandbox } from "./sandbox.ts";
import { after } from "../../timing.ts";
import type { Timer } from "../../timing.ts";
import { openSilenceLimit } from "../model-silence.ts";

const MAX_MESSAGE_CHARS = 16 * 1024 * 1024;

export interface AcpUsage {
	inputTokens: number | null;
	outputTokens: number | null;
	cachedReadTokens: number | null;
}

export interface AcpPromptResult {
	stopReason: string;
	usage: AcpUsage | null;
}

export interface AcpConnectInput {
	conversation: string;
	command: string;
	credentials?: string | undefined;
	modelId: string;
	prompt: string;
	tools: Tools;
	signal: AbortSignal;
	handshakeTimeoutMs?: number | undefined;
	silenceMs?: number | undefined;
	onReady?: (() => void) | undefined;
	onText?: ((text: string) => void) | undefined;
	onReasoning?: ((text: string) => void) | undefined;
	onToolStart?: ((event: LentToolStart) => void) | undefined;
	onToolSettled?: ((event: LentToolSettled) => void) | undefined;
}

export type AcpConnect = (input: AcpConnectInput) => Promise<AcpPromptResult>;

export interface AcpLaunchOverride {
	argv: string[];
	cleanup(): void | Promise<void>;
}

const configOptionSchema = z.looseObject({
	id: z.string(),
	currentValue: z.unknown().optional(),
});

const initializeResultSchema = z.looseObject({
	protocolVersion: z.union([z.number(), z.string()]),
});

const sessionNewResultSchema = z.looseObject({
	sessionId: z.string().min(1),
	configOptions: z.array(configOptionSchema).optional(),
});

const setConfigResultSchema = z.looseObject({
	configOptions: z.array(configOptionSchema),
});

const setModeResultSchema = z.looseObject({});

const usageSchema = z.looseObject({
	inputTokens: z.number().nullable().optional(),
	outputTokens: z.number().nullable().optional(),
	cachedReadTokens: z.number().nullable().optional(),
});

const promptResultSchema = z.looseObject({
	stopReason: z.string().min(1),
	usage: usageSchema.nullable().optional(),
});

type PromptResultRaw = z.infer<typeof promptResultSchema>;

const incomingSchema = z.looseObject({
	jsonrpc: z.literal("2.0"),
	id: z.union([z.string(), z.number()]).optional(),
	method: z.string().optional(),
	params: z.unknown().optional(),
	result: z.unknown().optional(),
	error: z
		.looseObject({
			code: z.number(),
			message: z.string(),
		})
		.optional(),
});

const permissionParamsSchema = z.looseObject({
	toolCall: z
		.looseObject({
			_meta: z.record(z.string(), z.unknown()).optional(),
		})
		.optional(),
	options: z
		.array(
			z.looseObject({
				optionId: z.string(),
				kind: z.string(),
			}),
		)
		.optional(),
});

const sessionUpdateParamsSchema = z.looseObject({
	sessionId: z.string(),
	update: z.looseObject({
		sessionUpdate: z.string(),
	}),
});

const updateContentSchema = z.looseObject({
	type: z.string(),
	text: z.string().optional(),
});

const currentModeUpdateSchema = z.looseObject({
	currentModeId: z.string(),
});

const configOptionUpdateSchema = z.looseObject({
	configOptions: z.array(configOptionSchema),
});

function mapPromptResult(parsed: PromptResultRaw): AcpPromptResult {
	const usage =
		parsed.usage === undefined || parsed.usage === null
			? null
			: {
					inputTokens: parsed.usage.inputTokens ?? null,
					outputTokens: parsed.usage.outputTokens ?? null,
					cachedReadTokens: parsed.usage.cachedReadTokens ?? null,
				};
	return { stopReason: parsed.stopReason, usage };
}

function killDevin(proc: Bun.Subprocess, conversation: string): void {
	if (proc.exitCode !== null || proc.signalCode !== null) return;
	try {
		proc.kill("SIGKILL");
	} catch (err) {
		log.warn("acp process kill failed", err, { conversation });
	}
}

export async function connectAcp(
	input: AcpConnectInput,
	launchOverride?: AcpLaunchOverride,
): Promise<AcpPromptResult> {
	const { conversation, signal } = input;
	if (signal.aborted) throw new Error("acp aborted");
	let launch: AcpLaunchOverride | null = null;
	let lent: LentTools | null = null;
	let child: Bun.Subprocess<"pipe", "pipe", "pipe"> | null = null;
	let handshakeTimer: Timer | null = null;
	let abortTimer: Timer | null = null;
	let onAbort: (() => void) | null = null;
	let drainStderr: Promise<void> | null = null;
	let readOutput: Promise<void> | null = null;
	let exitWatcher: Promise<void> | null = null;
	let finished = false;
	let stderrTail = "";
	let exitCode: number | null = null;
	let token = "";
	let leftAskError: Error | null = null;
	const connectionController = new AbortController();
	const silence = openSilenceLimit(input.silenceMs);
	let runningTools = 0;
	const redact = (text: string): string =>
		token === "" ? text : text.split(token).join("[redacted]");
	const stopHandshakeTimer = (): void => {
		if (handshakeTimer !== null) {
			handshakeTimer.cancel();
			handshakeTimer = null;
		}
	};
	const stopAbortTimer = (): void => {
		if (abortTimer !== null) {
			abortTimer.cancel();
			abortTimer = null;
		}
	};

	try {
		launch =
			launchOverride ??
			(await prepareAcpSandbox({
				command: input.command,
				credentials: input.credentials,
			}));
		if (signal.aborted) throw new Error("acp aborted");
		const toolsServer = openLentTools({
			tools: input.tools,
			signal: AbortSignal.any([signal, connectionController.signal]),
			convId: conversation,
			onStart: (event) => {
				runningTools += 1;
				input.onToolStart?.(event);
			},
			onSettled: (event) => {
				runningTools -= 1;
				silence.heard();
				input.onToolSettled?.(event);
			},
		});
		lent = toolsServer;
		token = toolsServer.token;
		const proc = Bun.spawn(launch.argv, {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		child = proc;

		drainStderr = (async () => {
			const decoder = new TextDecoder();
			try {
				for await (const chunk of proc.stderr) {
					stderrTail = (stderrTail + decoder.decode(chunk, { stream: true })).slice(-4096);
				}
				stderrTail = (stderrTail + decoder.decode()).slice(-4096);
			} catch {
				stderrTail = (stderrTail + decoder.decode()).slice(-4096);
			}
		})();

		let sessionId: string | null = null;
		let requestedAsk = false;
		let askConfirmed = false;
		let askWaitResolve: (() => void) | null = null;
		let askWaitReject: ((err: Error) => void) | null = null;
		let fatalError: Error | null = null;
		let nextId = 1;
		let cancelSent = false;
		const pending = new Map<
			number,
			{
				method: string;
				resolve: (result: unknown) => void;
				reject: (err: Error) => void;
			}
		>();

		const failAll = (err: Error): void => {
			if (fatalError === null) fatalError = err;
			for (const [id, entry] of pending) {
				pending.delete(id);
				entry.reject(err);
			}
			if (askWaitReject !== null) {
				const reject = askWaitReject;
				askWaitResolve = null;
				askWaitReject = null;
				reject(err);
			}
		};

		const throwIfFatal = (): void => {
			if (fatalError !== null) throw fatalError;
		};

		const throwIfLeftAsk = (): void => {
			if (leftAskError !== null) throw leftAskError;
		};

		const markAsk = (): void => {
			if (askConfirmed) return;
			askConfirmed = true;
			const resolve = askWaitResolve;
			askWaitResolve = null;
			askWaitReject = null;
			resolve?.();
		};

		const waitForAsk = (): Promise<void> => {
			if (askConfirmed) return Promise.resolve();
			if (fatalError !== null) return Promise.reject(fatalError);
			return new Promise<void>((resolve, reject) => {
				askWaitResolve = resolve;
				askWaitReject = reject;
			});
		};

		const write = (value: unknown): boolean => {
			if (proc.exitCode !== null || proc.signalCode !== null) return false;
			try {
				const line = `${JSON.stringify(value)}\n`;
				Promise.resolve(proc.stdin.write(line)).catch(() => undefined);
				Promise.resolve(proc.stdin.flush()).catch(() => undefined);
				return true;
			} catch {
				return false;
			}
		};

		const sendRequest = <T>(method: string, params: unknown, schema: z.ZodType<T>): Promise<T> => {
			if (fatalError !== null) return Promise.reject(fatalError);
			return new Promise<T>((resolve, reject) => {
				const id = nextId++;
				pending.set(id, {
					method,
					resolve: (result) => {
						const parsed = schema.safeParse(result);
						if (!parsed.success) {
							reject(new Error(`acp ${method} returned an invalid result`));
							return;
						}
						resolve(parsed.data);
					},
					reject,
				});
				if (!write({ jsonrpc: "2.0", id, method, params })) {
					pending.delete(id);
					reject(new Error(signal.aborted ? "acp aborted" : "devin acp stdin is closed"));
				}
			});
		};

		const sendNotification = (method: string, params: unknown): void => {
			write({ jsonrpc: "2.0", method, params });
		};

		const respond = (id: string | number, result: unknown): void => {
			write({ jsonrpc: "2.0", id, result });
		};

		const respondError = (id: string | number, code: number, message: string): void => {
			write({ jsonrpc: "2.0", id, error: { code, message } });
		};

		const handlePermission = (id: string | number, params: unknown): void => {
			const parsed = permissionParamsSchema.safeParse(params);
			if (!parsed.success) {
				log.warn("acp permission refused", { conversation, rule: null });
				respond(id, { outcome: { outcome: "cancelled" } });
				return;
			}
			const meta = parsed.data.toolCall?._meta;
			const rawRule = meta?.["cognition.ai/permissionRule"];
			const rule = typeof rawRule === "string" ? rawRule : null;
			const options = parsed.data.options ?? [];
			const allowed =
				rule !== null && toolsServer.names.some((name) => rule === `mcp__goblin__${name}`);
			const allow = options.find((option) => option.kind === "allow_once");
			if (allowed && allow !== undefined) {
				respond(id, { outcome: { outcome: "selected", optionId: allow.optionId } });
				return;
			}
			const reject = options.find((option) => option.kind === "reject_once");
			log.warn("acp permission refused", {
				conversation,
				rule: rule === null ? null : redact(rule).slice(0, 200),
			});
			if (reject !== undefined) {
				respond(id, { outcome: { outcome: "selected", optionId: reject.optionId } });
			} else {
				respond(id, { outcome: { outcome: "cancelled" } });
			}
		};

		const handleRequest = (id: string | number, method: string, params: unknown): void => {
			if (method === "session/request_permission") {
				handlePermission(id, params);
				return;
			}
			log.debug("acp request refused", { conversation, method: method.slice(0, 120) });
			respondError(id, -32601, "method not found");
		};

		const endForLeftAsk = (): void => {
			if (leftAskError !== null || finished) return;
			const error = new Error("acp left ask mode");
			leftAskError = error;
			connectionController.abort();
			if (sessionId !== null && !cancelSent) {
				cancelSent = true;
				sendNotification("session/cancel", { sessionId });
			}
			if (abortTimer === null) {
				abortTimer = after(2000, "acp left ask mode", () => {
					failAll(error);
					killDevin(proc, conversation);
				});
			}
		};

		const handleUpdate = (params: unknown): void => {
			const outer = sessionUpdateParamsSchema.safeParse(params);
			if (!outer.success) {
				log.debug("acp update ignored", { conversation, type: "invalid" });
				return;
			}
			if (sessionId !== null && outer.data.sessionId !== sessionId) return;
			const update = outer.data.update;
			const type = update.sessionUpdate;
			if (type === "agent_message_chunk" || type === "agent_thought_chunk") {
				const content = updateContentSchema.safeParse(update.content);
				if (content.success && content.data.type === "text" && content.data.text !== undefined) {
					if (type === "agent_message_chunk") input.onText?.(content.data.text);
					else input.onReasoning?.(content.data.text);
				} else {
					log.debug("acp update ignored", { conversation, type });
				}
				return;
			}
			if (type === "current_mode_update") {
				const parsed = currentModeUpdateSchema.safeParse(update);
				if (!parsed.success) {
					log.debug("acp update ignored", { conversation, type });
					return;
				}
				if (parsed.data.currentModeId === "ask") {
					if (requestedAsk) markAsk();
				} else if (askConfirmed) {
					endForLeftAsk();
				}
				return;
			}
			if (type === "config_option_update") {
				const parsed = configOptionUpdateSchema.safeParse(update);
				if (!parsed.success) {
					log.debug("acp update ignored", { conversation, type });
					return;
				}
				const mode = parsed.data.configOptions.find((option) => option.id === "mode");
				if (mode?.currentValue === "ask") {
					if (requestedAsk) markAsk();
				} else if (askConfirmed && mode !== undefined) {
					endForLeftAsk();
				}
				return;
			}
			log.debug("acp update ignored", { conversation, type });
		};

		const handleNotification = (method: string, params: unknown): void => {
			if (method === "session/update") {
				handleUpdate(params);
				return;
			}
			log.debug("acp notification ignored", { conversation, method: method.slice(0, 120) });
		};

		const handleLine = (line: string): void => {
			silence.heard();
			let json: unknown;
			try {
				json = JSON.parse(line);
			} catch {
				failAll(new Error("acp protocol: invalid JSON"));
				return;
			}
			const parsed = incomingSchema.safeParse(json);
			if (!parsed.success) {
				failAll(new Error("acp protocol: invalid message"));
				return;
			}
			const msg = parsed.data;
			if (msg.method === undefined) {
				if (msg.id === undefined) {
					failAll(new Error("acp protocol: response missing id"));
					return;
				}
				if (typeof msg.id !== "number") return;
				const entry = pending.get(msg.id);
				if (entry === undefined) return;
				pending.delete(msg.id);
				if (msg.error !== undefined) {
					entry.reject(
						new Error(
							`acp ${entry.method} failed (${msg.error.code}): ${redact(msg.error.message).slice(0, 500)}`,
						),
					);
				} else {
					entry.resolve(msg.result);
				}
				return;
			}
			if (msg.id !== undefined) {
				handleRequest(msg.id, msg.method, msg.params);
				return;
			}
			handleNotification(msg.method, msg.params);
		};

		const decoder = new TextDecoder();
		readOutput = (async () => {
			let buffer = "";
			try {
				for await (const chunk of proc.stdout) {
					buffer += decoder.decode(chunk, { stream: true });
					let index = buffer.indexOf("\n");
					while (index >= 0) {
						const line = buffer.slice(0, index).trim();
						buffer = buffer.slice(index + 1);
						if (line !== "") handleLine(line);
						if (fatalError !== null) return;
						index = buffer.indexOf("\n");
					}
					if (buffer.length > MAX_MESSAGE_CHARS) {
						failAll(new Error("acp protocol: message is too large"));
						return;
					}
				}
				const tail = (buffer + decoder.decode()).trim();
				if (tail !== "" && fatalError === null) handleLine(tail);
			} catch (err) {
				failAll(err instanceof Error ? err : new Error(String(err)));
			}
		})();

		exitWatcher = (async () => {
			try {
				const code = await proc.exited;
				exitCode = code;
				if (drainStderr !== null) await drainStderr;
				if (!finished) {
					failAll(
						leftAskError ??
							new Error(
								signal.aborted ? "acp aborted" : `devin acp exited with code ${code}`,
							),
					);
				}
			} catch (err) {
				failAll(err instanceof Error ? err : new Error(String(err)));
			}
		})();

		onAbort = (): void => {
			if (finished) return;
			if (sessionId !== null) {
				if (!cancelSent) {
					cancelSent = true;
					sendNotification("session/cancel", { sessionId });
				}
				if (abortTimer === null) {
					abortTimer = after(2000, "acp cancel grace", () => {
						failAll(new Error("acp aborted"));
						killDevin(proc, conversation);
					});
				}
			} else {
				failAll(new Error("acp aborted"));
				killDevin(proc, conversation);
			}
		};
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();

		const handshakeTimeoutMs = input.handshakeTimeoutMs ?? 30_000;
		const handshakeError = new Error(
			`acp handshake timed out after ${handshakeTimeoutMs} ms`,
		);
		handshakeTimer = after(handshakeTimeoutMs, "acp handshake timeout", () => {
			failAll(handshakeError);
		});

		await sendRequest(
			"initialize",
			{
				protocolVersion: 1,
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
				},
			},
			initializeResultSchema,
		);
		const created = await sendRequest(
			"session/new",
			{
				cwd: "/work",
				mcpServers: [
					{
						type: "http",
						name: "goblin",
						url: toolsServer.url,
						headers: [
							{ name: "Authorization", value: `Bearer ${toolsServer.token}` },
						],
					},
				],
			},
			sessionNewResultSchema,
		);
		sessionId = created.sessionId;
		const configured = await sendRequest(
			"session/set_config_option",
			{ sessionId, configId: "model", value: input.modelId },
			setConfigResultSchema,
		);
		const model = configured.configOptions.find((option) => option.id === "model");
		if (model?.currentValue !== input.modelId) {
			throw new Error(`acp model was not confirmed as ${input.modelId}`);
		}
		requestedAsk = true;
		await sendRequest(
			"session/set_mode",
			{ sessionId, modeId: "ask" },
			setModeResultSchema,
		);
		if (!askConfirmed) await waitForAsk();
		throwIfFatal();
		if (!askConfirmed) throw new Error("acp mode was not confirmed as ask");
		throwIfLeftAsk();
		stopHandshakeTimer();
		input.onReady?.();
		const prompt = await silence.wait(
			sendRequest(
				"session/prompt",
				{ sessionId, prompt: [{ type: "text", text: input.prompt }] },
				promptResultSchema,
			),
			() => runningTools > 0,
		);
		throwIfLeftAsk();
		finished = true;
		return mapPromptResult(prompt);
	} catch (err) {
		const failure = leftAskError ?? err;
		log.error("acp connection failed", failure, {
			conversation,
			exitCode,
			stderr: redact(stderrTail),
		});
		throw failure;
	} finally {
		finished = true;
		connectionController.abort();
		stopHandshakeTimer();
		stopAbortTimer();
		if (onAbort !== null) signal.removeEventListener("abort", onAbort);
		if (child !== null) {
			try {
				Promise.resolve(child.stdin.end()).catch(() => undefined);
			} catch (err) {
				log.debug("acp process input close failed", {
					conversation,
					error: err instanceof Error ? err.message : String(err),
				});
			}
			killDevin(child, conversation);
			await Promise.allSettled([child.exited]);
			await Promise.allSettled([
				drainStderr ?? Promise.resolve(),
				readOutput ?? Promise.resolve(),
				exitWatcher ?? Promise.resolve(),
			]);
		}
		lent?.close();
		await launch?.cleanup();
	}
}
