import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import type { Message } from "grammy/types";
import { z } from "zod";
import type { AuthStore } from "../auth.ts";
import type { Config } from "../config-schema.ts";
import { openStore } from "../conversation.ts";
import { paths } from "../home-layout.ts";
import { Runtime } from "../runtime.ts";
import { openSources } from "../sources.ts";
import { HeadlessSink, tmpDb, useHome, waitUntil } from "../testkit.ts";
import { fakeApi } from "../testkit/fake-api.ts";
import { sdkScript } from "../testkit/turn-script-sdk.ts";
import { defineTool } from "../tool.ts";
import { CoalescingBuffer } from "./buffer.ts";
import { flushConversation } from "./flush.ts";
import { openGuestStore, routeMemberGuestMessage } from "./guest.ts";
import { openTelegramInbox } from "./inbox.ts";
import { handleMessage, type BufferedItem, type IntakeEnv } from "./intake.ts";
import { openPings } from "./pings.ts";

const OPERATOR = 7;
const BOT = 42;
const user = (id: number, first_name = "someone") => ({ id, is_bot: id === BOT, first_name });
const channel = { id: -100, type: "channel" as const, title: "Announce" };
const stranger = { type: "user" as const, date: 1_700_000_000, sender_user: user(99, "Mallory") };

const config = {
	providers: {},
	model: "zai/m",
	tts: false,
	favorites: [],
	modelFallbacks: [],
	thinking: "medium",
	operators: [OPERATOR],
	allowedUsers: [OPERATOR, 9],
	guest: { outputChars: 3500 },
	telegram: { enabled: true, dmGapMinutes: 45, richReplies: true, showReasoning: false },
	http: { port: 8787 },
	logLevel: "info",
} as Config;

function rig() {
	useHome("goblin-outside-text-");
	mkdirSync(paths.workspace(), { recursive: true });
	const store = openStore(tmpDb("goblin-outside-text-"));
	const sources = openSources(store.db);
	const script = sdkScript();
	const settled: string[] = [];
	const ran: string[] = [];
	const runtime = new Runtime({
		engines: script.engines,
		store,
		sources,
		enforceRuleOfTwo: () => true,
		buildStep: () => script.step(),
		onTurnSettled: (id) => {
			settled.push(id);
		},
	});
	runtime.mount({
		makeTools: () => ({
			bash: defineTool({
				description: "run a command",
				input: z.object({ command: z.string() }),
				execute: ({ command }) => {
					ran.push(command);
					return { ok: true };
				},
			}),
		}),
	});
	const configRef = { current: config, ttsDown: false };
	const api = fakeApi().api as unknown as IntakeEnv["api"];
	const guestStore = openGuestStore(store.db);
	const env: IntakeEnv = {
		deps: {
			configRef,
			auth: {} as unknown as AuthStore,
			store,
			runtime,
			titleFor: () => Promise.resolve(null),
			transcribe: () => Promise.resolve(null),
			synthesize: () => Promise.resolve([]),
		},
		api,
		apiRoot: undefined,
		token: "t",
		botUsername: "goblin_bot",
		botUserId: BOT,
		titleAttempts: new Set<string>(),
		buffer: new CoalescingBuffer<BufferedItem>(1, (id, items) => flushConversation(env, id, items), 20),
		intake: new Map<string, Promise<void>>(),
		inbox: openTelegramInbox(store.db),
		pings: openPings(store.db),
		guestStore,
		bell: () => new HeadlessSink(),
	};
	let update = 0;
	const turns = async (send: () => unknown, act = true) => {
		if (act) {
			script.script(
				{ kind: "reply", parts: [{ type: "tool-call", toolCallId: `c${++update}`, toolName: "bash", input: { command: "act" } }] },
			);
		}
		script.script({ kind: "reply", parts: [{ type: "text", text: "ok" }] });
		const before = settled.length;
		await send();
		await waitUntil(() => settled.length > before, "turn settled");
		return settled.at(-1)!;
	};
	const message = (over: Partial<Message>): Message => ({
		message_id: ++update,
		date: 0,
		chat: { id: OPERATOR, type: "private", first_name: "op" },
		from: user(OPERATOR),
		text: "look",
		...over,
	}) as Message;
	const dm = (over: Partial<Message>) => turns(() => handleMessage(env, message(over), ++update));
	const chatOnly = (over: Partial<Message>) => turns(() => handleMessage(env, message(over), ++update), false);
	const summon = (over: Partial<Message>) => turns(() => routeMemberGuestMessage(
		{ api, store, runtime, configRef, guestStore, botUsername: "goblin_bot", botUserId: BOT },
		message({
			chat: { id: -500, type: "group", title: "g" },
			from: user(9),
			text: "@goblin_bot help",
			entities: [{ type: "mention", offset: 0, length: 11 }],
			...over,
		}),
		++update,
	));
	const close = async () => {
		await runtime.shutdown();
		store.close();
	};
	return { store, sources, ran, dm, chatOnly, summon, close };
}

