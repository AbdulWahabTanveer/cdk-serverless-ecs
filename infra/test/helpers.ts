import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import cdkJson from '../cdk.json';
import lookups from '../cdk.context.json';
import { STAGES, StageName } from '../lib/config';
import { buildStage } from '../lib/stage';

/** The same context `cdk synth` sees (feature flags from cdk.json, lookups from cdk.context.json), so tests need no AWS access. */
export const appContext = { ...cdkJson.context, ...lookups };

export type StageTemplates = Record<'data' | 'workers' | 'serverless' | 'fargate' | 'deploy', Template> & { stacks: Stack[] };

const cache = new Map<StageName, StageTemplates>();

export function synthStage(stage: StageName): StageTemplates {
  if (!cache.has(stage)) {
    const app = new App({ context: appContext });
    const s = buildStage(app, STAGES[stage]);
    cache.set(stage, {
      data: Template.fromStack(s.data), workers: Template.fromStack(s.workers), serverless: Template.fromStack(s.serverless),
      fargate: Template.fromStack(s.fargate), deploy: Template.fromStack(s.deploy), stacks: Object.values(s),
    });
  }
  return cache.get(stage)!;
}

export const STAGE_NAMES: StageName[] = ['dev', 'prod'];

type Statement = { Effect: string; Action: string | string[]; Resource: unknown };

/** Every IAM policy statement in a template (inline policies and role policies), with the logical id that owns it. */
export function statements(t: Template): { owner: string; statement: Statement }[] {
  const out: { owner: string; statement: Statement }[] = [];
  for (const [id, r] of Object.entries(t.findResources('AWS::IAM::Policy'))) {
    for (const s of r.Properties.PolicyDocument.Statement) out.push({ owner: id, statement: s });
  }
  for (const [id, r] of Object.entries(t.findResources('AWS::IAM::Role'))) {
    for (const p of r.Properties.Policies ?? []) for (const s of p.PolicyDocument.Statement) out.push({ owner: id, statement: s });
  }
  return out;
}

export const actionsOf = (s: Statement) => (Array.isArray(s.Action) ? s.Action : [s.Action]);

/** Actions granted to the role of one Lambda function (by the construct id used in the stack, e.g. 'Redirect'). */
export function functionActions(t: Template, constructId: string): string[] {
  const policies = Object.entries(t.findResources('AWS::IAM::Policy')).filter(([id]) => id.startsWith(`${constructId}RoleDefaultPolicy`));
  if (policies.length !== 1) throw new Error(`expected one policy for ${constructId}, found ${policies.length}`);
  return policies[0]![1].Properties.PolicyDocument.Statement.flatMap(actionsOf).sort();
}
