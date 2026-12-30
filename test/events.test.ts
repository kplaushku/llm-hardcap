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

test('a blank line may mix line endings', () => {
  for (const separator of ['\n\r\n', '\r\n\n', '\r\r\n', '\n\r', '\r\n\r']) {
    const cutter = new EventCutter();
    const events = [...cutter.push(Buffer.from(`data: 1${separator}`)), ...cutter.finish()];
    assert.deepEqual(events.map(eventData), ['1'], JSON.stringify(separator));
    assert.equal(events.join(''), `data: 1${separator}`);
  }
});

test('mixed line endings survive any chunking, and a split CRLF is one ending', () => {
  const bytes = Buffer.from('data: 1\n\r\ndata: 2\r\r\ndata: 3\r\n\r\ndata: unfinished');
  fc.assert(
    fc.property(fc.array(fc.nat(bytes.length)), (cuts) => {
      const cutter = new EventCutter();
      const edges = [0, ...cuts.sort((a, b) => a - b), bytes.length];
      const complete = edges.slice(1).flatMap((end, i) => cutter.push(bytes.subarray(edges[i], end)));
      assert.deepEqual(complete.map(eventData), ['1', '2', '3']);
      assert.deepEqual(Buffer.from(complete.join('') + cutter.rest, 'latin1'), bytes);
    }),
  );
});
