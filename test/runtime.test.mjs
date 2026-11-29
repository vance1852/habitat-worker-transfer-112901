import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProgram } from '../src/parser.mjs';
import { compileProgram } from '../src/compiler.mjs';
import {
  ObservationRegistry, Runner, Desk, replayReceipts, verifyReceipt, STATE,
} from '../src/runtime.mjs';
import { buildRegistry } from '../src/registry-loader.mjs';

const SRC = `
let raw = buffer samples[8]
view left = raw[0:4]
view right = raw[4:8]
let aux = buffer aux[4]
view auxPart = aux[0:4]
target large copies 1
job reader borrow left
job writer modify left target large
job mover transfer auxPart target large
`;

function setup(misbehaveFor = () => null, generationFor = () => 1) {
  const ast = parseProgram(SRC);
  const compiled = compileProgram(ast);
  const records = {
    buffer: [1, 2, 3, 4, 5, 6, 7, 8],
    views: { left: [0, 4], right: [4, 8] },
    newObservations: [{ buffer: 'aux', source: [20, 30, 40, 50], job: 'mover' }],
    jobs: [], receipts: [],
  };
  const registry = buildRegistry(records);
  registry.registerView('auxPart', 'aux', [0, 4]);
  const runner = new Runner(registry, ast, compiled, { misbehaveFor, generationFor });
  return { ast, compiled, registry, runner };
}

test('只读借阅不移交缓冲，主线程视图始终可读', async () => {
  const { registry, runner } = setup();
  const report = await runner.run();
  const borrowDispatch = report.facts.find((f) => f.kind === 'dispatch' && f.mode === 'borrow');
  assert.ok(borrowDispatch);
  // 借阅作业自身的回执只走软件消息退回，不携带硬件回收。
  assert.ok(report.facts.some((f) => f.kind === 'software-return' && f.job === borrowDispatch.job));
  const borrowReceipt = report.facts.find((f) => f.kind === 'receipt' && f.job === borrowDispatch.job);
  assert.equal(borrowReceipt.receipt.transferredBack, false);
  // 主线程底层缓冲始终存活、未因借阅被 detach。
  assert.equal(registry.buffers.get('samples').byteLength, 8);
  // right 别名从未被任何作业触碰，保持原值。
  assert.deepEqual([...registry.buffers.get('samples').slice(4)], [5, 6, 7, 8]);
});

test('独占修改在克隆上进行，回收后改动拼回且共底别名完好', async () => {
  const { registry, runner } = setup();
  const report = await runner.run();
  const reclaim = report.facts.find((f) => f.kind === 'hardware-reclaim' && f.spliced);
  assert.deepEqual(reclaim.spliced, [0, 4]);
  const bytes = [...registry.buffers.get('samples')];
  assert.equal(bytes[0], 2); // Worker 把首字节 +1
  assert.deepEqual(bytes.slice(4), [5, 6, 7, 8]); // right 别名未受影响
});

test('移交底层缓冲的事实：同缓冲别名先 detach，硬件回收后恢复', async () => {
  const { runner } = setup();
  const report = await runner.run();
  assert.ok(report.facts.some((f) => f.kind === 'dispatch' && f.mode === 'transfer' && f.view === 'auxPart'));
  assert.ok(report.facts.some((f) => f.kind === 'hardware-reclaim' && f.view === 'auxPart'));
  assert.ok(report.facts.some((f) => f.kind === 'hardware-recycle' && f.job === 'mover'));
  assert.ok(report.overview.reclaimed.some((e) => e.view === 'auxPart'));
});

test('Worker 回传未授权切片时被隔离，状态转为 fault-quarantined', async () => {
  const { runner } = setup((job) => (job === 'reader' ? 'unauthorized-read' : null));
  const report = await runner.run();
  const quarantined = report.overview.quarantined.find((e) => e.view === 'left');
  assert.ok(quarantined);
  assert.equal(quarantined.state, STATE.FAULT);
  const receipt = report.facts.find((f) => f.kind === 'receipt' && f.job === 'reader');
  assert.equal(receipt.verdict.accepted, false);
  assert.ok(receipt.verdict.problems.some((p) => p.code === 'out-of-authorization'));
});

