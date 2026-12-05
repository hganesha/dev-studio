---
id: planning.read-only
version: 1.0.0
description: Tells the planner its checkout is read-only. Safety text; the sandbox enforces it as well.
locked: true
---
{{#many}}
You are in a read-only checkout that holds one directory per repository. Read files to understand how they fit together, but do not modify anything and do not run commands.
{{/many}}
{{^many}}
You are in a read-only checkout of the repository. Read files to understand its structure, but do not modify anything and do not run commands.
{{/many}}
