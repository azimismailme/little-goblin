import { expect, test } from "bun:test";
import type { SigninGuards } from "./signin-guards.ts";
import { lateSigninGuards } from "./signin-guards.ts";

test("every sign-in guard bound after the desktop pool opens reaches the sign-in owner", async () => {
	const calls: unknown[][] = [];
	const held = {} as NonNullable<ReturnType<SigninGuards["heldBrowser"]>>;
	const signins = lateSigninGuards();
	expect(signins.desktops.heldBrowser("desk-1")).toBeUndefined();
	signins.bind({
		claimGuard: async (...args) => void calls.push(["claimGuard", ...args]),
		endTask: async (...args) => void calls.push(["endTask", ...args]),
		liftLock: async (...args) => void calls.push(["liftLock", ...args]),
		heldBrowser: (...args) => {
			calls.push(["heldBrowser", ...args]);
			return held;
		},
	});
	const holder = { kind: "conversation", id: "app/other" } as const;
	await signins.desktops.claimGuard("desk-1", holder);
	await signins.desktops.liftLock("desk-1");
	expect(signins.desktops.heldBrowser("desk-1")).toBe(held);
	await signins.beforeLeaseRelease("app/child", "desk-1");
	expect(calls).toEqual([
		["claimGuard", "desk-1", holder],
		["liftLock", "desk-1"],
		["heldBrowser", "desk-1"],
		["endTask", "app/child", "desk-1"],
	]);
});

test("a refused claim and a failed cleanup reach the caller", async () => {
	const signins = lateSigninGuards();
	signins.bind({
		claimGuard: async () => { throw new Error("desktop is held"); },
		endTask: async () => { throw new Error("session not cleared"); },
		liftLock: async () => {},
		heldBrowser: () => undefined,
	});
	await expect(signins.desktops.claimGuard("desk-1", { kind: "operator" })).rejects.toThrow("desktop is held");
	await expect(signins.beforeLeaseRelease("app/child", "desk-1")).rejects.toThrow("session not cleared");
});
