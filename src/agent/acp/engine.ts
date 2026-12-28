import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ProviderConfig } from "../../config-schema.ts";
import { log } from "../../log.ts";
import type {
	FinishReason,
	Message,
	MessagePart,
	ToolPart,
	Usage,
} from "../../message.ts";
import type { PromptMessage, ToolResultOutput } from "../../prompt-message.ts";
import type { Tools } from "../../tool.ts";
import { openAttemptRecorder } from "../../turn/attempt-recorder.ts";
import type { StreamOutcome } from "../../turn/attempt-recorder.ts";
import type { EngineInput, TurnEngine } from "../../turn/engine.ts";
import { measurePrompt } from "../../turn/itemize.ts";
import { emitChunk } from "../../turn/live-wire.ts";
import type { WireMember } from "../../turn/live-wire.ts";
import type { WindowCapture } from "../../window-capture.ts";
import { serializeToolDefs } from "../../window-capture.ts";
import { promptText, quoteRoleMarkers, safeJson, serializePrompt } from "../claude-code/prompt.ts";
import { stoppedByCaller } from "../providers.ts";
import { connectAcp } from "./connection.ts";
import type { AcpConnect, AcpPromptResult, AcpUsage } from "./connection.ts";
import type { AcpStep } from "./step.ts";

const jsonSchema = z.json();

function modelOutput(output: unknown): ToolResultOutput {
	if (typeof output === "string") return { type: "text", value: output };
	try {
		const parsed = jsonSchema.safeParse(JSON.parse(JSON.stringify(output ?? null)));
		if (parsed.success) return { type: "json", value: parsed.data };
		return { type: "text", value: safeJson(output) };
	} catch {
		return { type: "text", value: safeJson(output) };
	}
}

function quoteOwnText(message: PromptMessage): PromptMessage {
	if (message.role !== "assistant" || typeof message.content === "string") return message;
	return {
		...message,
		content: message.content.map((part) =>
			part.type === "text" ? { ...part, text: quoteRoleMarkers(part.text) } : part,
		),
	};
}

function usageTotals(usage: AcpUsage | null): Usage | null {
	if (usage === null) return null;
	const input = usage.inputTokens;
	const output = usage.outputTokens;
	const cacheRead = usage.cachedReadTokens;
	return {
		inputTokens: input ?? undefined,
		outputTokens: output ?? undefined,
		totalTokens: input !== null && output !== null ? input + output : undefined,
		inputTokenDetails: {
			noCacheTokens: input !== null && cacheRead !== null ? input - cacheRead : undefined,
			cacheReadTokens: cacheRead ?? undefined,
			cacheWriteTokens: undefined,
		},
		outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
	};
}

export interface AcpEngine extends TurnEngine<AcpStep> {
	run<M extends WireMember>(
		input: EngineInput<M> & { step: AcpStep },
	): Promise<StreamOutcome>;
	compact(input: {
		modelId: string;
		provider: Extract<ProviderConfig, { kind: "acp" }>;
		system: string;
		prompt: string;
		signal: AbortSignal;
	}): Promise<string>;
}

interface AcpEngineConfig {
	connect: AcpConnect;
	handshakeTimeoutMs?: number | undefined;
}

export function createAcpEngine(init: {
	connect?: AcpConnect | undefined;
	handshakeTimeoutMs?: number | undefined;
} = {}): AcpEngine {
	const config: AcpEngineConfig = {
		connect: init.connect ?? connectAcp,
		...(init.handshakeTimeoutMs !== undefined
			? { handshakeTimeoutMs: init.handshakeTimeoutMs }
			: {}),
	};
	return {
		id: "acp",
		rules: {
			toolLaunchGate: false,
			preemptFold: false,
			contentFilterReask: false,
			transientRetry: false,
			contextFill: false,
		},
		accepts: (step): step is AcpStep => step.engine === "acp",
		run: (deps) => driveAcp(config, deps),
		compact: (input) => compactAcp(config, input),
	};
}

