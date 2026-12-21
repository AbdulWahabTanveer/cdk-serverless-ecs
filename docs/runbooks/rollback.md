# Roll back

## Fargate: usually already done

A deployment that cannot get healthy is rolled back by the **circuit breaker**. One that gets healthy but starts returning 5xx is rolled back by the **deployment alarm** (`links-<stage>-fargate-Api5xx`). Either way CloudFormation marks the stack update failed and rolls the stack back too. Check what happened:

```bash
aws ecs describe-services --cluster links-prod --services links-prod-api \
  --query 'services[0].{rollout:deployments[].{status:status,rollout:rolloutState,reason:rolloutStateReason,taskDef:taskDefinition},events:events[:10].message}'
```

If the bad version is still serving (the problem started after the deployment finished):

1. **Fastest:** point the service at the previous task definition revision.
   ```bash
   aws ecs update-service --cluster links-prod --service links-prod-api --task-definition links-prod-api:<previous-revision>
   ```
2. **Then, always:** revert the commit on `main` (a PR with `git revert <sha>`) and run the deploy workflow, or the next deploy rolls forward again and CloudFormation's view stays out of date.

## Lambda

Functions are updated in place (no aliases; see [ADR 0003](../adr/0003-deployments.md)), so the rollback is redeploying the previous code:

1. Revert the commit on `main` and run the deploy workflow for the stage. Lambda updates take seconds; the whole run is a few minutes, mostly tests and asset upload.
2. During an incident, if CI is unavailable, an administrator can deploy the last good commit from a checkout:
   ```bash
   git checkout <good-sha> && cd infra && npm ci && npm ci --prefix ../app
   npx cdk deploy -c stage=prod Links-prod-Serverless Links-prod-Workers
   ```
   Then revert on `main` as above.

## Configuration, not code

Throttling limits, alarm thresholds, task counts and sizes are in `infra/lib/config.ts`. Revert those the same way: a commit and a deploy. Avoid console edits; the next deploy undoes them.

## Data

Rolling back code never touches data: changes to the item layout are additive (new attributes only), so the previous version reads what the new one wrote.

If data itself is wrong (a bad deploy wrote garbage), both tables have point-in-time recovery for the last 35 days. Restore to a **new** table and copy back what you need; do not replace the live table under the stack:

```bash
aws dynamodb restore-table-to-point-in-time --source-table-name links-prod \
  --target-table-name links-prod-restore-$(date +%Y%m%d) --restore-date-time <iso-8601 time before the incident>
```

Restored tables do not inherit the stack's settings (TTL, alarms, tags); they are for recovery, not for serving.
