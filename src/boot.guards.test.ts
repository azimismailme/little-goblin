import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openActionRequests } from "./action-requests.ts";
import { ensureAgentChildrenSchema } from "./agent-children.ts";
import { makeBrowserSignins } from "./browser-signins.ts";
import { appAddress } from "./conversation-address.ts";
import type { Conversation } from "./conversation-read.ts";
import { openStore } from "./conversation.ts";
import type { ConversationStore } from "./conversation.ts";
import { containerNameForDesktop } from "./desktops.ts";
import { LEASE_TTL_MS, openDesktops } from "./desktops-store.ts";
import { setLogFile } from "./log.ts";
import { openPrograms } from "./programs.ts";
import { openSources } from "./sources.ts";
import { makeTaskPass } from "./task-pass.ts";
import { fakeModel } from "./test-helpers/boot-model.ts";
import { bootChild, fakeTelegram } from "./test-helpers/boot.ts";
import type { BootChild } from "./test-helpers/boot.ts";
import { tmpDir, waitUntil } from "./testkit.ts";
import { within } from "./timing.ts";
import { openTurnJournal } from "./turn-journal.ts";

setLogFile(null);

const T = 45_000;
const TOOL_ANSWERED = '"role":"tool"';
const MODEL = { model: "fixture/test", thinking: "medium" } as const;

function databasePath(home: string): string {
	mkdirSync(join(home, "state"), { recursive: true });
	return join(home, "state", "goblin.sqlite");
}

function seedStore(home: string, seed: (store: ConversationStore, dbPath: string) => void): void {
	const dbPath = databasePath(home);
	const store = openStore(dbPath);
	try {
		seed(store, dbPath);
	} finally {
		store.close();
	}
}

function appChat(store: ConversationStore, home: string, id: string): Conversation {
	return store.resolve(appAddress(id), join(home, "workspace"), MODEL);
}

function rows(child: BootChild, sql: string): unknown[] {
	const db = new Database(join(child.home, "state", "goblin.sqlite"), { readonly: true });
	try {
		return db.query(sql).all();
	} finally {
		db.close();
	}
}

async function say(child: BootChild, conversationId: string, text: string): Promise<void> {
	const sent = await child.http("/api/app/chat", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			conversationId,
			message: { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] },
		}),
	});
	expect(sent.status).toBe(202);
}

test("a configured app token locks the app API of the running process", async () => {
	const child = bootChild({
		baseDir: tmpDir(),
		telegram: { enabled: false },
		config: { appToken: "app" },
		auth: { app: "made up app words" },
	});
	try {
		await child.waitLog("http listening");
		const read = async (authorization?: string) =>
			(await child.http("/api/app/conversations", authorization === undefined ? {} : { headers: { authorization } })).status;
		expect(await read()).toBe(401);
		expect(await read("Bearer other made up words")).toBe(401);
		expect(await read("Bearer made up app words")).toBe(200);
	} finally {
		await child.stop();
	}
}, T);

test("an allowed Telegram guest's turn offers the model only the guest tools", async () => {
	const model = fakeModel();
	const tg = fakeTelegram({
		getMe: "ok",
		getUpdates: "hold",
		updates: [{
			update_id: 1,
			message: {
				message_id: 1,
				date: Math.floor(Date.now() / 1000),
				chat: { id: 77, type: "private", first_name: "Guest" },
				from: { id: 77, is_bot: false, first_name: "Guest" },
				text: "hello",
			},
		}],
	});
	const child = bootChild({
		baseDir: tmpDir(),
		telegram: { enabled: true, apiRoot: tg.apiRoot },
		config: { allowedUsers: [77], guest: {}, search: { kind: "ddg" } },
		modelUrl: model.url,
	});
	try {
		await child.waitLog("long polling started");
		await model.waitTurns(1);
		expect(model.turns[0]?.tools).toEqual(["search"]);
	} finally {
		tg.stop();
		await child.stop();
		await model.stop();
	}
}, T);

test("without a Rule of Two setting, a chat that read outside content must ask before it acts", async () => {
	const chat = "app/marked";
	const model = fakeModel((messages) =>
		messages.includes(TOOL_ANSWERED) ? { text: "done" } : { tool: "note", args: { action: "create", title: "Guarded", body: "written without approval" } });
	const child = bootChild({
		baseDir: tmpDir(),
		telegram: { enabled: false },
		modelUrl: model.url,
		seed: (home) => seedStore(home, (store) => {
			openSources(store.db).markConversation(appChat(store, home, "marked").id, ["fetch"]);
		}),
	});
	try {
		await child.waitLog("http listening");
		await say(child, chat, "make the note");
		await child.waitLog("app conversation turn finish");
		expect(rows(child, "SELECT conversation_id, tool, state FROM action_requests")).toEqual([
			{ conversation_id: chat, tool: "note", state: "pending" },
		]);
		expect(rows(child, "SELECT title FROM notes")).toEqual([]);
	} finally {
		await child.stop();
		await model.stop();
	}
}, T);

