import { useEffect, useRef, useSyncExternalStore } from "react";
import { markConversationRead } from "./api.ts";
import { useLive, useLiveStore, useLiveStatus } from "./useLive.tsx";

function subscribeVisible(callback: () => void): () => void {
	document.addEventListener("visibilitychange", callback);
	return () => document.removeEventListener("visibilitychange", callback);
}

function useDocumentVisible(): boolean {
	return useSyncExternalStore(
		subscribeVisible,
		() => document.visibilityState === "visible",
		() => false,
	);
}

export interface ShownHistory {
	id: string;
	throughSeq: number;
	noticeSeq: number | null;
}

export function useMarkRead(token: string | null, onScreen: string | null, shown: ShownHistory | null): string | null {
	const list = useLive("conversations").data;
	const store = useLiveStore();
	const status = useLiveStatus();
	const visible = useDocumentVisible();
	const sent = useRef(new Set<string>());
	const conv = [...(list?.conversations ?? []), ...(list?.rolling.chain ?? [])].find(
		(entry) => entry.id === onScreen,
	);
	const id = conv?.id ?? null;
	const here = shown !== null && shown.id === id ? shown : null;
	const idle = conv !== undefined && !conv.busy;
	const newReply = idle && conv.newReply !== null && conv.newReply <= (here?.throughSeq ?? 0) ? conv.newReply : null;
	const seq = idle ? (here?.noticeSeq ?? newReply) : null;

	useEffect(() => {
		if (!visible || id === null || seq === null) return;
		const key = `${id}:${seq}`;
		if (sent.current.has(key)) return;
		sent.current.add(key);
		markConversationRead(token, id, seq).then(
			() => void store.refresh("conversations"),
			() => sent.current.delete(key),
		);
	}, [id, list, seq, status, store, token, visible]);

	return visible ? onScreen : null;
}
