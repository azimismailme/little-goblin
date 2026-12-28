import { afterEach, describe, expect, test } from "bun:test";
import { makeAsks } from "./asks.ts";
import { wireDelivery } from "./boot/delivery.ts";
import { appAddress, parseAddress } from "./conversation-address.ts";
import { openStore } from "./conversation.ts";
import type { ConversationAddress } from "./conversation-address.ts";
import { delegationWake } from "./delegation-lifecycle.ts";
import type { Message } from "./message.ts";
import type { Runtime } from "./runtime.ts";
import { SELF_WAKE_LIMIT } from "./self-wakes.ts";
import { HeadlessSink, tmpDb } from "./testkit.ts";
import { openTurnJournal } from "./turn-journal.ts";
import { openWakeStore } from "./wake-store.ts";
import { makeWatchObserver } from "./watch-observer.ts";
import { makeWatches } from "./watches.ts";

const ROLL = {
	model: "zai/m",
	thinking: "medium",
	providers: { zai: { kind: "openai-compatible", baseUrl: "https://example.com", auth: "zai" } },
} as never;

const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

function rig(address: ConversationAddress = appAddress("loop"), path = tmpDb()) {
	const store = openStore(path);
	const conv = store.resolve(address, "/w");
	const wakes = openWakeStore(store.db);
	const asks = makeAsks(store.db, () => new Date());
	let now = Date.parse("2026-12-27T10:00:00Z");
	const watches = makeWatches(store.db, () => new Date(now));
	const admitted = new Set<string>();
	const turns: string[] = [];
	let onTurn: (text: string) => void = () => {};
	const begin = (message: Message) => {
		const text = message.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
		turns.push(text);
		onTurn(text);
		return true;
	};
	const runtime = {
		accepting: () => true,
		markOutside: () => {},
		emitConversationHistory: () => {},
		isAdmitted: (id: string, _message: string, seq?: number) => admitted.has(`${id}#${seq}`),
		submitPersisted: (to: { id: string }, message: Message, _sink: unknown, seq: number) => {
			admitted.add(`${to.id}#${seq}`);
			return begin(message);
		},
		submit: (to: { id: string }, message: Message) => {
			store.append(to.id, [message]);
			return begin(message);
		},
	} as unknown as Runtime;
	const pushed: string[] = [];
	const delivery = wireDelivery({
		store,
		runtime,
		journal: openTurnJournal(store.db),
		wakes,
		configRef: { current: { operators: [], telegram: {} } } as never,
		auth: {} as never,
		push: {
			notifyDone: async () => false,
			notifyNotice: async (_id: string, notice: { body: string }) => void pushed.push(notice.body),
		} as never,
		asks,
		gate: null,
		programs: {} as never,
	});
	const stop = delivery.dispatcher.start();
	const observer = makeWatchObserver({
		watches,
		wakes,
		pump: () => delivery.dispatcher.pump(),
		showThread: async () => null,
		readPr: () => Promise.reject(new Error("unused")),
		now: () => new Date(now),
		chatFor: (id) => id,
		noticeChat: (id) => id,
		notice: () => {},
	});
	let open = true;
	const close = () => {
		if (!open) return;
		open = false;
		stop();
		store.close();
	};
	closers.push(close);
	const follow = () => {
		watches.add({
			conversationId: conv.id,
			target: { kind: "time", at: new Date(now + 60_000).toISOString() },
			reason: "look again",
			baseline: { at: "" },
		});
	};
	return {
		store, conv, asks, watches, delivery, turns, pushed, follow, close, path,
		onTurn: (fn: (text: string) => void) => { onTurn = fn; },
		minutes: async (n: number) => {
			for (let i = 0; i < n; i++) {
				now += 60_000;
				await observer.observe();
			}
		},
		say: (text: string, goblinOrigin?: string, into = conv.id) => {
			store.append(into, [{
				id: crypto.randomUUID(),
				role: "user",
				parts: [{ type: "text", text }],
				...(goblinOrigin === undefined ? {} : { metadata: { goblinOrigin } }),
			}]);
			delivery.dispatcher.pump();
		},
		develop: (key: string, kind: string) =>
			delivery.dispatcher.record({ sourceKey: key, conversationId: conv.id, kind, text: key, facts: {}, origin: "test" }),
		notices: () => store.history(conv.id).filter((m) => m.role === "system").length,
	};
}

