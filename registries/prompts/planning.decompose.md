---
id: planning.decompose
version: 1.1.0
description: Planning prompt. Asks a read-only coding harness to split a request into work packages and reply with JSON.
view: planning
requiredPartials: [planning.read-only, planning.output-contract]
params:
  pathLimitSingle: 300   # file paths listed for a one-repository request
  pathLimitMulti: 150    # file paths listed per repository when there are several
---
You are planning software work. Break the request below into work packages that independent coding agents can carry out.
{{> planning.read-only}}

Request title: {{title}}
Request: {{objective}}
Workflow: {{workflow}}
{{#verifyCommand}}
Each package is accepted only if this command passes on a clean checkout: {{verifyCommand}}
{{/verifyCommand}}

{{#repositories}}
{{#many}}
Repository "{{name}}" (directory {{directory}}/ in the checkout){{#verifyCommand}}; each of its packages is accepted only if this passes on a clean checkout: {{verifyCommand}}{{/verifyCommand}}
{{/many}}
Repository files ({{total}}{{#truncated}}, first {{shown}} shown{{/truncated}}):
{{#paths}}
- {{.}}
{{/paths}}

{{/repositories}}
Rules:
- Return between 1 and {{maxPackages}} packages. Use one package when the request is a single cohesive change; split only when parts are separable.
- Ids are WP-01, WP-02, and so on.
{{#many}}
- Give every package a "repository" field with one repository's name, exactly as written above, and cover every repository listed. Scope globs are then relative to that repository's root: do not include the directory name.
- Only when a change cannot be written or tested apart (a service and the client that calls it, a library and its first user), make ONE package for both: give "repositories" (a list of names) instead of "repository", and start every writable glob with that repository's directory, for example "api/src/health.js" and "web/src/status.js". Each listed repository needs at least one glob. Do this sparingly: separate packages in separate repositories run in parallel and are easier to review.
- When one repository's change must exist before another repository can use it (a consumer calling an API, a client of a library), make the consumer package depend on the producer package, and say in both objectives what the interface is (names, signatures, shapes), so each side can be written without seeing the other. Packages in different repositories that do not need each other should not depend on each other, so they run in parallel.
{{/many}}
- "writable" lists the globs a package may change: repository-relative, no leading "/", no "..". Each glob must match existing files or name a new file or directory next to existing ones. Include the package's tests.
- Keep scopes narrow and disjoint. Give shared files (package.json, index files) to one package, or make later packages depend on it.
- "dependsOn" lists package ids that must be integrated first, for example when a package imports code another package creates. Leave it empty when packages are independent so they can run in parallel.
- "acceptance" is optional and may only use: {{acceptanceNames}}.
- Every package needs a specific title and an objective an engineer could act on without reading the others.
- Rate each package's "complexity" as "low", "medium" or "high", and give a one-line "complexityReason". It picks how capable a model the package's agent runs on. low: a contained, mechanical change in a few files with an obvious approach (a rename, a config value, a small function and its test). medium: ordinary feature or fix work across a handful of files. high: design decisions, subtle logic (concurrency, security, data migration), or changes that must stay consistent across many files. Rate the package, not the whole request, and prefer medium when unsure.

{{> planning.output-contract}}
