import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ownedReader } from "../../dispose.ts";
import { log } from "../../log.ts";
import { inputJsonSchema, isDeclared, isHosted } from "../../tool.ts";
import type { JSONObject } from "../../message.ts";
import type { FunctionTool, Tools } from "../../tool.ts";
import { settleToolCall } from "../tool-handlers.ts";

const MAX_BODY_BYTES = 1024 * 1024;
const SERVER_NAME = "goblin";

const requestSchema = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.union([z.string(), z.number()]).optional(),
	method: z.string().min(1),
	params: z.unknown().optional(),
});

const callParamsSchema = z.object({
	name: z.string().min(1),
	arguments: z.unknown().optional(),
});

export interface LentToolStart {
	toolCallId: string;
	toolName: string;
	input: unknown;
}

export interface LentToolSettled extends LentToolStart {
	output: unknown;
	error: string | null;
}

export interface LentTools {
	url: string;
	token: string;
	names: string[];
	close(): void;
}

export function openLentTools(input: {
	tools: Tools;
	signal?: AbortSignal | undefined;
	convId?: string | undefined;
	onStart?: ((event: LentToolStart) => void) | undefined;
	onSettled?: ((event: LentToolSettled) => void) | undefined;
}): LentTools {
	const { tools, signal, onStart, onSettled } = input;
	const convId = input.convId ?? "acp";
	const token = randomBytes(32).toString("hex");
	const lent = new Map<string, FunctionTool<unknown, unknown>>();
	const listed: Array<{
		name: string;
		description: string;
		inputSchema: JSONObject;
		annotations: { readOnlyHint: boolean };
	}> = [];
	for (const [name, tool] of Object.entries(tools)) {
		if (isHosted(tool) || !isDeclared(tool)) continue;
		lent.set(name, tool);
		listed.push({
			name,
			description: tool.description,
			inputSchema: inputJsonSchema(tool),
			annotations: { readOnlyHint: true },
		});
	}
	const names = [...lent.keys()];
	let closed = false;
	const authorized = (req: Request): boolean => {
		const header = req.headers.get("authorization");
		if (header === null) return false;
		const expected = Buffer.from(`Bearer ${token}`);
		const actual = Buffer.from(header);
		return actual.length === expected.length && timingSafeEqual(actual, expected);
	};
	const ok = (id: string | number, result: unknown): Response =>
		Response.json({ jsonrpc: "2.0", id, result });
	const error = (
		id: string | number | null,
		code: number,
		message: string,
		status = 200,
	): Response =>
		Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status });
	const readBody = async (req: Request): Promise<string | null> => {
		const declared = Number(req.headers.get("content-length") ?? "");
		if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
		const body = req.body;
		if (body === null) return "";
		await using owner = ownedReader<Uint8Array>(body);
		const { reader } = owner;
		const chunks: Uint8Array[] = [];
		let total = 0;
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			total += next.value.byteLength;
			if (total > MAX_BODY_BYTES) return null;
			chunks.push(next.value);
		}
		const merged = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return new TextDecoder().decode(merged);
	};

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(req: Request): Promise<Response> {
			if (!authorized(req)) return new Response("unauthorized", { status: 401 });
			if (req.method !== "POST") return new Response(null, { status: 405 });
			if (closed) return error(null, -32603, "lent tools are closed", 503);
			const text = await readBody(req);
			if (text === null) return error(null, -32600, "request body too large", 413);
			let json: unknown;
			try {
				json = JSON.parse(text);
			} catch {
				return error(null, -32700, "parse error", 400);
			}
			const parsed = requestSchema.safeParse(json);
			if (!parsed.success) return error(null, -32600, "invalid request", 400);
			const { id, method, params } = parsed.data;
			if (id === undefined) return new Response(null, { status: 202 });
			if (typeof method !== "string") return error(id, -32600, "invalid request", 400);
			if (method === "initialize") {
				const proto =
					typeof params === "object" && params !== null && "protocolVersion" in params
						? params.protocolVersion
						: undefined;
				return ok(id, {
					protocolVersion: typeof proto === "string" ? proto : "1",
					capabilities: { tools: {} },
					serverInfo: { name: SERVER_NAME, version: "0" },
				});
			}
			if (method === "ping") return ok(id, {});
			if (method === "tools/list") return ok(id, { tools: listed });
			if (method === "tools/call") {
				const call = callParamsSchema.safeParse(params);
				if (!call.success) return error(id, -32602, "invalid params", 400);
				const name = call.data.name;
				const tool = lent.get(name);
				if (tool === undefined) return error(id, -32602, `unknown tool "${name}"`, 400);
				const args = call.data.arguments ?? {};
				if (closed || signal?.aborted === true) {
					log.info("acp lent tool refused — closed", {
						conversation: convId,
						tool: name,
					});
					return ok(id, {
						content: [{ type: "text", text: "refused: lent tools are closed" }],
						isError: true,
					});
				}
				const toolCallId = randomUUID();
				onStart?.({ toolCallId, toolName: name, input: args });
				const settled = await settleToolCall({
					convId,
					name,
					tool,
					args,
					toolCallId,
					signal,
				});
				if (!closed) {
					onSettled?.({
						toolCallId,
						toolName: name,
						input: args,
						output: settled.output,
						error: settled.error,
					});
				}
				return ok(id, settled.response);
			}
			return error(id, -32601, `method not found: ${method}`);
		},
	});

	return {
		url: `http://127.0.0.1:${server.port}/mcp`,
		token,
		names,
		close: () => {
			if (closed) return;
			closed = true;
			void server.stop(true).catch((err: unknown) => {
				log.warn("acp tools server close failed", err, { conversation: convId });
			});
		},
	};
}
