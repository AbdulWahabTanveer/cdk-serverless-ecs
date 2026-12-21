import { MetricUnit } from '@aws-lambda-powertools/metrics';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { recordClicks } from '../core/record-clicks.js';
import { instrument, logger, metrics, store } from './runtime.js';

// SQS consumer for the click queue. The event source mapping has ReportBatchItemFailures on, so only
// the failed messages go back to the queue (and, after maxReceiveCount, to the DLQ).
const links = store();

export const handler = instrument(async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const failed = await recordClicks(links, event.Records.map((r) => ({ messageId: r.messageId, body: r.body })), logger);
  metrics.addMetric('ClicksRecorded', MetricUnit.Count, event.Records.length - failed.length);
  if (failed.length) metrics.addMetric('ClicksFailed', MetricUnit.Count, failed.length);
  return { batchItemFailures: failed.map((itemIdentifier) => ({ itemIdentifier })) };
});
