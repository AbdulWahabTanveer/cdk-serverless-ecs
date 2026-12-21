import { App, Environment } from 'aws-cdk-lib';
import { StageConfig } from './config';
import { DataStack } from './data-stack';
import { FargateStack } from './fargate-stack';
import { GitHubDeployStack } from './github-deploy-stack';
import { ServerlessStack } from './serverless-stack';
import { WorkersStack } from './workers-stack';

/**
 * One stage = five stacks in one account:
 *   Data        tables, queue, key, secret, alarm topic (stateful; termination protection in prod)
 *   Workers     click consumer and daily report (shared by both front doors)
 *   Serverless  HTTP API + Lambda
 *   Fargate     VPC, ALB + WAF, ECS service
 *   GitHubDeploy  the OIDC role CI deploys with
 * Cross-stack references only point from compute to Data: the front doors never reference each
 * other, so either can be deployed, changed or deleted on its own.
 */
export function buildStage(app: App, config: StageConfig, env?: Environment) {
  const prefix = `Links-${config.stage}`;
  env ??= { account: config.account, region: config.region };
  const data = new DataStack(app, `${prefix}-Data`, { env, config });
  const workers = new WorkersStack(app, `${prefix}-Workers`, { env, config, data });
  const serverless = new ServerlessStack(app, `${prefix}-Serverless`, { env, config, data });
  const fargate = new FargateStack(app, `${prefix}-Fargate`, { env, config, data });
  const deploy = new GitHubDeployStack(app, `${prefix}-GitHubDeploy`, { env, config });
  return { data, workers, serverless, fargate, deploy };
}