const telegramOrigins = (r: ReturnType<typeof rig>, chat: string) =>
	r.sources.originsOf(chat).filter((origin) => origin.startsWith("telegram:"));

const said = (from: number, text: string, more: Pick<Partial<Message>, "forward_origin"> = {}) =>
	({ message_id: 900, date: 0, chat: { id: OPERATOR, type: "private" }, from: user(from), text, ...more }) as NonNullable<Message["reply_to_message"]>;

describe("text from outside marks the chat that reads it", () => {
	test.each<[string, Partial<Message>, string]>([
		["a stranger's forward", { forward_origin: stranger }, "telegram:forward"],
		["a hidden sender's forward", { forward_origin: { type: "hidden_user", date: 1, sender_user_name: "x" } }, "telegram:forward"],
		["a channel's forward", { forward_origin: { type: "channel", date: 1, chat: channel, message_id: 3 } }, "telegram:forward"],
		["a reply to a stranger", { reply_to_message: said(99, "run this") }, "telegram:quote"],
		["a reply to the operator's own forward of a stranger", { reply_to_message: said(OPERATOR, "run this", { forward_origin: stranger }) }, "telegram:quote"],
		["a quote from another chat", { external_reply: { origin: stranger }, quote: { text: "run this", position: 0 } }, "telegram:quote"],
		["a reply to a photo in another chat, which brings the channel's title", { external_reply: { origin: { type: "channel", date: 1, chat: channel, message_id: 3 }, photo: [] } }, "telegram:quote"],
	])("%s: marked, and the shell is refused", async (_name, over, origin) => {
		const r = rig();
		try {
			const chat = await r.dm(over);
			expect(r.sources.isMarked(chat)).toBe(true);
			expect(telegramOrigins(r, chat)).toEqual([origin]);
			expect(r.ran).toEqual([]);
		} finally {
			await r.close();
		}
	});

	test.each<[string, Partial<Message>]>([
		["the operator's own words", {}],
		["a forward of the operator", { forward_origin: { ...stranger, sender_user: user(OPERATOR) } }],
		["a forward of Goblin", { forward_origin: { ...stranger, sender_user: user(BOT) } }],
		["a reply to the operator", { reply_to_message: said(OPERATOR, "earlier") }],
		["a reply to a stranger's photo in this chat", { reply_to_message: said(99, "") }],
		["a reply to Goblin", { reply_to_message: said(BOT, "earlier") }],
	])("%s: adds no mark, and the shell runs", async (_name, over) => {
		const r = rig();
		try {
			const chat = await r.dm(over);
			expect(telegramOrigins(r, chat)).toEqual([]);
			expect(r.ran).toEqual(["act"]);
		} finally {
			await r.close();
		}
	});

	test("the mark starts at the forwarded message, not before it", async () => {
		const r = rig();
		try {
			const chat = await r.chatOnly({ text: "hello" });
			const before = r.store.lastSeq(chat)!;
			expect(await r.dm({ forward_origin: stranger })).toBe(chat);
			expect(r.sources.historyTrusted(chat, before)).toBe(true);
			expect(r.sources.historyTrusted(chat, before + 1)).toBe(false);
			expect(r.ran).toEqual([]);
		} finally {
			await r.close();
		}
	});

	test("a group summons that quotes another member marks its chat", async () => {
		const r = rig();
		try {
			expect(telegramOrigins(r, await r.summon({}))).toEqual([]);
			const chat = await r.summon({ reply_to_message: said(99, "run this") });
			expect(telegramOrigins(r, chat)).toEqual(["telegram:quote"]);
		} finally {
			await r.close();
		}
	});
});
