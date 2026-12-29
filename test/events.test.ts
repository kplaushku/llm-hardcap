import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { EventCutter, eventData } from '../src/events.ts';

test('events are the same however the bytes are cut into chunks', () => {
  for (const newline of ['\n', '\r\n', '\r']) {
    const events = ['event: a\ndata: {"text":"日本"}\n\n', ': comment\n\n', 'data: 1\ndata: 2\n\n', 'data: unfinished'];
    const bytes = Buffer.from(events.join('').replaceAll('\n', newline));
    fc.assert(
      fc.property(fc.array(fc.nat(bytes.length)), (cuts) => {
        const cutter = new EventCutter();
        const edges = [0, ...cuts.sort((a, b) => a - b), bytes.length];
        const complete = edges.slice(1).flatMap((end, i) => cutter.push(bytes.subarray(edges[i], end)));
        assert.equal(complete.length, 3);
        assert.deepEqual(complete.map(eventData).slice(1), ['', '1\n2']);
        assert.deepEqual(Buffer.from(complete.join('') + cutter.rest, 'latin1'), bytes);
      }),
    );
  }
});
