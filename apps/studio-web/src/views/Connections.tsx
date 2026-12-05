import React from "react";
import { Card, Page } from "../ui";

/**
 * Settings → Connections. Placeholder until the GitHub App connection lands (wave 1, track B5), which replaces this view
 * with installations, their health and permissions, and credential references.
 */
export function Connections() {
  return (
    <Page title="Connections" subtitle="Accounts and apps Studio connects to on your behalf.">
      <Card>
        <p className="muted">No connections yet. GitHub App installations and the credential references Studio uses will appear here.</p>
      </Card>
    </Page>
  );
}