function fakePodman(dir: string, desktop: string): { bin: string; calls(): string[] } {
	const bin = join(dir, "bin");
	const calls = join(dir, "podman-calls.log");
	mkdirSync(bin, { recursive: true });
	writeFileSync(calls, "");
	const inspect = JSON.stringify([{
		Config: { Image: "fixture", Labels: { "goblin.desktop": "1", "goblin.desktop.name": desktop } },
		State: { Status: "running", Running: true, StartedAt: "2026-01-01T00:00:00Z" },
		NetworkSettings: { Networks: {} },
	}]);
	const script = join(bin, "podman");
	writeFileSync(script, `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
[ "$1" = inspect ] && printf '%s' '${inspect}' && exit 0
exit 1
`);
	chmodSync(script, 0o755);
	return { bin, calls: () => readFileSync(calls, "utf8").split("\n").filter((line) => line !== "") };
}

test("a desktop with a saved sign-in session is cleared when its task ends and refused to another task", async () => {
	const desktop = "desk-1";
	const container = containerNameForDesktop(desktop);
	const dir = tmpDir();
	const podman = fakePodman(dir, desktop);
	const model = fakeModel((messages) =>
		messages.includes("claim the desktop") && !messages.includes(TOOL_ANSWERED)
			? { tool: "desktop", args: { action: "claim", name: desktop } }
			: { text: "ok" });
	const child = bootChild({
		baseDir: dir,
		telegram: { enabled: false },
		config: { desktops: {}, ruleOfTwo: { enforce: false } },
		modelUrl: model.url,
		env: { PATH: `${podman.bin}:${process.env.PATH ?? ""}` },
		seed: (home) => seedStore(home, (store, dbPath) => {
			const task = seedRunningChild(store, appChat(store, home, "parent"), desktop);
			const now = Date.now();
			const desktops = openDesktops(dbPath);
			desktops.put({
				name: desktop,
				container,
				image: "fixture",
				network: false,
				reserved: false,
				leaseKind: "conversation",
				leaseId: task,
				leaseExpiresAt: now + LEASE_TTL_MS,
				lastObsId: null,
				lastObsUsed: false,
				lastObsHash: null,
				lastActSig: null,
				lastActFrameHash: null,
				bootGen: null,
				shotSeq: 0,
				createdAt: now - 60_000,
				lastUsedAt: now,
			});
			desktops.close();
			makeBrowserSignins({
				store,
				children: { get: () => null },
				desktops: { get: () => null },
				pass: makeTaskPass(join(home, "state")),
				shareId: () => undefined,
				now: () => new Date(now),
			});
			store.db.run(
				`INSERT INTO browser_signin_holds (desktop, child_conversation_id, target_id, loader_id, origins_json, created_at)
				 VALUES (?, ?, 'target-1', 'loader-1', '["https://accounts.example.test"]', ?)`,
				[desktop, task, new Date(now).toISOString()],
			);
		}),
	});
	try {
		await child.waitLog("http listening");
		await child.waitLog("desktop lease released");
		const reached = () => podman.calls().filter((call) => call.startsWith("exec") && call.includes(container)).length;
		expect(reached()).toBe(1);
		const created = await child.http("/api/app/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "other" }),
		});
		expect(created.status).toBe(201);
		await say(child, "app/other", "claim the desktop");
		const answer = () => model.turns.find((turn) =>
			turn.messages.includes("claim the desktop") && turn.messages.includes(TOOL_ANSWERED));
		await waitUntil(() => answer() !== undefined, "the model reads the claim result", 15_000);
		expect(answer()?.messages).toContain("still holds a sign-in session from another task");
		expect(rows(child, "SELECT lease_kind, lease_id FROM desktops")).toEqual([{ lease_kind: null, lease_id: null }]);
	} finally {
		await child.stop();
		await model.stop();
	}
}, T);

function seedRunningChild(store: ConversationStore, parent: Conversation, desktop: string | null): string {
	const now = new Date().toISOString();
	ensureAgentChildrenSchema(store.db);
	const child = store.resolveAgentChild(parent, "computer", "look at the page", MODEL, now);
	store.db.run(
		`INSERT INTO agent_children (conversation_id, parent_conversation_id, type, status, task, tools_json, created_at, started_at, desktop)
		 VALUES (?, ?, 'computer', 'running', 'look at the page', '[]', ?, ?, ?)`,
		[child.id, parent.id, now, now, desktop],
	);
	return child.id;
}

