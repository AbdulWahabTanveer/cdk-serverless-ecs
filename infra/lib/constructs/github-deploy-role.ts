import { Duration, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export interface GitHubDeployRoleProps {
  readonly owner: string;
  readonly repo: string;
  /** GitHub environment the deploy job runs in. Only that job's token can assume the role. */
  readonly environment: string;
  /** CDK bootstrap qualifier; the role may assume only the bootstrap roles carrying it. */
  readonly cdkQualifier: string;
  /** Reuse the account's GitHub OIDC provider instead of creating one (there can be only one per URL). */
  readonly existingProviderArn?: string;
}

const GITHUB_OIDC = 'token.actions.githubusercontent.com';

/**
 * The role GitHub Actions assumes with OIDC: no AWS keys are stored in GitHub. It trusts one
 * repository and one GitHub environment (so the environment's protection rules, such as required
 * reviewers for prod, gate every deploy), and it can do one thing: assume the CDK bootstrap roles.
 * What a deployment may change is then decided by the bootstrap's CloudFormation execution policy.
 */
export class GitHubDeployRole extends Construct {
  readonly role: iam.Role;

  constructor(scope: Construct, id: string, props: GitHubDeployRoleProps) {
    super(scope, id);
    const { account, region } = Stack.of(this);

    // The native AWS::IAM::OIDCProvider resource, not the older custom-resource version (which deploys
    // a Lambda function to create it). No thumbprint: IAM validates GitHub's certificate itself.
    const providerArn = props.existingProviderArn
      ?? new iam.OidcProviderNative(this, 'Provider', { url: `https://${GITHUB_OIDC}`, clientIds: ['sts.amazonaws.com'] }).oidcProviderArn;

    this.role = new iam.Role(this, 'Role', {
      roleName: `github-deploy-${props.repo}-${props.environment}`,
      description: `GitHub Actions deploys of ${props.owner}/${props.repo} from the ${props.environment} environment`,
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(providerArn, {
        StringEquals: {
          [`${GITHUB_OIDC}:aud`]: 'sts.amazonaws.com',
          // With `environment:` on the job, GitHub sets sub to repo:<owner>/<repo>:environment:<name>.
          [`${GITHUB_OIDC}:sub`]: `repo:${props.owner}/${props.repo}:environment:${props.environment}`,
        },
      }),
    });

    const bootstrapRoles = ['deploy', 'file-publishing', 'image-publishing', 'lookup']
      .map((r) => `arn:aws:iam::${account}:role/cdk-${props.cdkQualifier}-${r}-role-${account}-${region}`);
    this.role.addToPolicy(new iam.PolicyStatement({ actions: ['sts:AssumeRole', 'sts:TagSession'], resources: bootstrapRoles }));
  }
}
