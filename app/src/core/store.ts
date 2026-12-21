import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { newCode } from './codes.js';
import type { DayCount } from './clicks.js';
import { epochSeconds } from './days.js';
import { TABLE, keys } from './schema.js';

export interface Link {
  readonly code: string;
  readonly url: string;
  readonly createdAt: string;
  readonly expiresAt?: string;
  readonly clicks: number;
  readonly uniques: number;
}

export interface DayStats {
  readonly day: string;
  readonly clicks: number;
  readonly uniques: number;
}

export interface Report {
  readonly day: string;
  readonly generatedAt: string;
  readonly top: { code: string; clicks: number; uniques: number }[];
}

const DAY_STATS_RETENTION_DAYS = 400;  // a year of daily history plus slack, then TTL removes it
const VISITOR_MARK_RETENTION_DAYS = 2; // only needed until the day is over
const CREATE_ATTEMPTS = 3;

/** All DynamoDB access for the service. One instance per process; the client is reused across calls. */
export class LinkStore {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create(url: string, ttlDays?: number): Promise<Link> {
    const now = this.now();
    const expires = ttlDays ? new Date(now.getTime() + ttlDays * 86_400_000) : undefined;
    for (let attempt = 1; ; attempt++) {
      const link: Link = {
        code: newCode(), url, createdAt: now.toISOString(), clicks: 0, uniques: 0,
        ...(expires ? { expiresAt: expires.toISOString() } : {}),
      };
      try {
        await this.db.send(new PutCommand({
          TableName: this.tableName,
          Item: { ...keys.link(link.code), ...link, ...(expires ? { [TABLE.ttlAttribute]: epochSeconds(expires) } : {}) },
          // A code is never reused, even after its link expired: old short links must not start pointing elsewhere.
          ConditionExpression: 'attribute_not_exists(pk)',
        }));
        return link;
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException && attempt < CREATE_ATTEMPTS) continue;
        throw err;
      }
    }
  }

  async get(code: string): Promise<Link | undefined> {
    const { Item } = await this.db.send(new GetCommand({ TableName: this.tableName, Key: keys.link(code) }));
    return Item ? toLink(Item) : undefined;
  }

  isExpired(link: Link): boolean {
    return !!link.expiresAt && link.expiresAt <= this.now().toISOString();
  }

  /** The link and its most recent days in one Query: 'DAY#...' sorts before 'LINK', so descending order returns the link first. */
  async stats(code: string, days = 30): Promise<{ link: Link; days: DayStats[] } | undefined> {
    const { Items = [] } = await this.db.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': keys.link(code).pk },
      ScanIndexForward: false,
      Limit: days + 1,
    }));
    const linkItem = Items.find((i) => i.sk === 'LINK');
    if (!linkItem) return undefined;
    return {
      link: toLink(linkItem),
      days: Items.filter((i) => String(i.sk).startsWith('DAY#'))
        .map((i) => ({ day: String(i.sk).slice(4), clicks: Number(i.clicks ?? 0), uniques: Number(i.uniques ?? 0) })),
    };
  }

  /** True the first time a visitor is seen for a link on a day. */
  async markVisitor(code: string, day: string, visitor: string): Promise<boolean> {
    try {
      await this.db.send(new PutCommand({
        TableName: this.tableName,
        Item: { ...keys.visitor(code, day, visitor), [TABLE.ttlAttribute]: dayEpoch(day) + VISITOR_MARK_RETENTION_DAYS * 86_400 },
        ConditionExpression: 'attribute_not_exists(pk)',
      }));
      return true;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return false;
      throw err;
    }
  }

  /** Adds a batch's counts for one link and day: the day item (which feeds the byDay index) and the link's totals. */
  async addClicks(count: DayCount): Promise<void> {
    await this.db.send(new UpdateCommand({
      TableName: this.tableName,
      Key: keys.day(count.code, count.day),
      UpdateExpression: 'ADD clicks :c, uniques :u SET #g = :g, #code = :code, #ttl = :ttl',
      ExpressionAttributeNames: { '#g': TABLE.byDayIndex.partitionKey, '#code': 'code', '#ttl': TABLE.ttlAttribute },
      ExpressionAttributeValues: {
        ':c': count.clicks, ':u': count.uniques, ':g': keys.dayIndex(count.day), ':code': count.code,
        ':ttl': dayEpoch(count.day) + DAY_STATS_RETENTION_DAYS * 86_400,
      },
    }));
    try {
      await this.db.send(new UpdateCommand({
        TableName: this.tableName,
        Key: keys.link(count.code),
        UpdateExpression: 'ADD clicks :c, uniques :u',
        // Never resurrect a link that was deleted or has expired out of the table.
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':c': count.clicks, ':u': count.uniques },
      }));
    } catch (err) {
      if (!(err instanceof ConditionalCheckFailedException)) throw err;
    }
  }

  /** Freezes the top links of a day into one item, so reading a report is a single GetItem. */
  async buildDailyReport(day: string, limit = 10): Promise<Report> {
    const { Items = [] } = await this.db.send(new QueryCommand({
      TableName: this.tableName,
      IndexName: TABLE.byDayIndex.name,
      KeyConditionExpression: '#g = :g',
      ExpressionAttributeNames: { '#g': TABLE.byDayIndex.partitionKey },
      ExpressionAttributeValues: { ':g': keys.dayIndex(day) },
      ScanIndexForward: false,
      Limit: limit,
    }));
    const report: Report = {
      day,
      generatedAt: this.now().toISOString(),
      top: Items.map((i) => ({ code: String(i.code), clicks: Number(i.clicks ?? 0), uniques: Number(i.uniques ?? 0) })),
    };
    await this.db.send(new PutCommand({ TableName: this.tableName, Item: { ...keys.report(day), ...report } }));
    return report;
  }

  async report(day: string): Promise<Report | undefined> {
    const { Item } = await this.db.send(new GetCommand({ TableName: this.tableName, Key: keys.report(day) }));
    if (!Item) return undefined;
    return { day: String(Item.day), generatedAt: String(Item.generatedAt), top: (Item.top ?? []) as Report['top'] };
  }
}

const dayEpoch = (day: string) => epochSeconds(new Date(`${day}T00:00:00Z`));

function toLink(item: Record<string, unknown>): Link {
  return {
    code: String(item.code),
    url: String(item.url),
    createdAt: String(item.createdAt),
    ...(item.expiresAt ? { expiresAt: String(item.expiresAt) } : {}),
    clicks: Number(item.clicks ?? 0),
    uniques: Number(item.uniques ?? 0),
  };
}