test("a boot after a crash settles every kind of cut work, once", async () => {
	const model = fakeModel();
	const child = bootChild({
		baseDir: tmpDir(),
		telegram: { enabled: false },
		modelUrl: model.url,
		seed: (home) => seedStore(home, (store, dbPath) => {
			const requests = openActionRequests(store.db, () => new Date());
			const actions = appChat(store, home, "actions");
			for (const name of ["running", "approved"]) {
				const request = requests.file({
					conversationId: actions.id,
					runId: "run-actions",
					toolCallId: name,
					epoch: actions.epoch,
					tool: "write_file",
					args: { path: `${name}.txt`, content: "x" },
					target: null,
					origins: ["fetch"],
				});
				requests.claim(request.id, "app");
				if (name === "running") requests.start(request.id);
			}

			const cut = appChat(store, home, "cut");
			const [seq = 0] = store.append(cut.id, [
				{ id: "cut-input", role: "user", parts: [{ type: "text", text: "do the work" }] },
			]);
			const journal = openTurnJournal(store.db);
			journal.beginRun({
				runId: "run-cut",
				conversationId: cut.id,
				epoch: cut.epoch,
				anchorSeq: seq,
				steerMark: seq,
				convSnapshot: MODEL,
				toolNames: ["probe"],
				startedAt: new Date().toISOString(),
				ownedInputSeqs: [seq],
			});
			journal.noteToolInput("run-cut", "call-1", "probe", {});
			journal.noteToolDispatch("run-cut", "call-1", "probe", {});
			journal.noteToolResult("run-cut", "call-1", "finished before the crash");

			seedRunningChild(store, appChat(store, home, "parent"), null);

			const programs = openPrograms(dbPath);
			const program = programs.create({
				name: "yearly",
				charter: "say hi",
				cron: "0 0 1 1 *",
				address: { chatId: 42, threadId: null },
			});
			programs.runs.start(program.id, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
			programs.close();
		}),
	});
	const state = (booted: BootChild) => ({
		actions: rows(booted, "SELECT tool_call_id AS call, state FROM action_requests ORDER BY id"),
		notices: rows(booted, "SELECT data FROM events WHERE conversation_id = 'app/actions' AND data LIKE '%may or may not have run%'").length,
		progress: rows(booted, "SELECT data FROM events WHERE conversation_id = 'app/cut' AND data LIKE '%finished before the crash%'").length,
		rings: rows(booted, "SELECT run_id, rung_at IS NOT NULL AS rung FROM boot_rings"),
		programs: rows(booted, "SELECT status FROM program_runs"),
		children: rows(booted, "SELECT status, settlements FROM agent_children"),
		wakes: rows(booted, "SELECT data FROM events WHERE conversation_id = 'app/parent' AND data LIKE '%cut by a restart%'").length,
	});
	const settled = {
		actions: [{ call: "running", state: "uncertain" }, { call: "approved", state: "pending" }],
		notices: 1,
		progress: 1,
		rings: [{ run_id: "run-cut", rung: 1 }],
		programs: [{ status: "interrupted" }],
		children: [{ status: "failed", settlements: 1 }],
		wakes: 1,
	};
	try {
		await child.waitLog("http listening");
		await child.waitLog('"msg":"turn completed"');
		expect(await child.stop()).toBe(0);
		expect(state(child)).toEqual(settled);
		const again = bootChild({ baseDir: child.home, home: child.home, telegram: { enabled: false } });
		try {
			await again.waitLog("http listening");
		} finally {
			await again.stop();
		}
		expect(state(again)).toEqual(settled);
	} finally {
		await child.stop();
		await model.stop();
	}
}, T);

test("a second process on the same home refuses to start and leaves the first one serving", async () => {
	const first = bootChild({ baseDir: tmpDir(), telegram: { enabled: false } });
	let second: BootChild | null = null;
	try {
		await first.waitLog("http listening");
		second = bootChild({ baseDir: first.home, home: first.home, telegram: { enabled: false } });
		const exit = await within(second.exited, 10_000);
		expect(exit).toEqual({ kind: "settled", value: 1 });
		await second.stop();
		const output = second.lines().join("\n");
		expect(output).toContain("home lock refused");
		expect(output).not.toContain("http listening");
		expect((await first.http("/api/app/status")).status).toBe(200);
	} finally {
		await second?.stop();
		await first.stop();
	}
}, T);
