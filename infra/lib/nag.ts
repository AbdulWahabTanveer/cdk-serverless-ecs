import { Validations } from 'aws-cdk-lib';
import { IConstruct } from 'constructs';

/** `rule` is the id cdk-nag prints without the pack prefix, e.g. 'IAM5[Resource::*]'. Anything not accepted here fails synth. */
export function acceptFinding(scope: IConstruct, rule: string, reason: string): void {
  Validations.of(scope).acknowledge({ id: `AwsSolutions::AwsSolutions-${rule}`, reason });
}
