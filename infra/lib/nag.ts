import { Validations } from 'aws-cdk-lib';
import { IConstruct } from 'constructs';

/**
 * Accept a cdk-nag finding on one construct (and its children), with the reason next to the code
 * that causes it. bin/app.ts runs AwsSolutionsChecks on every synth; any finding that is not
 * acknowledged this way fails the build. `rule` is the id cdk-nag prints, without the pack prefix,
 * e.g. 'IAM5[Resource::*]'.
 */
export function acceptFinding(scope: IConstruct, rule: string, reason: string): void {
  Validations.of(scope).acknowledge({ id: `AwsSolutions::AwsSolutions-${rule}`, reason });
}
