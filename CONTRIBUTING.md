# Contributing

Thanks for taking a look. Small, focused pull requests are easiest to review.

1. Open an issue first for anything larger than a fix, so we can agree on the approach.
2. Run the checks CI runs: `make lint typecheck test synth`, and `make local-test` if you touched the service. `make check` runs all of it, including cfn-lint and the SAM validation in Docker.
3. Behaviour lives in `app/src/core`. The Lambda handlers and the container server only translate requests; a change that has to be made in both adapters is usually a sign it belongs in the core.
4. A new cdk-nag finding is fixed, or acknowledged with `acceptFinding()` next to the code that causes it, with a reason a reviewer can check.
5. Use [Conventional Commits](https://www.conventionalcommits.org) (`feat:`, `fix:`, `docs:`, `chore:`).
6. A decision that changes how the service is built or what it costs gets an ADR in `docs/adr/`.
