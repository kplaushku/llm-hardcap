/** Splits a stream into SSE events. Latin-1 keeps the bytes intact across chunks. */
export class EventCutter {
  rest = '';

  push(chunk: Buffer): string[] {
    const text = this.rest + chunk.toString('latin1');
    const events: string[] = [];
    let start = 0;
    for (const { index, 0: blankLine } of text.matchAll(/\r\n\r\n|\n\n|\r\r/g)) {
      const end = index + blankLine.length;
      events.push(text.slice(start, end));
      start = end;
    }
    this.rest = text.slice(start);
    return events;
  }
}

export function eventData(event: string): string {
  const lines = event.split(/\r\n|\n|\r/).filter((line) => line.startsWith('data:'));
  return lines.map((line) => line.slice('data:'.length).trim()).join('\n');
}
