import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProgram } from '../src/parser.mjs';
import { compileProgram, analyzeAliases } from '../src/compiler.mjs';

function compile(src) {
  return compileProgram(parseProgram(src));
}

test('区分视图相交与共用同一底层缓冲', () => {
  const result = compile(`
let raw = buffer samples[12]
view left = raw[0:4]
view right = raw[4:8]
view check = raw[3:6]
job j borrow check
`);
  const lr = result.aliasAnalysis.pairs.find((p) => p.a === 'left' && p.b === 'right');
  assert.equal(lr.sameBuffer, true);
  assert.equal(lr.intersects, false);
  const lc = result.aliasAnalysis.pairs.find((p) => p.a === 'left' && p.b === 'check');
  assert.equal(lc.intersects, true);
  assert.deepEqual(lc.intersection, [3, 4]);
  assert.deepEqual(result.aliasAnalysis.aliasGroups[0].views.sort(), ['check', 'left', 'right']);
});

test('零拷贝目标下移交共底缓冲暴露冲突并指出源行', () => {
  const result = compile(`
let raw = buffer samples[12]
view left = raw[0:4]
view right = raw[4:8]
target small copies 0
job clean transfer left keep right target small
`);
  const f = result.feasibility[0];
  assert.equal(f.status, 'conflict');
  const kinds = f.conflicts.map((c) => c.kind);
  assert.ok(kinds.includes('alias-transfer'));
  assert.ok(kinds.includes('copy-budget'));
  assert.equal(f.conflicts[0].loc.line, 6);
  assert.ok(f.conflicts.some((c) => c.needed === 1 && c.budget === 0));
});

test('同一作业在拷贝预算为 1 的目标上可克隆保留别名', () => {
  const result = compile(`
let raw = buffer samples[8]
view left = raw[0:4]
view right = raw[4:8]
target large copies 1
job polish modify left target large
`);
  assert.equal(result.feasibility[0].status, 'feasible');
  assert.equal(result.feasibility[0].copiesNeeded, 1);
});

test('借阅不需要任何拷贝', () => {
  const result = compile(`
let raw = buffer samples[8]
view left = raw[0:2]
view right = raw[2:4]
target small copies 0
job j borrow left target small
`);
  assert.equal(result.feasibility[0].status, 'feasible');
  assert.equal(result.feasibility[0].copiesNeeded, 0);
});

test('有界子作业超出拷贝界限时定位到子作业行', () => {
  const result = compile(`
let raw = buffer samples[8]
view left = raw[0:4]
view right = raw[4:8]
target large copies 2
job parent modify left target large {
  subjob child of parent copies 0 {
    modify right
  }
}
`);
  const f = result.feasibility[0];
  const sub = f.conflicts.find((c) => c.kind === 'subjob-budget');
  assert.ok(sub);
  assert.equal(sub.budget, 0);
  assert.equal(sub.loc.line, 7);
});

test('相互独立、可确证的作业仍生成可运行安排，冲突作业不污染波次', () => {
  const result = compile(`
let raw = buffer samples[12]
view left = raw[0:4]
view right = raw[4:8]
let aux = buffer aux[4]
view auxPart = aux[0:2]
target small copies 0
target large copies 1
job blocked transfer left keep right target small
job ok borrow auxPart target large
`);
  assert.deepEqual(result.schedule.waves, [['ok']]);
  assert.ok(result.schedule.suspended.includes('blocked'));
});

test('同视图的修改与借阅被拆到不同波次', () => {
  const result = compile(`
let raw = buffer samples[8]
view left = raw[0:4]
target large copies 1
job writer modify left target large
job reader borrow left
`);
  assert.equal(result.schedule.waves.length, 2);
});

test('analyzeAliases 标注不同缓冲为独立', () => {
  const ast = parseProgram(`
let a = buffer a[4]
let b = buffer b[4]
view x = a[0:2]
view y = b[0:2]
job j borrow x
`);
  const alias = analyzeAliases(ast);
  const pair = alias.pairs.find((p) => p.a === 'x' && p.b === 'y');
  assert.equal(pair.sameBuffer, false);
  assert.equal(pair.intersects, false);
});