async function driveAcp<M extends WireMember>(
	config: AcpEngineConfig,
	deps: EngineInput<M> & { step: AcpStep },
): Promise<StreamOutcome> {
	const { convId, head, members, live, state, step } = deps;
	const label = step.label;
	const recorder = openAttemptRecorder(deps, label, (chunk) =>
		emitChunk(convId, members, live, chunk),
	);
	const emit = recorder.emit;
	const messageId = randomUUID();
	emit({ type: "start", messageId });

	const parts: Message["parts"] = [];
	let replyText = "";
	let openText: { id: string; part: Extract<MessagePart, { type: "text" }> } | null = null;
	let openReasoning: {
		id: string;
		part: Extract<MessagePart, { type: "reasoning" }>;
	} | null = null;
	let ready = false;
	let done = false;
	let callId: string | null = null;
	let callStart = 0;
	let callFinished = false;

	const closeText = (): void => {
		if (openText === null) return;
		const block = openText;
		openText = null;
		emit({ type: "text-end", id: block.id });
		recorder.appendPartial({
			role: "assistant",
			content: [{ type: "text", text: block.part.text }],
		});
	};

	const closeReasoning = (): void => {
		if (openReasoning === null) return;
		const block = openReasoning;
		openReasoning = null;
		emit({ type: "reasoning-end", id: block.id });
		recorder.appendPartial({
			role: "assistant",
			content: [{ type: "reasoning", text: block.part.text }],
		});
	};

	const closeBlocks = (): void => {
		closeText();
		closeReasoning();
	};

	const windowCapture = (): WindowCapture | null => {
		if (recorder.stepCount === 0) return null;
		return {
			v: 1,
			system: step.system,
			tools: serializeToolDefs(deps.tools),
			messages: deps.messages,
			segments: measurePrompt(step.system, deps.tools, deps.messages),
		};
	};

	const finishCall = (usage: AcpUsage | null, failed: boolean): void => {
		if (!ready || callFinished) return;
		callFinished = true;
		recorder.dropCall();
		const input = usage?.inputTokens ?? null;
		const output = usage?.outputTokens ?? null;
		const cacheRead = usage?.cachedReadTokens ?? null;
		log.info("model call usage", {
			conversation: convId,
			model: label,
			callId,
			ms: Math.round(performance.now() - callStart),
			inputTokens: input,
			cacheReadTokens: cacheRead,
			cacheWriteTokens: null,
			outputTokens: output,
		});
		emit({ type: "finish-step" });
		recorder.stepEnded({
			usage: { input, cacheRead, cacheWrite: null, output },
			failed,
		});
	};

	const failOutcome = (errorText: string, rawError: unknown): StreamOutcome => {
		const errorHeld = recorder.holdsError();
		if (!recorder.holding && !errorHeld) emit({ type: "error", errorText });
		return recorder.failed({
			errorText,
			rawError,
			partial: parts.length > 0 ? { id: messageId, role: "assistant", parts } : null,
			window: windowCapture(),
			errorHeld,
		});
	};

	const prompt = [step.system, promptText(serializePrompt(deps.messages.map(quoteOwnText)))].join("\n\n");
	let result: AcpPromptResult;
	try {
		result = await config.connect({
			conversation: convId,
			command: step.command,
			...(step.credentials !== undefined ? { credentials: step.credentials } : {}),
			modelId: step.modelId,
			prompt,
			tools: deps.tools,
			signal: deps.signal,
			silenceMs: deps.silenceMs,
			...(config.handshakeTimeoutMs !== undefined
				? { handshakeTimeoutMs: config.handshakeTimeoutMs }
				: {}),
			onReady: () => {
				deps.assertAuthority();
				ready = true;
				callId = randomUUID();
				callStart = performance.now();
				log.info("model call", {
					conversation: convId,
					model: label,
					call: "stream",
					callId,
					agent: step.agent,
				});
				state.noteContextLanding(
					recorder.lastInput ?? undefined,
					step.contextWindow,
					step.uncapped === true,
				);
				recorder.callStarted();
				recorder.spendCall();
				emit({ type: "start-step" });
			},
			onText: (text) => {
				if (!ready || done || text === "") return;
				closeReasoning();
				replyText += text;
				recorder.noteFirstToken();
				if (openText === null) {
					const id = `text-${randomUUID()}`;
					const part: Extract<MessagePart, { type: "text" }> = { type: "text", text: "" };
					parts.push(part);
					openText = { id, part };
					emit({ type: "text-start", id });
				}
				openText.part.text += text;
				recorder.textDelta(openText.id, text);
				emit({ type: "text-delta", id: openText.id, delta: text });
			},
			onReasoning: (text) => {
				if (!ready || done || text === "") return;
				closeText();
				recorder.noteFirstToken();
				if (openReasoning === null) {
					const id = `reasoning-${randomUUID()}`;
					const part: Extract<MessagePart, { type: "reasoning" }> = {
						type: "reasoning",
						text: "",
					};
					parts.push(part);
					openReasoning = { id, part };
					emit({ type: "reasoning-start", id });
				}
				openReasoning.part.text += text;
				recorder.reasoningDelta(text);
				emit({ type: "reasoning-delta", id: openReasoning.id, delta: text });
			},
			onToolStart: (event) => {
				if (!ready || done) return;
				closeBlocks();
				head.onToolCall(event.toolName, event.input);
				recorder.noteFirstToken();
				recorder.toolInput(event.toolCallId, event.toolName, event.input);
				parts.push({
					type: `tool-${event.toolName}`,
					toolCallId: event.toolCallId,
					state: "input-available",
					input: event.input,
				});
				emit({
					type: "tool-input-available",
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					input: event.input,
				});
				recorder.appendPartial({
					role: "assistant",
					content: [
						{
							type: "tool-call",
							toolCallId: event.toolCallId,
							toolName: event.toolName,
							input: event.input,
						},
					],
				});
			},
			onToolSettled: (event) => {
				if (!ready || done) return;
				closeBlocks();
				const index = parts.findIndex(
					(part) => "toolCallId" in part && part.toolCallId === event.toolCallId,
				);
				if (event.error !== null) {
					const part: ToolPart = {
						type: `tool-${event.toolName}`,
						toolCallId: event.toolCallId,
						state: "output-error",
						input: event.input,
						errorText: event.error,
					};
					if (index >= 0) parts[index] = part;
					else parts.push(part);
					emit({
						type: "tool-output-error",
						toolCallId: event.toolCallId,
						errorText: event.error,
					});
					recorder.toolError(event.toolCallId, event.error);
					recorder.appendPartial({
						role: "tool",
						content: [
							{
								type: "tool-result",
								toolCallId: event.toolCallId,
								toolName: event.toolName,
								output: { type: "error-text", value: event.error },
							},
						],
					});
					return;
				}
				const part: ToolPart = {
					type: `tool-${event.toolName}`,
					toolCallId: event.toolCallId,
					state: "output-available",
					input: event.input,
					output: event.output,
				};
				if (index >= 0) parts[index] = part;
				else parts.push(part);
				emit({
					type: "tool-output-available",
					toolCallId: event.toolCallId,
					output: event.output,
				});
				recorder.toolOutput(event.toolCallId, event.output);
				recorder.appendPartial({
					role: "tool",
					content: [
						{
							type: "tool-result",
							toolCallId: event.toolCallId,
							toolName: event.toolName,
							output: modelOutput(event.output),
						},
					],
				});
			},
		});
	} catch (err) {
		done = true;
		closeBlocks();
		try {
			deps.assertAuthority();
		} catch (fence) {
			finishCall(null, true);
			throw fence;
		}
		if (deps.signal.aborted) {
			finishCall(null, true);
			throw err;
		}
		log.error("acp prompt failed", err, { conversation: convId, model: label });
		finishCall(null, true);
		return failOutcome(err instanceof Error ? err.message : String(err), err);
	}
	done = true;
	closeBlocks();
	try {
		deps.assertAuthority();
	} catch (err) {
		finishCall(result.usage, true);
		throw err;
	}
	let finishReason: FinishReason | null = null;
	let failureText: string | null = null;
	switch (result.stopReason) {
		case "end_turn":
			if (replyText.trim() === "") failureText = "Devin returned no text";
			else finishReason = "stop";
			break;
		case "max_tokens":
			finishReason = "length";
			break;
		case "refusal":
			finishReason = "content-filter";
			break;
		case "cancelled":
			if (deps.signal.aborted) {
				try {
					deps.assertAuthority();
				} catch (fence) {
					finishCall(result.usage, true);
					throw fence;
				}
				finishCall(result.usage, true);
				throw new Error("acp aborted");
			}
			failureText = "Devin stopped: cancelled";
			break;
		default:
			failureText = `Devin stopped: ${result.stopReason}`;
	}
	if (failureText !== null) {
		finishCall(result.usage, true);
		return failOutcome(failureText, failureText);
	}
	const reason = finishReason ?? "stop";
	finishCall(result.usage, false);
	const segments = measurePrompt(step.system, deps.tools, deps.messages);
	const metadata = recorder.metadata({
		finishReason: reason,
		forcedCompletion: null,
		usage: {
			input: result.usage?.inputTokens ?? null,
			output: result.usage?.outputTokens ?? null,
			cacheRead: result.usage?.cachedReadTokens ?? null,
			cacheWrite: null,
		},
		promptChars: segments,
	});
	emit({ type: "finish", finishReason: reason, messageMetadata: metadata });
	const responseMessage: Message | null =
		parts.length > 0
			? { id: messageId, role: "assistant", parts, metadata }
			: null;
	return recorder.ok({
		responseMessage,
		usage: usageTotals(result.usage),
		finishReason: reason,
		window: windowCapture(),
	});
}

