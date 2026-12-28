import { makeAsks } from "./asks.ts";
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { wireDelivery } from "./boot/delivery.ts";
import { appAddress } from "./conversation-address.ts";
import { openStore } from "./conversation.ts";
import { paths } from "./home-layout.ts";
import type { MailHit } from "./mail.ts";
import { openPrograms } from "./programs.ts";
import { Runtime, userMessage } from "./runtime.ts";
import { fireMail, fireWebhook } from "./scheduler.ts";
import { openSources } from "./sources.ts";
import { deferred, HeadlessSink, tmpDb, useHome, waitUntil } from "./testkit.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import { appendInterruptedProgress } from "./turn/unlanded-progress.ts";
import { openTurnJournal } from "./turn-journal.ts";
import { openWakeStore } from "./wake-store.ts";

const HIT: MailHit = { id: "m1", threadId: "t", from: "a@x.com", subject: "hello", date: "today", snippet: "hi" };

function boot(dbPath: string, answer?: string) {
	const store = openStore(dbPath);
	const conv = store.resolve(appAddress("inbox"), "/w");
	const sources = openSources(store.db);
	const programs = openPrograms(dbPath);
	const journal = openTurnJournal(store.db, {
		onInterrupted: (run, calls) => appendInterruptedProgress(store, run, calls),
	});
	const model = sdkScript();
	if (answer !== undefined) model.script({ kind: "reply", parts: [{ type: "text", text: answer }] });
	const runtime = new Runtime({
		store, sources, engines: model.engines, turnJournal: journal, buildStep: () => model.step(),
	});
	const wakes = openWakeStore(store.db);
	const delivery = wireDelivery({
		store, runtime, journal, wakes, programs, sources,
		configRef: { current: { operators: [], telegram: {} } } as never,
		auth: {} as never,
		push: { notifyDone: async () => false } as never,
		asks: makeAsks(store.db, () => new Date()),
		gate: null,
	});
	runtime.mount({ makeTools: () => ({}), runOwnership: delivery.dispatcher.hooks });
	const states = () => store.db.query<{ state: string }, []>("SELECT state FROM wake_deliveries ORDER BY wake_id").all().map((r) => r.state);
	const fires = (id = conv.id) => store.history(id).filter((m) => m.role === "user" && JSON.stringify(m.parts).includes("[program: "));
	return { store, conv, sources, programs, model, runtime, wakes, delivery, states, fires };
}

type Process = ReturnType<typeof boot>;

function program(p: Process, address: { target: string } | { chatId: number; threadId: number | null } = { target: p.conv.id }) {
	const made = p.programs.create({ name: "triage", mailFilter: "from:a", hookHash: "h", charter: "sort it", address }, new Date());
	p.programs.setMailHistory(made.id, "100", made.mailRevision);
	return p.programs.get(made.id)!;
}

async function busy(p: Process, conv = p.conv) {
	const entered = deferred<void>();
	const gate = deferred<void>();
	p.model.script({ kind: "hold", parts: [{ type: "text", text: "working" }], gate: gate.promise, entered: () => entered.resolve() });
	p.runtime.submit(conv, userMessage([{ type: "text", text: "hold this turn" }]), new HeadlessSink());
	await entered.promise;
	return () => gate.resolve();
}

async function end(p: Process, release: () => void) {
	const down = p.runtime.shutdown();
	release();
	await down;
}

async function fire(p: Process, made: ReturnType<typeof program>, trigger: "mail" | "webhook") {
	if (trigger === "webhook") expect(fireWebhook(p.delivery.firingDeps, made, "ping", new Date())).toBe(true);
	else {
		await fireMail(p.delivery.firingDeps, made, [HIT], "120", new Date());
		expect(p.programs.get(made.id)?.mailHistoryId).toBe("120");
	}
}

function setup() {
	const home = useHome("goblin-event-restart-");
	mkdirSync(paths.workspace(), { recursive: true });
	return { home, dbPath: tmpDb("goblin-event-restart-") };
}

