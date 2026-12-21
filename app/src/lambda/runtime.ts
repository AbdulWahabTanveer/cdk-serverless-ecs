// Shared by every function: Powertools logger, metrics and tracer, AWS clients created once per
// execution environment (outside the handler, so warm invocations reuse connections), and a wrapper
// that does what the Powertools middleware would do without pulling in middy.
import { Logger } from '@aws-lambda-powertools/logger';
import { Metrics, MetricUnit } from '@aws-lambda-powertools/metrics';
import { Tracer } from '@aws-lambda-powertools/tracer';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Context } from 'aws-lambda';
import { LinkStore } from '../core/store.js';

export const logger = new Logger();
export const metrics = new Metrics();
export const tracer = new Tracer();

export const dynamodb = tracer.captureAWSv3Client(new DynamoDBClient({}));
export const documentClient = DynamoDBDocumentClient.from(dynamodb, { marshallOptions: { removeUndefinedValues: true } });

export function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export const store = () => new LinkStore(documentClient, env('TABLE_NAME'));
export const count = (metric: string) => metrics.addMetric(metric, MetricUnit.Count, 1);

/** Adds the Lambda context to logs, a traced handler subsegment, cold-start annotations, and flushes metrics. */
export function instrument<E, R>(fn: (event: E, context: Context) => Promise<R>) {
  return async (event: E, context: Context): Promise<R> => {
    logger.addContext(context);
    metrics.captureColdStartMetric(context.functionName);
    const segment = tracer.getSegment();
    const subsegment = segment?.addNewSubsegment(`## ${process.env._HANDLER ?? 'handler'}`);
    if (subsegment) tracer.setSegment(subsegment);
    tracer.annotateColdStart();
    tracer.addServiceNameAnnotation();
    try {
      return await fn(event, context);
    } catch (err) {
      tracer.addErrorAsMetadata(err as Error);
      logger.error('invocation failed', { error: err as Error });
      throw err;
    } finally {
      subsegment?.close();
      if (segment) tracer.setSegment(segment);
      metrics.publishStoredMetrics();
    }
  };
}
