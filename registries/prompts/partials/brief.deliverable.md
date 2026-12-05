---
id: brief.deliverable
version: 1.0.0
description: The audit controls shape and the report JSON shape. The verifier parses both.
locked: true
---
{{#audit}}
Add a "controls" array with one entry per approved control. Each entry has id, status (passed, failed, or unassessed), summary, and citations (path, line, evidence). Assessed controls require source citations. Explain any unassessed controls.
{{/audit}}
{{#report}}

## Deliverable
{{#replyDelivery}}
Return the findings as raw JSON in your final reply. Dev Studio captures the reply as the report.
{{/replyDelivery}}
{{^replyDelivery}}
Deliver .devstudio/findings.json.
{{/replyDelivery}}
Leave source files unchanged.
Use JSON with "reviewedPaths" (repository-relative file paths) and "findings" (an array of objects with path, line, severity, summary, evidence).
Use one-based line numbers, severity critical/high/medium/low, and quote exact text from the cited line as evidence. For a clean review submit an empty findings array.
{{/report}}