for (const trigger of ["mail", "webhook"] as const) {
	for (const ending of ["shutdown", "kill"] as const) {
		test(`a ${trigger} event waiting behind a busy turn runs once after a ${ending}`, async () => {
			const { dbPath } = setup();
			const before = boot(dbPath);
			const release = await busy(before);
			await fire(before, program(before), trigger);
			if (ending === "shutdown") await end(before, release);

			const after = boot(dbPath, "sorted");
			let stop = after.delivery.dispatcher.start();
			await waitUntil(() => after.model.calls() === 1 && !after.runtime.busy(after.conv.id), "the event ran");
			after.delivery.dispatcher.pump();
			expect(after.fires()).toHaveLength(1);
			expect(after.states()).toEqual(["settled"]);
			expect(after.sources.originsOf(after.conv.id)).toContain(trigger);
			expect(after.sources.originsOf(after.conv.id)).not.toContain("wake");
			stop();
			await end(after, () => {});

			const third = boot(dbPath, "must not run");
			stop = third.delivery.dispatcher.start();
			expect(third.runtime.busy(third.conv.id)).toBe(false);
			expect(third.model.calls()).toBe(0);
			stop();
			await end(third, () => {});
			if (ending === "kill") await end(before, release);
			for (const p of [before, after, third]) p.store.close();
		});
	}
}

test("an event that ran before the restart does not run again", async () => {
	const { dbPath } = setup();
	const before = boot(dbPath, "sorted");
	await fire(before, program(before), "mail");
	await waitUntil(() => !before.runtime.busy(before.conv.id), "the event ran");
	await end(before, () => {});
	const after = boot(dbPath, "must not run");
	const stop = after.delivery.dispatcher.start();
	expect(after.runtime.busy(after.conv.id)).toBe(false);
	expect(after.states()).toEqual(["settled"]);
	stop();
	await end(after, () => {});
	for (const p of [before, after]) p.store.close();
});

test("a mail read again because its checkpoint was lost does not run twice", async () => {
	const { dbPath } = setup();
	const before = boot(dbPath);
	const release = await busy(before);
	const made = program(before);
	await fire(before, made, "mail");
	before.programs.setMailHistory(made.id, "100", made.mailRevision);

	const after = boot(dbPath, "sorted");
	await fire(after, after.programs.get(made.id)!, "mail");
	const stop = after.delivery.dispatcher.start();
	await waitUntil(() => after.model.calls() === 1 && !after.runtime.busy(after.conv.id), "the event ran");
	expect(after.fires()).toHaveLength(1);
	stop();
	await end(after, () => {});
	await end(before, release);
	for (const p of [before, after]) p.store.close();
});

test.each(["before", "after"] as const)("an event of a program paused %s the restart stays out, with one line", async (when) => {
	const { dbPath } = setup();
	const before = boot(dbPath);
	const release = await busy(before);
	const made = program(before);
	await fire(before, made, "mail");
	const pause = (p: Process) => p.programs.update(made.id, { enabled: false });
	if (when === "before") {
		pause(before);
		release();
		await waitUntil(() => !before.runtime.busy(before.conv.id), "lane drains");
		before.programs.update(made.id, { enabled: true });
	}

	const after = boot(dbPath, "must not run");
	if (when === "after") pause(after);
	const stop = after.delivery.dispatcher.start();
	await waitUntil(() => !after.runtime.busy(after.conv.id), "lane drains");
	after.delivery.dispatcher.pump();
	after.delivery.dispatcher.pump();
	expect(after.model.calls()).toBe(0);
	expect(after.store.history(after.conv.id).filter((m) => JSON.stringify(m.parts).includes("Not run:"))).toHaveLength(1);
	expect(after.states()).toEqual(["failed"]);
	stop();
	await end(after, () => {});
	await end(before, release);
	for (const p of [before, after]) p.store.close();
});

test("an event the operator stopped does not come back", async () => {
	const { dbPath } = setup();
	const before = boot(dbPath);
	const release = await busy(before);
	await fire(before, program(before), "webhook");
	const stopped = before.runtime.stop(before.conv.id).settled;
	release();
	await stopped;
	await end(before, () => {});
	const after = boot(dbPath, "must not run");
	const stop = after.delivery.dispatcher.start();
	expect(after.runtime.busy(after.conv.id)).toBe(false);
	expect(after.states()).toEqual(["failed"]);
	stop();
	await end(after, () => {});
	for (const p of [before, after]) p.store.close();
});

test("a Telegram event waits for Telegram after the restart", async () => {
	const { dbPath } = setup();
	const before = boot(dbPath);
	const topic = before.store.resolve({ kind: "topic", chatId: -100, threadId: 7 }, paths.workspace());
	const sink = () => new HeadlessSink();
	before.delivery.wakeDeps.delivery = sink;
	const release = await busy(before, topic);
	await fire(before, program(before, { chatId: -100, threadId: 7 }), "mail");
	await end(before, release);

	const after = boot(dbPath, "sorted");
	const stop = after.delivery.dispatcher.start();
	expect(after.runtime.busy(topic.id)).toBe(false);
	after.delivery.wakeDeps.delivery = sink;
	after.delivery.dispatcher.pump();
	await waitUntil(() => after.model.calls() === 1 && !after.runtime.busy(topic.id), "the event ran");
	expect(after.fires(topic.id)).toHaveLength(1);
	expect(after.states()).toEqual(["settled"]);
	stop();
	await end(after, () => {});
	for (const p of [before, after]) p.store.close();
});

