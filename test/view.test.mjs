import test from 'node:test';
import assert from 'node:assert/strict';
import { transcriptOf } from '../public/view.js';

const base = Date.parse('2026-12-17T10:00:00Z');
const iso = offset => new Date(base + offset).toISOString();
const entry = (id, offset, message) => ({ type: 'message', id, timestamp: iso(offset), message });
const user = (timestamp = base) => ({ role: 'user', content: 'Do the task', timestamp });
const reply = (timestamp = base + 1000, extra = {}) => ({ role: 'assistant', content: [{ type: 'text', text: 'Done' }], timestamp, stopReason: 'stop', ...extra });
const view = entries => ({ entries, completed: [], tools: [], busy: false });

test('history timing comes from Pi UTC data, spans tools, and survives serialization', () => {
  const snapshot = view([
    entry('u1', 0, user(base - 60000)), // queued a minute before Pi consumes it
    entry('a1', 2000, reply(base + 1000, { stopReason: 'toolUse', durationMs: 1000,
      content: [{ type: 'toolCall', id: 'tool', name: 'bash', arguments: {} }] })),
    entry('t1', 7000, { role: 'toolResult', toolCallId: 'tool', toolName: 'bash', content: [] }),
    entry('a2', 10500, reply(base + 7000, { durationMs: 3000 })),
    entry('u2', 20000, user(base + 20000)),
    entry('a3', 25000, reply(base + 21000)), // legacy response: persistence time is the end
  ]);
  const before = structuredClone(snapshot);
  const items = transcriptOf(snapshot);
  assert.equal(items[0].startedAt, iso(0));
  assert.equal(items.find(item => item.key === 'a1').finishedAt, undefined);
  assert.equal(items.find(item => item.key === 'a2').finishedAt, iso(10000));
  assert.equal(items.find(item => item.key === 'a2').durationMs, 10000);
  assert.equal(items.find(item => item.key === 'u2').startedAt, iso(20000));
  assert.equal(items.at(-1).finishedAt, iso(25000));
  assert.equal(items.at(-1).durationMs, 5000);
  assert.deepEqual(transcriptOf(JSON.parse(JSON.stringify(snapshot))), items);
  assert.deepEqual(snapshot, before, 'projection never mutates Pi data');
});

test('active replies and tool iterations do not claim the task has finished', () => {
  const snapshot = view([entry('u', 0, user()), entry('a', 5000, reply())]);
  snapshot.busy = true;
  assert.equal(transcriptOf(snapshot).at(-1).finishedAt, undefined);
  snapshot.busy = false;
  snapshot.timing = { running: true };
  assert.equal(transcriptOf(snapshot).at(-1).finishedAt, undefined);
  snapshot.timing.running = false;
  snapshot.streaming = reply(base + 6000, { durationMs: 1000 });
  assert.equal(transcriptOf(snapshot).at(-1).finishedAt, undefined);
  delete snapshot.streaming;
  snapshot.entries[1].message.stopReason = 'toolUse';
  assert.equal(transcriptOf(snapshot).at(-1).finishedAt, undefined);
});

test('live final response uses Pi duration before persistence, without making up legacy finish times', () => {
  const snapshot = view([entry('u', 0, user())]);
  snapshot.completed = [reply(base + 1000, { durationMs: 2000 })];
  assert.equal(transcriptOf(snapshot).at(-1).finishedAt, iso(3000));
  delete snapshot.completed[0].durationMs;
  assert.equal(transcriptOf(snapshot).at(-1).finishedAt, undefined);
  snapshot.entries[0].timestamp = 'invalid';
  snapshot.entries[0].message.timestamp = undefined;
  assert.equal(transcriptOf(snapshot)[0].startedAt, undefined);
});

test('aborts belong to their reply and do not become errors on subsequent work', () => {
  const snapshot = view([
    entry('u1', 0, user()),
    entry('a1', 5000, reply(base + 1000, { stopReason: 'aborted', errorMessage: 'This operation was aborted' })),
    entry('u2', 10000, user(base + 10000)),
    entry('a2', 15000, reply(base + 11000)),
  ]);
  const items = transcriptOf(snapshot);
  const stopped = items.find(item => item.key === 'a1');
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.error, '');
  assert.equal(stopped.finishedAt, iso(5000));
  assert.equal(stopped.durationMs, 5000);
  assert.equal(items.at(-1).stopped, false);
  assert.equal(items.at(-1).error, '');
});
