import { expect, test } from "bun:test";
import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { tmpDir } from "../testkit.ts";
import { codexModel } from "./codex/model.ts";
import { limitModelSilence } from "./filter-stream.ts";
import { SilentModelError } from "./model-silence.ts";

const chat = {
	event: 'data: {"id":"g","object":"chat.completion.chunk","created":1,"model":"m","choices":[]}\n\n',
	end: 'data: {"id":"g","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
};
const responses = {
	event: 'data: {"type":"response.in_progress","response":{"id":"r"}}\n\n',
	end: 'data: {"type":"response.completed","response":{"id":"r","usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
};

function codexAuth(): string {
	const path = join(tmpDir("goblin-silence-"), "auth.json");
	const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const token = `${part({ alg: "none" })}.${part({ exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
	writeFileSync(path, JSON.stringify({ tokens: { access_token: token, account_id: "acct-1" } }));
	return path;
}

type Fetch = typeof fetch;
const routes: [string, typeof chat, (fetch: Fetch) => LanguageModel][] = [
	["OpenRouter", chat, (fetch) => createOpenRouter({ apiKey: "test", fetch }).chat("fake/m")],
	[
		"an OpenAI-compatible provider",
		chat,
		(fetch) => createOpenAICompatible({ name: "x", baseURL: "http://test.invalid", fetch }).chatModel("m"),
	],
	["Codex", responses, (fetch) => codexModel("gpt-6-luna", codexAuth(), fetch)],
];

function wire(lines: string[], end: string | null) {
	const seen: { bodies: unknown[]; signal: AbortSignal | null } = { bodies: [], signal: null };
	const fetch = (async (_url: unknown, init?: RequestInit) => {
		seen.bodies.push(init?.body);
		seen.signal = init?.signal ?? null;
		return new Response(
			new ReadableStream<Uint8Array>({
				async start(controller) {
					const send = (line: string) => controller.enqueue(new TextEncoder().encode(line));
					for (const line of lines) {
						await Bun.sleep(40);
						if (init?.signal?.aborted === true) return;
						send(line);
					}
					if (end === null) return;
					send(end);
					controller.close();
				},
			}),
			{ headers: { "content-type": "text/event-stream" } },
		);
	}) as unknown as Fetch;
	return { fetch, seen };
}

async function read(model: LanguageModel): Promise<LanguageModelV4StreamPart[]> {
	const { stream } = await (model as LanguageModelV4).doStream({
		prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
	});
	const parts: LanguageModelV4StreamPart[] = [];
	for await (const part of stream) parts.push(part);
	return parts;
}

for (const [name, frames, connect] of routes) {
	test(`${name}: keep-alive lines without one event are silence, and the request is cancelled`, async () => {
		const { fetch, seen } = wire(Array.from({ length: 12 }, () => ": still here\n\n"), null);
		const failure = await read(limitModelSilence(connect(fetch), "test", 120)).then(
			() => null,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(SilentModelError);
		expect(seen.signal?.aborted).toBe(true);
	}, 3_000);

	test(`${name}: events that carry no text keep a long reply alive, and the request does not change`, async () => {
		const limited = wire(Array.from({ length: 8 }, () => frames.event), frames.end);
		const plain = wire([], frames.end);
		const parts = await read(limitModelSilence(connect(limited.fetch), "test", 200));
		await read(connect(plain.fetch));
		expect(parts.at(-1)?.type).toBe("finish");
		expect(parts.map((part) => part.type)).not.toContain("raw");
		expect(limited.seen.bodies).toEqual(plain.seen.bodies);
	}, 3_000);
}

test("two quiet tries of one reply share one limit", async () => {
	let calls = 0;
	const { fetch } = wire([], null);
	const base = createOpenAICompatible({ name: "x", baseURL: "http://test.invalid", fetch }).chatModel("m");
	const model = {
		...base,
		specificationVersion: "v4",
		provider: "x",
		modelId: "m",
		supportedUrls: {},
		doStream: async () => {
			calls++;
			await Bun.sleep(150);
			throw new Error("dropped");
		},
	} as unknown as LanguageModel;
	const limited = limitModelSilence(model, "test", 200) as LanguageModelV4;
	const ask = () => limited.doStream({ prompt: [] }).then(() => null, (error: unknown) => error);
	expect(await ask()).not.toBeInstanceOf(SilentModelError);
	expect(await ask()).toBeInstanceOf(SilentModelError);
	expect(calls).toBe(2);
}, 3_000);
