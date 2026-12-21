import { Match } from 'aws-cdk-lib/assertions';
import { STAGES } from '../lib/config';
import { STAGE_NAMES, synthStage } from './helpers';

describe.each(STAGE_NAMES)('GitHub deploy role (%s)', (stage) => {
  const { deploy: t } = synthStage(stage);
  const account = STAGES[stage].account;

  test('trusts only this repository\'s GitHub environment, through OIDC', () => {
    t.hasResourceProperties('AWS::IAM::OIDCProvider', { Url: 'https://token.actions.githubusercontent.com', ClientIdList: ['sts.amazonaws.com'] });
    t.resourceCountIs('AWS::Lambda::Function', 0);
    t.hasResourceProperties('AWS::IAM::Role', {
      MaxSessionDuration: 3600,
      AssumeRolePolicyDocument: { Statement: [Match.objectLike({
        Action: 'sts:AssumeRoleWithWebIdentity',
        Condition: { StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          'token.actions.githubusercontent.com:sub': `repo:AbdulWahabTanveer/cdk-serverless-ecs:environment:${stage}`,
        } },
      })] },
    });
  });

  test('can only assume the four CDK bootstrap roles of its own account', () => {
    const role = Object.entries(t.findResources('AWS::IAM::Policy')).find(([id]) => id.startsWith('GitHubRoleDefaultPolicy'))![1];
    expect(role.Properties.PolicyDocument.Statement).toEqual([{
      Effect: 'Allow',
      Action: ['sts:AssumeRole', 'sts:TagSession'],
      Resource: ['deploy', 'file-publishing', 'image-publishing', 'lookup'].map((r) => `arn:aws:iam::${account}:role/cdk-hnb659fds-${r}-role-${account}-us-east-1`),
    }]);
    t.resourceCountIs('AWS::IAM::ManagedPolicy', 0);
  });
});
