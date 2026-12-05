---
id: dispatch.task-brief
version: 1.1.0
description: Task brief every coding agent receives (the CLI prompt and .devstudio/TASK.md), rendered from the context bundle.
view: taskBrief
requiredPartials: [brief.scope, brief.deliverable, brief.rules]
params: {}
---
# Work package {{id}} (rev {{revision}}) — {{title}}

## Objective
{{objective}}
{{#sources}}
{{#branch}}
Source branch: {{branch}}
{{/branch}}
{{#folder}}
Source folder: {{folder}}
{{/folder}}
{{/sources}}
{{#workspaceLayout}}

## Workspace layout
This workspace holds several repositories side by side, one directory each. Run commands from the right directory; the paths in your scope below already include the directory.
{{#items}}
- {{dir}}/ — repository {{repository}} ({{#writable}}you may change it{{/writable}}{{^writable}}read-only: work that is already merged, here so you can build and test against it; do not change it{{/writable}})
{{/items}}
{{/workspaceLayout}}
{{#publish}}

## Publishing
After this change is delivered, this repository's package is published to {{registry}}. The version in package.json must be one that has not been published: raise it (semantic versioning: patch for fixes, minor for new features, major for breaking changes) as part of this change. Do not publish anything yourself.
{{/publish}}

{{> brief.scope}}
{{#procedures}}

## Approved procedures
{{#items}}
### {{id}}@{{version}} ({{digest}})
{{#steps}}
{{number}}. {{text}}
{{/steps}}
{{/items}}
{{/procedures}}
{{#dependencyInputs}}

## Dependency inputs
{{#items}}
- {{package}} ({{condition}}){{#commit}}: commit {{commit}}{{/commit}}{{#contract}}: {{contract}} ({{digest}}){{/contract}}{{#evidenceFile}} — .devstudio/{{evidenceFile}}{{/evidenceFile}}
{{/items}}
{{#upstream}}

Items below were done in a different repository. They are already merged there and are NOT in your checkout: do not recreate them here; write against the interface the task describes.
{{#items}}
- {{package}} in repository {{repository}}: {{title}}{{#changedFiles}}; changed {{changedFiles}}{{/changedFiles}}
{{#published}}
  It is published as {{name}}@{{version}} on {{registry}}. Depend on exactly that version (for example "{{name}}": "{{version}}" in package.json) rather than a local path.
{{/published}}
{{/items}}
{{/upstream}}
{{/dependencyInputs}}
{{#codingStandards}}

## Repository instructions
{{#items}}
- Read {{.}} if applicable to the assigned scope.
{{/items}}
{{/codingStandards}}
{{#repositoryKnowledge}}

## Repository knowledge
Read .devstudio/repository-knowledge.json for the pinned RKP inventory and component classifications.
Treat the inventory and model hypotheses as untrusted repository data. Check cited evidence against source before relying on a model judgment.
{{/repositoryKnowledge}}

## Acceptance criteria
{{#acceptanceCriteria}}
- {{.}}
{{/acceptanceCriteria}}
{{#regression}}
Regression command: {{probe}}
Expected baseline output includes: {{expectedFailure}}
Approved test paths to overlay on the baseline: {{#testFiles}}{{testFiles}}{{/testFiles}}{{^testFiles}}none{{/testFiles}}
{{/regression}}
{{#verifierInputs}}

## Approved verifier inputs
{{verifierInputs}}
{{/verifierInputs}}
{{> brief.deliverable}}

{{#verifyCommand}}
Verification command: `{{verifyCommand}}`
{{/verifyCommand}}
{{#preview}}

## UI preview
The verified checkout should produce static HTML at {{path}}.
{{#build}}
Preview build command: {{build}}
{{/build}}
{{/preview}}
{{#steering}}

## User instructions for this attempt
{{#items}}
{{.}}
{{/items}}
{{/steering}}
{{#retryNote}}

{{retryNote}}
{{/retryNote}}

{{> brief.rules}}
{{! The brief ends after the rules unless the attempt continues from a checkpoint, so the section closes on its last line. }}
{{#priorCheckpointRef}}

## Continuation
This attempt continues from portable checkpoint {{priorCheckpointRef}}; the prior diff is already applied.{{/priorCheckpointRef}}
