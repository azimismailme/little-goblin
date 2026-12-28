import type { Conversation } from "../conversation-read.ts";

export function chatNameInTelegram(conv: Pick<Conversation, "title" | "memoryExcluded"> | null): string | undefined {
	return conv?.memoryExcluded === true ? "a private chat" : (conv?.title ?? undefined);
}
