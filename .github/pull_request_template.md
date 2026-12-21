## What and why

## How it was checked

- [ ] `make lint typecheck test synth` (and `make local-test` if the service changed)
- [ ] cdk-nag: no new acknowledgement, or the reason is written next to the code
- [ ] Both front doors still behave the same (the change is in `app/src/core`, or applied to both adapters)
- [ ] `sam/template.yaml` updated if the serverless half changed
- [ ] Docs, runbooks or an ADR updated if behaviour or cost changed
