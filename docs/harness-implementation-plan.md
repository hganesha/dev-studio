# Harness implementation plan

1. Isolate package state by plan and derive delivery from the execution that produced each change. Validate each batch in a private candidate checkout and advance the accepted head only after validation.
2. Materialize immutable greenfield and directory baselines. Resolve dependent work from accepted revisions and preserve repository-local configuration.
3. Add versioned engineering procedures, explicit workflow selection, read-only findings and workflow-specific verification. Pin procedures and inputs in the approved work package and carry them through retries.
4. Run checks in the selected runtime from isolated candidate and baseline trees. Exercise the normal planning, execution, integration and artifact paths using disposable repositories.
5. Qualify deployment integrations separately. Production CLI credentials, service containers, remote workers, forge publication and shared-server authentication each need a provisioned target and integration coverage.
