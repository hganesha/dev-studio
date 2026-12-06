import React from "react";
import { useApi } from "../hooks";
import { ModelTiers } from "./ModelTiers";
import { HarnessMatrix } from "./Governance";
import { HarnessIntegrations } from "./HarnessIntegrations"; // wave2-B3
import { ExecutionProfiles } from "./ExecutionProfiles"; // wave2-B2

/**
 * Settings → Agents: the installation's model tier table beside what each coding harness can do. A project can override
 * tiers in Settings → Projects and repositories; this table is what every project inherits.
 */
export function Agents() {
  const [harn] = useApi<any>("/harnesses");
  const harnesses = Object.values(harn ?? {}) as any[];
  return (
    <div className="agents">
      <ModelTiers />
      <HarnessIntegrations />{/* wave2-B3 */}
      <ExecutionProfiles /> {/* wave2-B2 */}
      <section className="page" aria-label="What each agent can do">
        <h2 className="section-h">What each agent can do</h2>
        <HarnessMatrix harnesses={harnesses} />
      </section>
    </div>
  );
}
