import { Stack } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { IConstruct } from 'constructs';
import { acceptFinding } from './nag';

/** Instead of CDK's grantReadData/grantWriteData, which also hand out Scan, BatchWrite, DeleteItem and every index. */
export function grantTable(
  grantee: iam.IGrantable,
  table: dynamodb.ITableV2,
  key: kms.IKey,
  actions: string[],
  opts: { index?: string } = {},
): void {
  const resources = opts.index ? [`${table.tableArn}/index/${opts.index}`] : [table.tableArn];
  grantee.grantPrincipal.addToPrincipalPolicy(new iam.PolicyStatement({ actions: actions.map((a) => `dynamodb:${a}`), resources }));
  const writes = actions.some((a) => /^(Put|Update|Delete|BatchWrite)/.test(a));
  if (writes) {
    key.grantEncryptDecrypt(grantee);
    acceptKmsWriteActions(grantee);
  } else {
    key.grantDecrypt(grantee);
  }
}

/**
 * Secret.grantRead writes the grantee into the key policy, and the key is in the Data stack, so Data
 * would depend on the compute stack that already depends on it. Granting on the role avoids the cycle.
 */
export function grantSecretRead(grantee: iam.IGrantable, secret: secretsmanager.ISecret, key: kms.IKey): void {
  const principal = grantee.grantPrincipal;
  principal.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
    resources: [secret.secretArn],
  }));
  principal.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['kms:Decrypt'],
    resources: [key.keyArn],
    conditions: { StringEquals: { 'kms:ViaService': `secretsmanager.${Stack.of(principal as unknown as IConstruct).region}.amazonaws.com` } },
  }));
}

export function acceptKmsWriteActions(grantee: iam.IGrantable): void {
  const reason = 'Encrypt/decrypt action set for writes to a CMK-encrypted DynamoDB table or SQS queue (as in CDK grantWriteData/grantSendMessages); scoped to the single stage key ARN.';
  const principal = grantee.grantPrincipal as unknown as IConstruct;
  acceptFinding(principal, 'IAM5[Action::kms:GenerateDataKey*]', reason);
  acceptFinding(principal, 'IAM5[Action::kms:ReEncrypt*]', reason);
}