async function compactAcp(
	config: AcpEngineConfig,
	input: {
		modelId: string;
		provider: Extract<ProviderConfig, { kind: "acp" }>;
		system: string;
		prompt: string;
		signal: AbortSignal;
	},
): Promise<string> {
	const { signal, provider } = input;
	signal.throwIfAborted();
	const callId = randomUUID();
	const started = performance.now();
	log.info("model call", {
		call: "compaction",
		callId,
		model: input.modelId,
		conversation: "compaction",
	});
	let reply = "";
	try {
		const result = await config.connect({
			conversation: "compaction",
			command: provider.command,
			...(provider.credentials !== undefined ? { credentials: provider.credentials } : {}),
			modelId: input.modelId,
			prompt: [input.system, input.prompt].join("\n\n"),
			tools: {},
			signal,
			...(config.handshakeTimeoutMs !== undefined
				? { handshakeTimeoutMs: config.handshakeTimeoutMs }
				: {}),
			onText: (text) => {
				reply += text;
			},
		});
		if (signal.aborted) signal.throwIfAborted();
		if (result.stopReason !== "end_turn") {
			throw new Error(`Devin stopped: ${result.stopReason}`);
		}
		if (reply.trim() === "") throw new Error("Devin returned no text");
		log.info("model call usage", {
			call: "compaction",
			callId,
			model: input.modelId,
			ms: Math.round(performance.now() - started),
			inputTokens: result.usage?.inputTokens ?? null,
			cacheReadTokens: result.usage?.cachedReadTokens ?? null,
			outputTokens: result.usage?.outputTokens ?? null,
			chars: reply.length,
		});
		return reply;
	} catch (err) {
		const fields = {
			call: "compaction",
			callId,
			model: input.modelId,
			conversation: "compaction",
		};
		if (stoppedByCaller(signal)) log.info("model call stopped", fields);
		else log.error("model call failed", err, fields);
		throw err;
	}
}
