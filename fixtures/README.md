# Conformance fixtures (§52)
Synthetic repositories materialized into `.devstudio-data/repos/` (git-initialized) by the control plane.
| Fixture | Validation objective |
|---|---|
| customer-platform | §53 React + Java monorepo, multi-toolchain, isolated services, contracts |
| node-service | executable end-to-end scenario (dirty repo, parallel packages, recovery, expansion, integration) |
| python-app | Python dependency resolution, inferred database requirement |
| conflicting-deps | constraint conflict reporting with provenance |
| swift-app | native Mac runtime binding |
| legacy-dotnet | Windows runtime binding |
| empty-repo | bootstrap |
