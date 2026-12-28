import type { BrowserSignins } from "../browser-signins.ts";
import type { DesktopsDeps } from "../desktops.ts";

export type SigninGuards = Pick<BrowserSignins, "claimGuard" | "endTask" | "heldBrowser" | "liftLock">;

export function lateSigninGuards() {
	let guards: SigninGuards | null = null;
	return {
		bind(owner: SigninGuards): void {
			guards = owner;
		},
		desktops: {
			claimGuard: async (name, holder) => await guards?.claimGuard(name, holder),
			heldBrowser: (name) => guards?.heldBrowser(name),
			liftLock: async (name) => await guards?.liftLock(name),
		} satisfies Required<Pick<DesktopsDeps, "claimGuard" | "heldBrowser" | "liftLock">>,
		beforeLeaseRelease: async (child: string, desktop: string): Promise<void> => {
			await guards?.endTask(child, desktop);
		},
	};
}
