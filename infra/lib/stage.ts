import { App, Environment } from 'aws-cdk-lib';
import { StageConfig } from './config';
import { DataStack } from './data-stack';
import { FargateStack } from './fargate-stack';
import { GitHubDeployStack } from './github-deploy-stack';
import { ServerlessStack } from './serverless-stack';
import { WorkersStack } from './workers-stack';

/** References only ever point at Data. Keep it that way: it's what lets you delete either front door. */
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
