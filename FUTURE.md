# Future Work

This backlog starts after the AML reviewer replacement. Changes should improve signal, latency, reliability, or managed-service operability without obscuring the declarative review tree.

## Managed service

Build the control plane that turns the current GitHub Action into a hosted product:

- GitHub App installation and repository selection;
- organization, subscription, plan, and usage ownership;
- repository options for model, dependency installation, paths, and triggers;
- encrypted credentials and short-lived execution grants;
- durable jobs, leases, cancellation, concurrency, retries, and billing;
- trace/result retention with repository-aware access control;
- staged release rollout, rollback, and per-run version identity.

Keep repository code and model credentials inside isolated workers. The control plane should schedule and observe work, not become a second review engine.

## Very large pull requests

Current lanes can inspect a large diff, but one monolithic context file becomes less efficient as the changed surface grows. Evaluate an AML-native partition that preserves the visible tree:

- deterministic file classification and changed-surface summaries;
- compact omission records for binary, generated, vendor, lock, snapshot, and oversized data files;
- parallel file-group investigation only above an evidence-backed threshold;
- one shared findings owner and the existing audit/validation/synthesis path;
- explicit author-facing coverage caveats when material input is omitted.

Avoid fixed comment targets or a maze of size profiles. Any partition must improve repeated scores and latency on the same large-PR corpus.

## Code-aware read Tools

Measure whether narrow read-only Tools reduce search tokens or improve findings:

- symbol outline and definition lookup;
- callers and import edges for changed public APIs;
- likely tests for a changed path or symbol;
- nearby repository guidance and ownership;
- changed route, schema, export, or package surface.

Tools should return compact evidence with paths and lines. They must not replace ordinary file reading when the model needs exact code.

## Review-thread triggers

The engine can stage replies and recognize outstanding thread work, but the example workflow does not listen to pull_request_review_comment. Add this only with a complete trust and routing design:

- bind the comment to the exact repository and PR;
- reject fork, bot, and untrusted authors before credentials;
- distinguish a direct thread response from a full re-review request;
- coalesce concurrent comments without losing a requested answer.

## Precision and observability

- Repeat selected public PRs two or three times to measure provider variance, not only single-run score.
- Expand judge questions around factual precision, duplicate mechanisms, verdict calibration, recommendation usefulness, and author effort.
- Keep historical source-versus-AML data readable, but run all new captures through the canonical production reviewer.

## Provider support

pi is the production provider. Before the upstream switch, Singular kept OpenCode because pi's ACP path had not matched its Tool reliability and latency on their fixed PR set; re-measure that on the eval corpus and track pi-acp releases. pi-acp does not forward token usage over ACP, so the runner reads pi's session log instead; drop that once usage is reported natively. The runner also reads that log to tell a finished answer from one cut off by a busy provider; keep that until pi-acp reports a failed turn as failed. Provider adoption must not add provider details to lane or phase components.

Dependency exceptions to drop when upstream allows it:

- pi 1.11.0 runs from a prebuilt bundle that inlines `semver` 7.8.5, which has a moderate denial of service in range parsing. npm overrides don't reach the bundle and `npm audit` doesn't see it. pi parses ranges when it installs packages, which the isolated reviewer never does. Check the bundle on the next pi update.
- `package.json` gives pi-acp our zod 4, although pi-acp 0.0.34 declares zod 3, because zod 3 has no release with the fix. pi-acp only imports `zod/v4`, which both majors ship. Check that again on the next pi-acp update.
- `package.json` forces `minimatch` and `tar` to releases with security fixes, because pi 1.11.0 and the AML SDK 0.10.0 ask for older ones. Drop each override when the package that needs it asks for a fixed release.
