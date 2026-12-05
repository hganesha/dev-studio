---
id: dispatch.codex-report-suffix
version: 1.0.0
description: Codex exec prompt for report workflows (review, audit). Codex writes its final reply to the deliverable file.
view: codexReport
requiredPartials: []
params: {}
---
{{prompt}}

Return the report as raw JSON in your final reply. The CLI writes the reply to the deliverable file.