test("a waiting Telegram event runs after a message that came later, and the prompt sent for that message stays", async () => {
	const { dbPath } = setup();
	const before = boot(dbPath);
	const topic = before.store.resolve({ kind: "topic", chatId: -100, threadId: 7 }, paths.workspace());
	const sink = () => new HeadlessSink();
	before.delivery.wakeDeps.delivery = sink;
	const release = await busy(before, topic);
	await fire(before, program(before, { chatId: -100, threadId: 7 }), "mail");
	await end(before, release);

	const after = boot(dbPath, "hello back");
	const stop = after.delivery.dispatcher.start();
	after.runtime.submit(topic, userMessage([{ type: "text", text: "operator hello" }]), new HeadlessSink());
	await waitUntil(() => after.model.calls() === 1 && !after.runtime.busy(topic.id), "the operator's turn ran");
	after.model.script({ kind: "reply", parts: [{ type: "text", text: "sorted" }] });
	after.delivery.wakeDeps.delivery = sink;
	after.delivery.dispatcher.pump();
	await waitUntil(() => after.model.calls() === 2 && !after.runtime.busy(topic.id), "the event ran");
	after.delivery.dispatcher.pump();
	expect(after.fires(topic.id)).toHaveLength(1);
	expect(after.states()).toEqual(["settled"]);
	const [hello = "", event = ""] = after.model.requests();
	expect(hello).not.toContain("[program: ");
	expect(event.indexOf("operator hello")).toBeGreaterThan(-1);
	expect(event.indexOf("[program: ")).toBeGreaterThan(event.indexOf("hello back"));
	const order = after.store.history(topic.id).map((m) => JSON.stringify(m.parts));
	expect(order.findIndex((t) => t.includes("sorted"))).toBe(order.findIndex((t) => t.includes("[program: ")) + 1);
	stop();
	await end(after, () => {});
	for (const p of [before, after]) p.store.close();
});

test.each(["stays on", "is paused"] as const)("a waiting event stays out of another event's turn unless it joins it, when its program %s", async (state) => {
	const { dbPath } = setup();
	const before = boot(dbPath);
	const release = await busy(before);
	const [first, second] = [program(before), program(before)];
	expect(fireWebhook(before.delivery.firingDeps, first, "ping one", new Date())).toBe(true);
	expect(fireWebhook(before.delivery.firingDeps, second, "ping two", new Date())).toBe(true);

	const after = boot(dbPath, "sorted one");
	if (state === "is paused") after.programs.update(second.id, { enabled: false });
	const stop = after.delivery.dispatcher.start();
	await waitUntil(() => after.model.calls() === 1 && !after.runtime.busy(after.conv.id), "the events ran");
	after.delivery.dispatcher.pump();
	const [seen = ""] = after.model.requests();
	expect(seen.split("ping one")).toHaveLength(2);
	expect(seen.split("ping two")).toHaveLength(state === "is paused" ? 1 : 2);
	expect(after.states()).toEqual(["settled", state === "is paused" ? "failed" : "settled"]);
	stop();
	await end(after, () => {});
	await end(before, release);
	for (const p of [before, after]) p.store.close();
});

test("a mail read again after its Telegram chat rolled does not run twice", async () => {
	const { dbPath } = setup();
	const p = boot(dbPath, "sorted");
	p.delivery.wakeDeps.delivery = () => new HeadlessSink();
	const stop = p.delivery.dispatcher.start();
	const made = program(p, { chatId: 42, threadId: null });
	await fire(p, made, "mail");
	await waitUntil(() => p.model.calls() === 1 && p.states()[0] === "settled", "the event ran");
	p.store.db.run("UPDATE conversations SET created_at = '2020-01-01T00:00:00.000Z'");
	p.store.db.run("UPDATE events SET created_at = '2020-01-01T00:00:00.000Z'");
	p.programs.setMailHistory(made.id, "100", p.programs.get(made.id)!.mailRevision);
	const chats = p.store.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM conversations");
	const had = chats.get()!.n;
	await fire(p, p.programs.get(made.id)!, "mail");
	expect(chats.get()!.n).toBe(had + 1);
	expect(p.model.calls()).toBe(1);
	expect(p.states()).toEqual(["settled"]);
	stop();
	await end(p, () => {});
	p.store.close();
});
