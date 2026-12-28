import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { defineTool, type Tools } from "../../tool.ts";
import { sleep } from "../../timing.ts";
import { openLentTools } from "./mcp-server.ts";

function rpc(id: number, method: string, params?: unknown) {
	return {
		jsonrpc: "2.0",
		id,
		method,
		...(params !== undefined ? { params } : {}),
	};
}

async function post(
	url: string,
	token: string | null,
	body: unknown,
): Promise<Response> {
	return fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(token !== null ? { authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify(body),
	});
}

describe("acp lent tools MCP server", () => {
	test("wrong and missing tokens get 401 and never run a tool", async () => {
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
		const server = openLentTools({ tools, convId: "c-acp" });
		try {
			const call = rpc(1, "tools/call", { name: "echo", arguments: { message: "x" } });
			const missing = await post(server.url, null, call);
			expect(missing.status).toBe(401);
			const wrong = await post(server.url, "0".repeat(64), call);
			expect(wrong.status).toBe(401);
			const short = await post(server.url, "abc", call);
			expect(short.status).toBe(401);
			expect(calls).toBe(0);
			const get = await fetch(server.url, {
				method: "GET",
				headers: { authorization: `Bearer ${server.token}` },
			});
			expect(get.status).toBe(405);
			expect(calls).toBe(0);
		} finally {
			await server.close();
		}
	});

	test("tools/list advertises only lent declared tools with readOnlyHint", async () => {
		const tools: Tools = {
			echo: defineTool({
				description: "echo",
				input: z.object({ message: z.string() }),
				execute: async ({ message }) => message,
			}),
			hosted: { hosted: "codex.web_search", args: { externalWebAccess: false } },
			hidden: defineTool({
				description: "hidden",
				input: z.object({}),
				declared: false,
				execute: async () => "hidden",
			}),
		};
		const server = openLentTools({ tools, convId: "c-acp" });
		try {
			expect(server.names).toEqual(["echo"]);
			const res = await post(server.url, server.token, rpc(1, "tools/list", {}));
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				result: {
					tools: Array<{
						name: string;
						annotations: { readOnlyHint: boolean };
						inputSchema: Record<string, unknown>;
					}>;
				};
			};
			expect(body.result.tools.map((t) => t.name)).toEqual(["echo"]);
			expect(body.result.tools[0]!.annotations).toEqual({ readOnlyHint: true });
			expect(body.result.tools[0]!.inputSchema).toMatchObject({ type: "object" });
		} finally {
			await server.close();
		}
	});

	test("invalid arguments return isError and do not execute", async () => {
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
		const server = openLentTools({ tools, convId: "c-acp" });
		try {
			const res = await post(
				server.url,
				server.token,
				rpc(1, "tools/call", { name: "echo", arguments: { message: 7 } }),
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				result: { isError?: boolean; content: Array<{ type: string; text: string }> };
			};
			expect(body.result.isError).toBe(true);
			expect(body.result.content[0]!.text).toContain("invalid arguments");
			expect(calls).toBe(0);
			const ok = await post(
				server.url,
				server.token,
				rpc(2, "tools/call", { name: "echo", arguments: { message: "hi" } }),
			);
			const okBody = (await ok.json()) as {
				result: { content: Array<{ text: string }> };
			};
			expect(okBody.result.content[0]!.text).toBe("echo:hi");
			expect(calls).toBe(1);
		} finally {
			await server.close();
		}
	});

	test("a call after close is refused and does not execute", async () => {
		let calls = 0;
		const tools: Tools = {
			echo: defineTool({
				description: "echo",
				input: z.object({ message: z.string() }),
				execute: async ({ message }) => {
					calls += 1;
					return message;
				},
			}),
		};
		const server = openLentTools({ tools, convId: "c-acp" });
		await server.close();
		let status: number | null = null;
		let threw = false;
		try {
			const res = await post(
				server.url,
				server.token,
				rpc(1, "tools/call", { name: "echo", arguments: { message: "x" } }),
			);
			status = res.status;
		} catch {
			threw = true;
		}
		expect(threw || status === 503 || status === 500).toBe(true);
		expect(calls).toBe(0);
	});

	test("a call held longer than 10 seconds still answers", async () => {
		const tools: Tools = {
			slow: defineTool({
				description: "slow",
				input: z.object({}),
				execute: async () => {
					await sleep(11_000);
					return "slow-ok";
				},
			}),
		};
		const server = openLentTools({ tools, convId: "c-acp" });
		try {
			const res = await post(server.url, server.token, rpc(1, "tools/call", { name: "slow", arguments: {} }));
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				result: { content: Array<{ text: string }> };
			};
			expect(body.result.content[0]!.text).toBe("slow-ok");
		} finally {
			await server.close();
		}
	}, 20_000);
});
