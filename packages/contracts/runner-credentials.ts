/** Only these non-secret references can cross the runner job channel. */
export const credentialVariables = {
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  claude: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENROUTER_API_KEY"],
  pi: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"],
  opencode: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"],
};
export type CredentialAgent = keyof typeof credentialVariables;
export const credentialAgents = Object.keys(credentialVariables) as CredentialAgent[];
export const loginCommands = {
  codex: ["codex", "login"], claude: ["claude", "auth", "login"], pi: ["pi"], opencode: ["opencode", "auth", "login"],
} as const;
export function isAgent(value: unknown): value is CredentialAgent {
  return typeof value === "string" && Object.hasOwn(credentialVariables, value);
}
export function validRunnerSource(agent: CredentialAgent, ref: unknown, docker: boolean, mac: boolean): ref is string {
  if (typeof ref !== "string" || !isAgent(agent)) return false;
  if (ref === "auto") return true;
  if (ref.startsWith("env:")) return credentialVariables[agent].includes(ref.slice(4)) &&
    !(docker && agent === "claude" && ref === "env:OPENROUTER_API_KEY");
  if (docker) return false;
  return ref === "login" || (agent === "claude" && mac && ref === "login:keychain") ||
    ((agent === "pi" || agent === "opencode") && !ref.startsWith("login:sk-") && /^login:[a-z0-9][a-z0-9-]{0,63}$/.test(ref));
}
export interface RunnerCredentials {
  revision: number;
  sources: Partial<Record<CredentialAgent, string>>;
}
export interface CredentialRunner extends RunnerCredentials {
  id: string;
  local: boolean;
  docker: boolean;
  mac: boolean;
  online: boolean;
  canSignIn: boolean;
  installed: CredentialAgent[];
}
export interface CredentialCheck { ok: boolean; detail: string }
