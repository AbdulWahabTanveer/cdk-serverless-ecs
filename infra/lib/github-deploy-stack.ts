import { CfnOutput, Duration, Stack, StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { CDK_QUALIFIER, REPO, StageConfig } from './config';

export interface GitHubDeployStackProps extends StackProps {
  readonly config: StageConfig;
}

const GITHUB_OIDC = 'token.actions.githubusercontent.com';

/**
 * The role GitHub Actions deploys with. An administrator deploys this stack once per account.
 * The role can only assume the CDK bootstrap roles, so what a deploy may change is decided by the
 * bootstrap's CloudFormation execution policy, which is AdministratorAccess unless you narrow it.
 */
export class GitHubDeployStack extends Stack {
  constructor(scope: Construct, id: string, props: GitHubDeployStackProps) {
    super(scope, id, props);
    const { environment, existingOidcProviderArn } = props.config.github;

    // OidcProviderNative is the plain CloudFormation resource. The older OpenIdConnectProvider deploys a Lambda to create it.
    const providerArn = existingOidcProviderArn
      ?? new iam.OidcProviderNative(this, 'Provider', { url: `https://${GITHUB_OIDC}`, clientIds: ['sts.amazonaws.com'] }).oidcProviderArn;

    const role = new iam.Role(this, 'Role', {
      roleName: `github-deploy-${REPO.name}-${environment}`,
      description: `GitHub Actions deploys of ${REPO.owner}/${REPO.name} from the ${environment} environment`,
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(providerArn, {
        StringEquals: {
          [`${GITHUB_OIDC}:aud`]: 'sts.amazonaws.com',
          // This is the sub GitHub sends when the job has `environment:`. Without it the sub is the branch ref.
          [`${GITHUB_OIDC}:sub`]: `repo:${REPO.owner}/${REPO.name}:environment:${environment}`,
        },
      }),
    });

    const bootstrapRoles = ['deploy', 'file-publishing', 'image-publishing', 'lookup']
      .map((r) => `arn:aws:iam::${this.account}:role/cdk-${CDK_QUALIFIER}-${r}-role-${this.account}-${this.region}`);
    role.addToPolicy(new iam.PolicyStatement({ actions: ['sts:AssumeRole', 'sts:TagSession'], resources: bootstrapRoles }));

    new CfnOutput(this, 'DeployRoleArn', { value: role.roleArn, description: `Set as AWS_DEPLOY_ROLE_ARN in the GitHub "${environment}" environment` });
  }
}
