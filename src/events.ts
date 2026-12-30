/** Splits a stream into SSE events. Latin-1 keeps the bytes intact across chunks. */
export class EventCutter {
  rest = '';

  push(chunk: Buffer): string[] {
    const text = this.rest + chunk.toString('latin1');
    const events: string[] = [];
    let start = 0;
    // a blank line ends an event, and its two line endings need not match;
    // a CR before an LF is part of that CRLF, not an ending of its own
    for (const { index, 0: blankLine } of text.matchAll(/(?:\r\n|\n|\r(?!\n)){2}/g)) {
      const end = index + blankLine.length;
      // a trailing CR may be half of a CRLF that the next chunk completes
      if (end === text.length && text.endsWith('\r')) break;
      events.push(text.slice(start, end));
      start = end;
    }
    this.rest = text.slice(start);
    return events;
  }

  /** The last event, if the stream ended without a blank line after it. */
  finish(): string[] {
    const rest = this.rest;
    this.rest = '';
    return rest ? [rest] : [];
  }
}

export function eventData(event: string): string {
  const lines = event.split(/\r\n|\n|\r/).filter((line) => line.startsWith('data:'));
  return lines.map((line) => line.slice('data:'.length).trim()).join('\n');
}