describe("a chat that wakes itself", () => {
	test("stops at the limit, asks once, and goes on after the operator writes", async () => {
		const r = rig();
		r.onTurn(() => r.follow());
		r.follow();
		await r.minutes(SELF_WAKE_LIMIT + 20);
		expect(r.turns).toHaveLength(SELF_WAKE_LIMIT);
		expect(r.asks.listOpen(r.conv.id).map((a) => a.question)).toEqual([
			expect.stringContaining(`started ${SELF_WAKE_LIMIT} turns by itself`),
		]);
		expect(r.notices()).toBe(1);
		expect(r.pushed).toEqual(["Goblin asks if it may continue"]);

		r.say("yes");
		expect(r.turns).toHaveLength(SELF_WAKE_LIMIT + 1);
		expect(r.asks.listOpen(r.conv.id)).toEqual([]);
		await r.minutes(SELF_WAKE_LIMIT + 20);
		expect(r.turns).toHaveLength(2 * SELF_WAKE_LIMIT);
		expect(r.notices()).toBe(2);
	});

	test("an operator message on the way starts the count again", async () => {
		const r = rig();
		r.onTurn(() => r.follow());
		r.follow();
		await r.minutes(SELF_WAKE_LIMIT - 1);
		r.say("how is it going?");
		await r.minutes(SELF_WAKE_LIMIT - 1);
		expect(r.turns).toHaveLength(2 * SELF_WAKE_LIMIT - 2);
		expect(r.notices()).toBe(0);
	});

	test("subagent results count, a scheduled run neither counts nor resets, and an operator action still wakes", () => {
		const r = rig();
		for (let i = 0; i < SELF_WAKE_LIMIT; i++) {
			r.develop(`child-${i}`, "agent");
			if (i % 10 === 0) r.say("run the digest", "program");
		}
		expect(r.turns).toHaveLength(SELF_WAKE_LIMIT);
		r.say("run the digest", "program");
		r.develop("child-late", "agent");
		expect(r.turns).toHaveLength(SELF_WAKE_LIMIT);
		r.develop("desktop-returned", "desktop");
		expect(r.turns.at(-1)).toContain("desktop-returned");
	});

	test("the pause survives a restart and does not ask again", async () => {
		const r = rig();
		for (let i = 0; i <= SELF_WAKE_LIMIT; i++) r.develop(`child-${i}`, "agent");
		expect(r.turns).toHaveLength(SELF_WAKE_LIMIT);
		r.close();
		const again = rig(appAddress("loop"), r.path);
		expect(again.turns).not.toContain(`child-${SELF_WAKE_LIMIT}`);
		expect(again.asks.listOpen(again.conv.id)).toHaveLength(1);
		again.say("go on");
		expect(again.turns).toContain(`child-${SELF_WAKE_LIMIT}`);
	});

	test("the pause follows the main chat into a new conversation", () => {
		const path = tmpDb();
		const seeded = openStore(path);
		const main = seeded.rollApp(ROLL);
		seeded.close();
		const parsed = parseAddress(main.id);
		if (parsed?.kind !== "app") throw new Error("main chat is not an app chat");
		const r = rig(parsed, path);
		expect(r.conv.id).toBe(main.id);
		for (let i = 0; i <= SELF_WAKE_LIMIT; i++) r.develop(`child-${i}`, "agent");
		const next = r.store.rollApp(ROLL);
		r.delivery.dispatcher.pump();
		r.delivery.dispatcher.record({ sourceKey: "later", conversationId: next.id, kind: "agent", text: "later", facts: {}, origin: "test" });
		expect(r.turns).toHaveLength(SELF_WAKE_LIMIT);
		expect(r.asks.listOpen(next.id)).toHaveLength(1);
		expect(r.pushed).toHaveLength(1);

		r.say("go on", undefined, next.id);
		expect(r.turns).toHaveLength(SELF_WAKE_LIMIT + 2);
		expect(r.turns.filter((t) => t.includes(`child-${SELF_WAKE_LIMIT}`))).toHaveLength(1);
		expect(r.asks.listOpen(next.id)).toEqual([]);
		for (let i = 0; i < SELF_WAKE_LIMIT; i++) r.develop(`more-${i}`, "agent");
		expect(r.turns).toHaveLength(2 * SELF_WAKE_LIMIT);
		expect(r.asks.listOpen(next.id)).toHaveLength(1);
	});

	test("a result held in a Telegram chat lands after the operator writes in its next conversation", () => {
		const r = rig({ kind: "dm", chatId: 1 });
		r.delivery.wakeDeps.delivery = () => new HeadlessSink();
		for (let i = 0; i <= SELF_WAKE_LIMIT; i++) r.develop(`child-${i}`, "agent");
		const other = r.store.resolve({ kind: "dm", chatId: 12 }, "/w");
		r.say("someone else's chat", undefined, other.id);
		expect(r.turns).toHaveLength(SELF_WAKE_LIMIT);
		const next = r.store.rollDm(1, "/w");
		r.say("go on", undefined, next.id);
		expect(r.turns).toHaveLength(SELF_WAKE_LIMIT + 1);
		expect(r.asks.listOpen(r.conv.id)).toEqual([]);
	});

	test("a watch loop left in an older Telegram conversation still stops at the limit", async () => {
		const r = rig({ kind: "dm", chatId: 1 });
		r.delivery.wakeDeps.delivery = () => new HeadlessSink();
		r.onTurn(() => r.follow());
		r.follow();
		await r.minutes(3);
		const next = r.store.rollDm(1, "/w");
		r.say("hello", undefined, next.id);
		await r.minutes(SELF_WAKE_LIMIT + 20);
		expect(r.turns).toHaveLength(3 + SELF_WAKE_LIMIT);
		expect(r.asks.listOpen(r.conv.id)).toHaveLength(1);
	});

	test("a Telegram chat gets the question as a message", () => {
		const r = rig({ kind: "dm", chatId: 1 });
		const sent: string[] = [];
		r.delivery.wakeDeps.delivery = () => {
			return {
				delivery: "headless" as const,
				onTextDelta: (delta: string) => void sent.push(delta),
				onReasoningDelta: () => {},
				onToolCall: () => {},
				onDone: () => {},
			};
		};
		for (let i = 0; i <= SELF_WAKE_LIMIT; i++) r.develop(`child-${i}`, "agent");
		expect(r.turns).toHaveLength(SELF_WAKE_LIMIT);
		expect(sent).toEqual([expect.stringContaining("May it continue?")]);
	});

	test("a delegation result waits at the limit and lands after the operator writes", () => {
		const r = rig();
		const wake = delegationWake(r.delivery.wakeDeps);
		for (let i = 0; i < SELF_WAKE_LIMIT; i++) {
			expect(wake.wakeApp(r.conv.id, `result ${i}`, "delegation", true)).toBe(true);
		}
		expect(wake.wakeApp(r.conv.id, "one more", "delegation", true)).toBe("held");
		expect(wake.wakeApp(r.conv.id, "the operator stopped it", "delegation")).toBe(true);
		r.say("continue");
		expect(wake.wakeApp(r.conv.id, "one more", "delegation", true)).toBe(true);
	});
});
