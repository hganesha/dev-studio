import type { RuntimeHandle } from "../../packages/contracts/index.ts";
import type { CodingHarnessAdapter, HarnessId } from "../../packages/contracts/index.ts";
import { codexAdapter } from "../harness-codex/index.ts";
import { claudeAdapter } from "../harness-claude/index.ts";
import { opencodeAdapter } from "../harness-opencode/index.ts";
import { piAdapter } from "../harness-pi/index.ts";
import { fixtureAdapter } from "../harness-fixture/index.ts";

export function createHarnessRegistry(): Record<HarnessId, CodingHarnessAdapter & { authStatus(runtime?: RuntimeHandle): { ok: boolean; detail: string }; discover(force?: boolean): any }> {
  return { codex: codexAdapter(), claude: claudeAdapter(), opencode: opencodeAdapter(), pi: piAdapter(), fixture: fixtureAdapter() } as any;
}
