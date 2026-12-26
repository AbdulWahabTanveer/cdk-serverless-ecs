#!/usr/bin/env node
import { App, Tags, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { STAGES, StageName } from '../lib/config';
import { buildStage } from '../lib/stage';

// cdk synth|diff|deploy -c stage=dev|prod [-c account=123456789012] [-c alarmEmail=...]
const app = new App();
const stage = (app.node.tryGetContext('stage') ?? 'dev') as StageName;
if (!STAGES[stage]) throw new Error(`Unknown stage "${stage}". Use dev or prod.`);
const config = STAGES[stage];

buildStage(app, config, { account: app.node.tryGetContext('account') ?? config.account, region: config.region });

Tags.of(app).add('project', 'cdk-serverless-ecs');
Tags.of(app).add('stage', stage);
Tags.of(app).add('managed-by', 'cdk');
Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
