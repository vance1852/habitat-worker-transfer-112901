import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProgram } from '../src/parser.mjs';
import { JobLangError } from '../src/errors.mjs';

test('解析现有扁平行式源稿（兼容 fixtures/program.txt）', () => {
  const ast = parseProgram(`
let raw = buffer samples[12]
view left = raw[0:4]
view right = raw[4:8]
view check = raw[3:6]
job clean transfer left keep right
job index borrow check
return clean as owned
`);
  assert.equal(ast.buffers.get('raw').length, 12);
  assert.deepEqual(ast.views.get('check').span, [3, 6]);
  const clean = ast.jobs.find((j) => j.id === 'clean');
  assert.deepEqual(clean.ops.map((o) => `${o.op}:${o.view}`), ['transfer:left', 'keep:right']);
  assert.equal(ast.links[0].mode, 'owned');
});

test('解析花括号块、有界子作业与 suspend/release', () => {
  const ast = parseProgram(`
let raw = buffer samples[8]
view left = raw[0:4]
view right = raw[4:8]
target large copies 1
job polish modify left target large {
  subjob audit of polish copies 1 {
    borrow right
  }
}
job hold borrow left
suspend hold
release polish
`);
  const polish = ast.jobs.find((j) => j.id === 'polish');
  assert.equal(polish.target, 'large');
  assert.equal(polish.children[0].id, 'audit');
  assert.equal(polish.children[0].copies, 1);
  assert.deepEqual(polish.children[0].ops.map((o) => o.op), ['borrow']);
  assert.deepEqual(ast.links.map((l) => l.kind), ['suspend', 'release']);
});

test('语法错误携带行号列号', () => {
  assert.throws(
    () => parseProgram('let raw = buffer samples[8]\nview bad = raw[9:10]'),
    (err) => err instanceof JobLangError && /第 2 行/.test(err.message),
  );
  assert.throws(() => parseProgram('job only'), /作业标识|至少/);
  assert.throws(
    () => parseProgram('let raw = buffer samples[8]\nview x = raw[0:2]\njob j frobnicate x'),
    /第 3 行/,
  );
});

test('引用未声明视图或目标会报错', () => {
  assert.throws(
    () => parseProgram('let raw = buffer samples[8]\nview x = raw[0:2]\njob j borrow ghost'),
    /未声明的视图/,
  );
  assert.throws(
    () => parseProgram('let raw = buffer samples[8]\nview x = raw[0:2]\njob j borrow x target nowhere'),
    /未声明的目标/,
  );
});

test('视图越出缓冲长度被拒', () => {
  assert.throws(() => parseProgram('let raw = buffer samples[4]\nview x = raw[0:5]'), /越出缓冲/);
});