test('越界声明的移交回执同样被拒收', async () => {
  const { runner } = setup((job) => (job === 'mover' ? 'overclaim' : null));
  const report = await runner.run();
  assert.ok(report.overview.quarantined.some((e) => e.view === 'auxPart'));
});

test('重启后送回旧代次结果被判 stale-generation', () => {
  const verdict = verifyReceipt(
    { job: 'reader', workerGeneration: 3, claimedSpan: [0, 4], type: 'result' },
    { job: 'reader', generation: 4, authorized: [0, 4], mode: 'borrow' },
  );
  assert.equal(verdict.accepted, false);
  assert.ok(verdict.problems.some((p) => p.code === 'stale-generation'));
});

test('离线复算 records 回执：越界与旧代次都拒收，守法的受理', () => {
  const records = {
    buffer: [1, 2, 3, 4, 5, 6, 7, 8],
    views: { left: [0, 4], right: [4, 8] },
    jobs: [
      { job: 'c1', workerGeneration: 3, view: 'left', required: 'transfer' },
      { job: 'c1', workerGeneration: 4, view: 'left', required: 'transfer' },
    ],
    receipts: [
      { job: 'c1', workerGeneration: 4, claimedSpan: [0, 5], type: 'result' },
      { job: 'c1', workerGeneration: 3, claimedSpan: [0, 4], type: 'returned' },
      { job: 'c1', workerGeneration: 4, claimedSpan: [0, 4], type: 'returned', transferredBack: true },
    ],
    newObservations: [],
  };
  const registry = buildRegistry(records);
  const { facts } = replayReceipts(registry, records);
  const verdicts = facts.filter((f) => f.kind === 'receipt').map((f) => f.verdict.accepted);
  assert.deepEqual(verdicts, [false, false, true]);
});

test('编辑台区分已收回、不可改与挂起三类片段', async () => {
  const ast = parseProgram(`
let raw = buffer samples[8]
view left = raw[0:4]
view right = raw[4:8]
target large copies 1
job w modify left target large
job h borrow right
suspend h
`);
  const compiled = compileProgram(ast);
  const registry = buildRegistry({
    buffer: [1, 2, 3, 4, 5, 6, 7, 8],
    views: { left: [0, 4], right: [4, 8] },
    newObservations: [], jobs: [], receipts: [],
  });
  const report = await new Runner(registry, ast, compiled).run();
  assert.ok(report.overview.reclaimed.some((e) => e.view === 'left'));
  assert.ok(report.overview.suspended.some((e) => e.view === 'right'));
});

test('导入下一份合成观察后可再跑，并查到授权范围与结果代次', async () => {
  const { registry, runner } = setup(null, () => 9);
  await runner.run();
  registry.importObservation({ buffer: 'aux', source: [21, 31, 41, 51], job: 'mover' });
  registry.registerView('auxPart2', 'aux', [0, 4]);
  const query = registry.queryJob('mover');
  assert.ok(query.length >= 1);
  assert.deepEqual(query[0].authorizedWrites[0].span, [0, 4]);
  assert.equal(query[0].authorizedWrites[0].generation, 9);
  assert.ok(query[0].results.every((r) => r.workerGeneration === 9));
});

test('Desk 在片段仍在外时再派发会挂起而不是覆盖状态', () => {
  const registry = new ObservationRegistry();
  registry.registerBuffer('b', Uint8Array.from([1, 2]));
  registry.registerView('v', 'b', [0, 2]);
  const desk = new Desk(registry);
  assert.equal(desk.dispatch('j1', 'v', 'borrow', 1), true);
  assert.equal(desk.state.get('v'), STATE.LOANED);
  assert.equal(desk.dispatch('j2', 'v', 'borrow', 1), false);
  assert.equal(desk.state.get('v'), STATE.SUSPENDED);
});
