---
id: brief.scope
version: 1.0.0
description: The writable and protected globs. Scope verification enforces exactly these, so the agent must see them unchanged.
locked: true
---
## Scope
Writable:
{{#writableGlobs}}
- {{.}}
{{/writableGlobs}}
Protected (do not modify):
{{#protectedGlobs}}
- {{.}}
{{/protectedGlobs}}
