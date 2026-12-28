import type { Message, MessageOrigin } from "grammy/types";
import { messageText } from "./rich-text.ts";

type IsOurs = (userId: number) => boolean;

function originOutside(origin: MessageOrigin, isOurs: IsOurs): boolean {
	return origin.type !== "user" || !isOurs(origin.sender_user.id);
}

function authorOutside(msg: Message, isOurs: IsOurs): boolean {
	if (msg.forward_origin !== undefined) return originOutside(msg.forward_origin, isOurs);
	return msg.sender_chat !== undefined || msg.from === undefined || !isOurs(msg.from.id);
}

export function outsideTextOrigins(
	msg: Message,
	quotedReply: Message | undefined,
	operators: readonly number[],
	botUserId: number,
): string[] {
	const isOurs: IsOurs = (id) => id === botUserId || operators.includes(id);
	const forwarded = msg.forward_origin !== undefined && originOutside(msg.forward_origin, isOurs);
	const quoted = quotedReply !== undefined
		? (msg.quote?.text ?? messageText(quotedReply)) !== "" && authorOutside(quotedReply, isOurs)
		: msg.external_reply !== undefined && originOutside(msg.external_reply.origin, isOurs);
	return [...(forwarded ? ["telegram:forward"] : []), ...(quoted ? ["telegram:quote"] : [])];
}
