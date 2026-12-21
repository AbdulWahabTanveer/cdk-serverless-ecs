import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { ClickEvent, ClickPublisher } from './clicks.js';

/** One message per click. At this service's volume batching would save little and add a buffer to lose on shutdown. */
export class SqsClickPublisher implements ClickPublisher {
  constructor(private readonly sqs: SQSClient, private readonly queueUrl: string) {}

  async publish(event: ClickEvent): Promise<void> {
    await this.sqs.send(new SendMessageCommand({ QueueUrl: this.queueUrl, MessageBody: JSON.stringify(event) }));
  }
}
