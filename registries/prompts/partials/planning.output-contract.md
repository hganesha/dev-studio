---
id: planning.output-contract
version: 1.1.0
description: The JSON reply the planner must return. parseProposalText and validateProposal parse exactly this shape.
locked: true
---
Reply with only a JSON object, no commentary, in this shape:
{"rationale":"one or two sentences on why the work is split this way","packages":[{"id":"WP-01",{{#many}}"repository":"<repository name>",{{/many}}"title":"...","objective":"...","writable":["src/example.ts","tests/example.test.ts"],"dependsOn":[],"acceptance":["tests_pass"],"complexity":"medium","complexityReason":"one line on why"}]}
