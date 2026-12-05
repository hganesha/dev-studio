---
id: dispatch.retry-note
version: 1.0.0
description: Added to the task brief when an attempt follows one that failed on scope or on its acceptance checks, so the retry knows what to do differently.
view: retryNote
requiredPartials: []
params: {}
---
## Previous attempt
Attempt {{attempt}} of this work package failed, and this attempt continues from where it stopped.
{{#scope}}
It changed files outside the writable scope. Change only files that match the writable globs above, never a protected path, and undo any change outside the scope that is still in this workspace before you finish.
{{#outsideScope}}
Files that were out of scope:
{{#items}}
- {{.}}
{{/items}}
{{/outsideScope}}
{{/scope}}
{{#implementation}}
Its changes did not pass the acceptance checks. Find out why before you change anything else, and run the verification command yourself before you finish.
{{#failedChecks}}
Checks that failed:
{{#items}}
- {{.}}
{{/items}}
{{/failedChecks}}
{{/implementation}}
