// The bridge: goblin's fenced Tools → SDK MCP tool registrations.
//
// Execution topology: createSdkMcpServer handlers run IN THIS PROCESS —
// the child CLI only orchestrates model calls. The Goblin Tools the runtime
// hands the engine are already wrapped by Runtime.fenceTools (authority
// re-check, journal dispatch/result/error rows), so the bridge adds no
// fencing and no journaling of its own; it validates arguments with the
// tool's own schema, executes, and returns goblin-shaped results.

import { randomUUID } from "node:crypto";
import { createSdkMcpServer, tool as sdkTool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { log } from "../../log.ts";
import { stableStringify } from "../../loop-detect.ts";
import { inputJsonSchema, isDeclared, isHosted } from '../../tool.ts';
import type { Tools } from '../../tool.ts';
import { isObject } from "../../narrow.ts";
import { callToolResult, settleToolCall } from "../tool-handlers.ts";
import type { McpResponse } from "../tool-handlers.ts";

export { callToolResult } from "../tool-handlers.ts";

export const MCP_SERVER_NAME = "goblin";

const toolCallExtraSchema = z.object({
	_meta: z.object({ "claudecode/toolUseId": z.string().min(1) }),
});

function cliToolUseId(extra: unknown): string | null {
	const parsed = toolCallExtraSchema.safeParse(extra);
	return parsed.success ? parsed.data._meta["claudecode/toolUseId"] : null;
}

export interface BridgeResult {
	name: string;
	input: unknown;
	output: unknown;
	error: string | null;
}

// A reserved queue slot: pushed when the handler is dispatched, filled
// when it completes. Only done records are adoptable — parallel calls
// of one tool then pair by dispatch order, never completion order.
interface QueuedResult extends BridgeResult {
	done: boolean;
}

export interface BridgeInvokeResult {
	output: unknown;
	error: string | null;
}

export interface ToolBridge {
	/** The mcpServers value for the query options — one server, goblin's tools. */
	server(): unknown;
	/** The allowedTools form covering every bridged tool. */
	allowedTools(): string[];
	/** Result adoption: the best unconsumed completed result for this tool call. */
	adoptResult(name: string, input: unknown): BridgeResult | null;
	running(): boolean;
	/** Every bridged tool name — the surface the model actually sees. */
	toolNames(): string[];
	/**
	 * Execute a bridged tool's handler directly — the same closure the MCP
	 * registration holds. Tests drive real executions through this without
	 * the child CLI; nothing in-process calls it in production.
	 */
	invoke(name: string, input: unknown, extra?: unknown): Promise<BridgeInvokeResult>;
}

// A JSON-Schema'd tool's object schema, decomposed property-by-property
// into zod (z.fromJSONSchema preserves each property's shape; optionality
// comes from the required list). Tools whose schema is not a plain
// object fall back to a permissive record — their model-facing schema
// degrades, never their validation (the handler still validates with the
// tool's own schema before executing).
function rawShapeFor(json: unknown): Record<string, z.ZodType> | null {
	if (!isObject(json)) return null;
	const schema = json;
	if (schema.type !== "object" || !isObject(schema.properties)) return null;
	const required = new Set(Array.isArray(schema.required) ? schema.required : []);
	const shape: Record<string, z.ZodType> = {};
	for (const [key, prop] of Object.entries(schema.properties)) {
		try {
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fromJSONSchema validates its argument at runtime; the catch turns bad shapes into null
			const field = z.fromJSONSchema(prop as Parameters<typeof z.fromJSONSchema>[0]);
			shape[key] = required.has(key) ? field : field.optional();
		} catch {
			return null;
		}
	}
	return shape;
}

export interface ToolBridgeDeps {
	convId: string;
	tools: Tools;
	/** The turn's abort signal, forwarded to every tool execute. */
	signal?: AbortSignal | undefined;
	/**
	 * Runs after each call settles, before its result goes back to the
	 * CLI. The CLI cannot send its next model request until it has the
	 * result, so a steer pushed here always joins that request — the
	 * engine's steer fold rides this.
	 */
	afterCall?: (() => Promise<void>) | undefined;
}

export function refuseToolExecutors(tools: Tools): Tools {
	const refused: Tools = {};
	for (const [name, definition] of Object.entries(tools)) {
		refused[name] =
			"hosted" in definition
				? definition
				// oxlint-disable-next-line typescript/unbound-method -- destructured only to drop toModelOutput; the binding is never called
				: (({ toModelOutput: _dropped, ...rest }) => ({
						...rest,
						execute: async () => "refused: tools do not execute during a compaction summary",
					}))(definition);
	}
	return refused;
}

export function createToolBridge(deps: ToolBridgeDeps): ToolBridge {
	const { convId, tools, signal, afterCall } = deps;
	const results: QueuedResult[] = [];
	type Handler = (
		input: unknown,
		extra: unknown,
	) => Promise<{ response: McpResponse; record: QueuedResult }>;
	const handlers = new Map<string, Handler>();
	const names: string[] = [];
	const bridgeId = randomUUID().slice(0, 8);
	let callSeq = 0;
	let runningCalls = 0;

	for (const [name, t] of Object.entries(tools)) {
		if (isHosted(t) || !isDeclared(t)) continue;
		names.push(name);
		const settle: Handler = async (input, extra) => {
			const toolUseId = cliToolUseId(extra);
			if (toolUseId === null) {
				log.warn("claude bridge: tool call carried no CLI tool_use id", {
					conversation: convId,
					tool: name,
				});
			}
			const callId = toolUseId ?? `claude-${bridgeId}-${++callSeq}`;
			// Reserve this call's queue slot before the first await so
			// array order is dispatch order, not completion order.
			const record: QueuedResult = { name, input, output: null, error: null, done: false };
			results.push(record);
			const settled = await settleToolCall({
				convId,
				name,
				tool: t,
				args: input,
				toolCallId: callId,
				signal,
			});
			record.output = settled.output;
			record.error = settled.error;
			record.done = true;
			return { response: settled.response, record };
		};
		handlers.set(name, async (input, extra) => {
			runningCalls += 1;
			try {
				const settled = await settle(input, extra);
				await afterCall?.();
				return settled;
			} finally {
				runningCalls -= 1;
			}
		});
	}
	const definitions: Array<ReturnType<typeof sdkTool>> = [];
	for (const [name, t] of Object.entries(tools)) {
		if (isHosted(t)) continue;
		const handler = handlers.get(name);
		if (handler === undefined) continue;
		const description = t.description;
		const shape = rawShapeFor(inputJsonSchema(t));
		definitions.push(
			sdkTool(name, description, shape ?? { args: z.unknown().optional() }, async (input, extra) => {
				const { response } = await handler(input, extra);
				return response;
			}),
		);
	}

	const server = createSdkMcpServer({
		name: MCP_SERVER_NAME,
		version: "1",
		tools: definitions,
	});

	return {
		server: () => server,
		allowedTools: () => [`mcp__${MCP_SERVER_NAME}`],
		toolNames: () => names,
		running: () => runningCalls > 0,
		invoke: async (name, input, extra) => {
			const handler = handlers.get(name);
			if (handler === undefined) {
				return { output: null, error: `no bridged tool named ${name}` };
			}
			const { response, record } = await handler(input, extra);
			if (response.isError === true) {
				const firstText = response.content.find((c) => c.type === "text");
				return {
					output: null,
					error: record.error ?? (firstText !== undefined ? firstText.text : "tool failed"),
				};
			}
			return { output: record.output, error: null };
		},
		adoptResult: (name, input) => {
			// Only completed records are adoptable (the CLI reports a tool
			// result only after the handler returned). Prefer an exact
			// (name, input) match — canonicalized, since the stream frame's
			// raw input and the record's may differ in key order; identical
			// parallel calls fall through to the earliest-dispatched record.
			const inputJson = stableStringify(input ?? null);
			const exact = results.findIndex(
				(r) => r.done && r.name === name && stableStringify(r.input ?? null) === inputJson,
			);
			const idx =
				exact >= 0 ? exact : results.findIndex((r) => r.done && r.name === name);
			if (idx < 0) return null;
			return results.splice(idx, 1)[0] ?? null;
		},
	};
}
