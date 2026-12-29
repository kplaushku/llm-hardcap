import type { IncomingHttpHeaders } from 'node:http';
import type { Demand, JsonObject } from './demand.ts';
import type { Usage } from './pricing.ts';

export interface Format {
  path: string;
  headers(apiKey: string | undefined, incoming: IncomingHttpHeaders): Record<string, string | undefined>;
  outgoing(body: JsonObject): JsonObject;
  measure(body: JsonObject, payload: string): Demand;
  usage(reported: unknown, demand: Demand): Usage | undefined;
  stream(body: JsonObject): StreamReader;
}

export interface StreamReader {
  reported: unknown;
  /** The reported usage is final only if this is true. */
  complete: boolean;
  /** Returns false if the client must not see the event. */
  read(data: string): boolean;
}

/** 0 if absent, NaN if invalid. */
export function tokenCount(value: unknown): number {
  if (value === undefined || value === null) return 0;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : Number.NaN;
}

export function validUsage(usage: Usage): Usage | undefined {
  return Object.values(usage).every((tokens) => tokens >= 0) ? usage : undefined;
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
