import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { CDK_QUALIFIER, REPO, StageConfig } from './config';
import { GitHubDeployRole } from './constructs/github-deploy-role';

export interface GitHubDeployStackProps extends StackProps {
  readonly config: StageConfig;
}

/**
 * Deployed once per account by an administrator (docs/runbooks/deploy.md). After that, every
 * deploy runs from GitHub Actions through this role, and no one needs long-lived keys.
 */
export class GitHubDeployStack extends Stack {
  constructor(scope: Construct, id: string, props: GitHubDeployStackProps) {
    super(scope, id, props);
    const { role } = new GitHubDeployRole(this, 'GitHub', {
      owner: REPO.owner,
      repo: REPO.name,
      environment: props.config.github.environment,
      cdkQualifier: CDK_QUALIFIER,
      existingProviderArn: props.config.github.existingOidcProviderArn,
    });
    new CfnOutput(this, 'DeployRoleArn', { value: role.roleArn, description: `Set as AWS_DEPLOY_ROLE_ARN in the GitHub "${props.config.github.environment}" environment` });
  }
}
