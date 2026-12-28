import { useEffect } from "react";
import { useLive } from "./useLive.tsx";

const PREFIX = "goblin.ask-answer.v1:";

export function loadAskAnswer(id: number): string {
	try {
		return localStorage.getItem(`${PREFIX}${id}`) ?? "";
	} catch (error) {
		console.warn("Couldn't read a typed answer", error);
		return "";
	}
}

export function saveAskAnswer(id: number, answer: string): void {
	try {
		if (answer.trim() === "") localStorage.removeItem(`${PREFIX}${id}`);
		else localStorage.setItem(`${PREFIX}${id}`, answer);
	} catch (error) {
		console.warn("Couldn't store a typed answer", error);
	}
}

export function useClearClosedAnswers(): void {
	const { data, error } = useLive("attention");
	useEffect(() => {
		if (data === null || error !== null) return;
		const open = new Set(data.items.map((item) => item.id));
		try {
			for (const key of Object.keys(localStorage))
				if (key.startsWith(PREFIX) && !open.has(`ask:${key.slice(PREFIX.length)}`)) localStorage.removeItem(key);
		} catch (failure) {
			console.warn("Couldn't clear typed answers of closed questions", failure);
		}
	}, [data, error]);
}
