import type { Asks } from "./asks.ts";
import { noticeMessage } from "./app-approvals.ts";
import type { ConversationStore } from "./conversation.ts";
import { log } from "./log.ts";

export const SELF_WAKE_LIMIT = 100;

const SELF_KINDS: ReadonlySet<string> = new Set(["watch", "agent"]);

export function isSelfWake(kinds: readonly string[]): boolean {
	return kinds.length > 0 && kinds.every((kind) => SELF_KINDS.has(kind));
}

export function pauseQuestion(limit: number): string {
	return `This chat started ${limit} turns by itself since your last message, so it stopped. The next one waits. May it continue? Send any message here to let it go on, or tell it to stop.`;
}

interface ChatCount {
	count: number;
	counted_seq: number;
	ask_id: number | null;
}

export interface SelfWakes {
	take<T>(conversationId: string, wake: () => T): { woke: true; result: T } | { woke: false };
}

export function makeSelfWakes(deps: {
	store: ConversationStore;
	asks: Pick<Asks, "openRequired" | "close">;
	limit?: number;
	announce(conversationId: string, ask: { id: number; question: string }): void;
}): SelfWakes {
	const { store, asks } = deps;
	const { db } = store;
	const limit = deps.limit ?? SELF_WAKE_LIMIT;
	db.run(`
		CREATE TABLE IF NOT EXISTS self_wakes (
			conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
			count INTEGER NOT NULL,
			counted_seq INTEGER NOT NULL,
			ask_id INTEGER
		)
	`);
	const select = db.query<ChatCount, [string]>(
		"SELECT count, counted_seq, ask_id FROM self_wakes WHERE conversation_id = ?",
	);
	const save = db.query<null, [string, number, number, number | null]>(`
		INSERT INTO self_wakes (conversation_id, count, counted_seq, ask_id) VALUES (?1, ?2, ?3, ?4)
		ON CONFLICT(conversation_id) DO UPDATE SET count = ?2, counted_seq = ?3, ask_id = ?4
	`);
	const operatorSpoke = db.query<{ found: number }, [string, number]>(`
		SELECT 1 AS found FROM events
		WHERE conversation_id = ? AND seq > ? AND role = 'user'
		AND json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END, '$.message.metadata.goblinOrigin') IS NULL
		LIMIT 1
	`);

	function current(conversationId: string): ChatCount {
		const row = select.get(conversationId);
		if (row === null) return { count: 0, counted_seq: 0, ask_id: null };
		if (operatorSpoke.get(conversationId, row.counted_seq) === null) return row;
		if (row.ask_id !== null) {
			asks.close(row.ask_id, "tap");
			log.info("chat may wake itself again — the operator wrote", { conversation: conversationId, ask: row.ask_id });
		}
		return { count: 0, counted_seq: row.counted_seq, ask_id: null };
	}

	return {
		take<T>(conversationId: string, wake: () => T) {
			let asked: { id: number; question: string } | null = null;
			const outcome = db.transaction((): { woke: true; result: T } | { woke: false } => {
				const chat = current(conversationId);
				if (chat.count < limit) {
					const result = wake();
					save.run(conversationId, chat.count + 1, store.lastSeq(conversationId) ?? 0, null);
					return { woke: true, result };
				}
				if (chat.ask_id === null) {
					const question = pauseQuestion(limit);
					const ask = asks.openRequired({ conversationId, question });
					store.append(conversationId, [noticeMessage(question)]);
					save.run(conversationId, chat.count, chat.counted_seq, ask.id);
					asked = { id: ask.id, question };
					log.warn("chat stopped waking itself — asked the operator", {
						conversation: conversationId,
						selfWakes: chat.count,
						ask: ask.id,
					});
				}
				return { woke: false };
			})();
			if (asked !== null) {
				try {
					deps.announce(conversationId, asked);
				} catch (err) {
					log.error("self-wake question not announced", err, { conversation: conversationId });
				}
			}
			return outcome;
		},
	};
}
