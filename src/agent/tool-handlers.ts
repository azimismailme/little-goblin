import { z } from "zod";
import { log } from "../log.ts";
import type { FunctionTool, ToolOutput } from "../tool.ts";
import { rejectedCallLogError, toolLogArgument } from "./tool-policy.ts";

export type McpContent =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

export type McpResponse = {
	content: McpContent[];
	isError?: boolean;
};

export function issueText(err: unknown): string {
	if (err instanceof z.ZodError) {
		return err.issues
			.slice(0, 5)
			.map((i) => `${i.path.join(".")}: ${i.message}`)
			.join("; ");
	}
	return err instanceof Error ? err.message : String(err);
}

export function callToolResult(output: ToolOutput): {
	content: Array<
		| { type: "text"; text: string }
		| { type: "image"; data: string; mimeType: string }
	>;
	isError?: boolean;
} {
	switch (output.type) {
		case "text":
			return { content: [{ type: "text", text: output.value }] };
		case "json":
			return { content: [{ type: "text", text: JSON.stringify(output.value) }] };
		case "content":
			return {
				content: output.value.map((part) =>
					part.type === "text"
						? { type: "text" as const, text: part.text }
						: {
								type: "image" as const,
								data: Buffer.from(part.data).toString("base64"),
								mimeType: part.mediaType,
							},
				),
			};
	}
}

export function resultText(output: unknown): string {
	if (typeof output === "string") return output;
	return JSON.stringify(output) ?? "undefined";
}

export interface SettledToolCall {
	response: McpResponse;
	output: unknown;
	error: string | null;
}

export async function settleToolCall(input: {
	convId: string;
	name: string;
	tool: FunctionTool<unknown, unknown>;
	args: unknown;
	toolCallId: string;
	signal?: AbortSignal | undefined;
}): Promise<SettledToolCall> {
	const { convId, name, tool, args, toolCallId, signal } = input;
	const parsed = tool.input.safeParse(args);
	if (!parsed.success) {
		const errorText = `invalid arguments for ${name}: ${issueText(parsed.error)}`;
		log.warn("tool call rejected", {
			conversation: convId,
			tool: name,
			arg: toolLogArgument(name, args),
			error: rejectedCallLogError(name, args, errorText),
		});
		return {
			response: { content: [{ type: "text", text: errorText }], isError: true },
			output: null,
			error: errorText,
		};
	}
	let output: unknown = null;
	let executed = false;
	try {
		output = await tool.execute(parsed.data, {
			toolCallId,
			...(signal !== undefined ? { abortSignal: signal } : {}),
		});
		executed = true;
		if (tool.toModelOutput === undefined) {
			return {
				response: { content: [{ type: "text", text: resultText(output) }] },
				output,
				error: null,
			};
		}
		const shaped = await tool.toModelOutput({
			output,
			toolCallId,
			input: parsed.data,
		});
		return { response: callToolResult(shaped), output, error: null };
	} catch (err) {
		const errorText = err instanceof Error ? err.message : String(err);
		return {
			response: { content: [{ type: "text", text: errorText }], isError: true },
			output: executed ? output : null,
			error: errorText,
		};
	}
}
