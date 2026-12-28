import { z } from "zod";
import { waitUntil } from "../testkit.ts";

export type ModelStep = { text: string } | { tool: string; args: Record<string, unknown> };

const requestSchema = z.object({
	stream: z.boolean().optional(),
	messages: z.array(z.unknown()),
	tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
});

export interface FakeModel {
	url: string;
	turns: { tools: string[]; messages: string }[];
	waitTurns(count: number): Promise<void>;
	stop(): Promise<void>;
}

export function fakeModel(reply: (messages: string) => ModelStep = () => ({ text: "ok" })): FakeModel {
	const turns: FakeModel["turns"] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const body = requestSchema.parse(await req.json());
			const tools = (body.tools ?? []).map((tool) => tool.function.name);
			let step: ModelStep = { text: "ok" };
			if (tools.length > 0) {
				const messages = JSON.stringify(body.messages);
				turns.push({ tools, messages });
				step = reply(messages);
			}
			const base = { id: "fixture", created: 0, model: "test" };
			const message = "tool" in step
				? {
					role: "assistant",
					tool_calls: [{
						index: 0,
						id: `call-${turns.length}`,
						type: "function",
						function: { name: step.tool, arguments: JSON.stringify(step.args) },
					}],
				}
				: { role: "assistant", content: step.text };
			const finish_reason = "tool" in step ? "tool_calls" : "stop";
			const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
			if (body.stream !== true) {
				return Response.json({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason }], usage });
			}
			const chunks = [
				{ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: message, finish_reason: null }] },
				{ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason }], usage },
			];
			return new Response(
				`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
	return {
		url: `${server.url.origin}/v1`,
		turns,
		waitTurns: (count) => waitUntil(() => turns.length >= count, `${count} model turns`, 15_000),
		stop: () => server.stop(true),
	};
}
