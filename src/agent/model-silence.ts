import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";
import type { LanguageModel } from "ai";
import { log } from "../log.ts";
import { after } from "../timing.ts";

export const MODEL_SILENCE_MS = 10 * 60_000;

export class SilentModelError extends Error {
	constructor(limitMs: number) {
		const minutes = Math.round(limitMs / 60_000);
		super(
			`The model sent nothing for ${minutes} minutes, so I stopped this turn. Check what finished before you try again.`,
		);
		this.name = "SilentModelError";
	}
}

export interface SilenceLimit {
	heard(): void;
	wait<T>(pending: PromiseLike<T>, busy?: () => boolean): Promise<T>;
}

export function openSilenceLimit(limitMs = MODEL_SILENCE_MS): SilenceLimit {
	let left = limitMs;
	let waitStarted = 0;
	return {
		heard() {
			left = limitMs;
			waitStarted = performance.now();
		},
		async wait(pending, busy = () => false) {
			waitStarted = performance.now();
			const silent = Promise.withResolvers<never>();
			const check = (): void => {
				if (busy()) {
					left = limitMs;
					waitStarted = performance.now();
				}
				const rest = left - (performance.now() - waitStarted);
				if (rest <= 0) silent.reject(new SilentModelError(limitMs));
				else timer = after(Math.ceil(rest), "model silence limit", check);
			};
			let timer = after(Math.ceil(left), "model silence limit", check);
			try {
				return await Promise.race([pending, silent.promise]);
			} finally {
				timer.cancel();
				left -= performance.now() - waitStarted;
			}
		},
	};
}

export function limitModelSilence(
	model: LanguageModel,
	conversation: string,
	limitMs?: number,
): LanguageModel {
	if (typeof model === "string") return model;
	const silence = openSilenceLimit(limitMs);
	return wrapLanguageModel({
		model,
		middleware: {
			wrapStream: async ({ model: inner, params }) => {
				const stop = new AbortController();
				const wait = async <T>(pending: PromiseLike<T>): Promise<T> => {
					try {
						return await silence.wait(pending);
					} catch (error) {
						if (error instanceof SilentModelError) {
							log.warn("model went silent — stopping the call", error, {
								conversation,
								model: `${inner.provider}/${inner.modelId}`,
							});
							stop.abort(error);
						}
						throw error;
					}
				};
				const result = await wait(
					inner.doStream({
						...params,
						includeRawChunks: true,
						abortSignal:
							params.abortSignal === undefined
								? stop.signal
								: AbortSignal.any([params.abortSignal, stop.signal]),
					}),
				);
				const reader = result.stream.getReader();
				return {
					...result,
					stream: new ReadableStream<LanguageModelV4StreamPart>({
						async pull(controller) {
							for (;;) {
								const { done, value } = await wait(reader.read());
								if (done) {
									silence.heard();
									controller.close();
									return;
								}
								if (value.type !== "error" && value.type !== "stream-start") silence.heard();
								if (value.type === "raw" && params.includeRawChunks !== true) continue;
								controller.enqueue(value);
								return;
							}
						},
						cancel: (reason: unknown) => reader.cancel(reason),
					}),
				};
			},
		},
	});
}

export async function* limitEventSilence<T>(
	events: AsyncIterable<T>,
	silence: SilenceLimit,
	busy: () => boolean,
	onSilent: () => void,
): AsyncGenerator<T> {
	const iterator = events[Symbol.asyncIterator]();
	let silent = false;
	try {
		for (;;) {
			const next = await silence.wait(iterator.next(), busy);
			if (next.done === true) return;
			silence.heard();
			yield next.value;
		}
	} catch (error) {
		if (error instanceof SilentModelError) {
			silent = true;
			onSilent();
		}
		throw error;
	} finally {
		const closed = iterator.return?.();
		if (silent) {
			closed?.catch((error: unknown) => {
				log.warn("silent model stream did not close cleanly", error);
			});
		} else await closed;
	}
}
