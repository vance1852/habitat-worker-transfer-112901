import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';

test("不相交视图仍共享底层数组，返回证据含越界声明与旧代次。", async () => {
  const { records } = await readInput();
  assert.equal(records.views.left[1], records.views.right[0]);
  assert.ok(records.views.check[0] < records.views.left[1]);
  assert.equal(records.jobs[0].job, records.jobs[1].job);
  assert.ok(records.receipts[0].claimedSpan[1] > records.views.left[1]);
  const { MessageChannel, receiveMessageOnPort } = await import('node:worker_threads');
  const { port1, port2 } = new MessageChannel();
  try {
    const original = Uint8Array.from(records.buffer);
    const left = original.subarray(...records.views.left);
    const right = original.subarray(...records.views.right);
    port1.postMessage(left, [left.buffer]);
    assert.equal(right.byteLength, 0);
    assert.deepEqual([...receiveMessageOnPort(port2).message], records.buffer.slice(...records.views.left));
  } finally {
    port1.close();
    port2.close();
  }
});
