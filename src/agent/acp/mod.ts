import type { EngineStep } from "../../turn/engine.ts";
import type { MediaPosition } from "../attachments.ts";

export interface AcpStep {
	engine: "acp";
	label: string;
	modelId: string;
	agent: "devin";
	command: string;
	credentials?: string | undefined;
	system: string;
	inputModalities?: Set<string> | undefined;
	carries: (mediaType: string, position: MediaPosition) => boolean;
	contextWindow?: number | undefined;
	uncapped?: boolean | undefined;
}

export function isAcpStep(step: EngineStep): step is AcpStep {
	return step.engine === "acp";
}

export { createAcpEngine } from "./engine.ts";
export type { AcpEngine } from "./engine.ts";
export type {
	AcpConnect,
	AcpConnectInput,
	AcpLaunchOverride,
	AcpPromptResult,
	AcpUsage,
} from "./connection.ts";
