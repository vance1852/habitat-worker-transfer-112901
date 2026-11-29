#!/usr/bin/env node
// 命令行：
//   node src/cli.mjs compile [资料目录]            解析 + 编译，输出冲突与调度波
//   node src/cli.mjs run [资料目录]                本地 Worker 线程真实执行
//   node src/cli.mjs replay [资料目录]             仅据 records 回执离线核定
//   node src/cli.mjs inspect [资料目录]            登记台授权范围与结果代次
// 资料目录默认 fixtures，须含 program.txt / records.json / manifest.json。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseProgram } from './parser.mjs';
import { compileProgram } from './compiler.mjs';
import { Runner, replayReceipts, STATE } from './runtime.mjs';
import { buildRegistry, summarizeRegistry } from './registry-loader.mjs';

async function load(folder) {
  const manifest = JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8'));
  const source = await readFile(join(folder, 'program.txt'));
  const recordsBytes = await readFile(join(folder, 'records.json'));
  for (const [name, bytes] of [['program.txt', source], ['records.json', recordsBytes]]) {
    if (createHash('sha256').update(bytes).digest('hex') !== manifest[name]) {
      throw new Error('资料原始字节与清单不符 ' + name);
    }
  }
  return { source, records: JSON.parse(recordsBytes.toString()) };
}

function printCompile(result) {
  console.log('== 视图关系（相交 ≠ 共底）==');
  for (const p of result.aliasAnalysis.pairs) {
    const tags = [p.sameBuffer ? '共用底层缓冲' : '独立缓冲', p.intersects ? `相交 ${JSON.stringify(p.intersection)}` : '不相交'];
    console.log(`  ${p.a} ↔ ${p.b}: ${tags.join('，')}`);
  }
  console.log('== 别名组（整缓冲移交波及全组）==');
  for (const g of result.aliasAnalysis.aliasGroups) {
    console.log(`  缓冲 ${g.buffer}: ${g.views.join('、')}`);
  }
  console.log('== 作业可行性 ==');
  for (const f of result.feasibility) {
    const budget = Number.isFinite(f.budget) ? f.budget : '不限';
    console.log(`  ${f.job} [${f.status}] 目标=${f.target ?? '默认'} 预算=${budget} 需要拷贝=${f.copiesNeeded}`);
    for (const c of f.conflicts) {
      console.log(`    ✗ ${c.kind} @ 第${c.loc?.line ?? '?'}行: ${c.message}`);
    }
  }
  console.log('== 可运行安排（波次）==');
  result.schedule.waves.forEach((w, i) => console.log(`  波 ${i + 1}: ${w.join('、') || '（空）'}`));
  if (result.schedule.suspended.length) {
    console.log(`  挂起: ${result.schedule.suspended.join('、')}`);
  }
}

async function main() {
  const [command = 'compile', folder = 'fixtures'] = process.argv.slice(2);
  const { source, records } = await load(folder);
  const ast = parseProgram(source);
  const compiled = compileProgram(ast);

  if (command === 'compile') {
    printCompile(compiled);
    return;
  }

  const registry = buildRegistry(records);

  if (command === 'replay') {
    const report = replayReceipts(registry, records);
    console.log('== 离线回执核定 ==');
    for (const f of report.facts.filter((x) => x.kind === 'receipt')) {
      const tag = f.verdict.accepted ? '✓ 受理' : '✗ 拒收';
      const codes = f.verdict.problems?.map((p) => p.code).join(',') || '';
      console.log(`  ${tag} 作业=${f.receipt.job} 代次=${f.receipt.workerGeneration} 声明=${JSON.stringify(f.receipt.claimedSpan)} ${codes}`);
    }
    console.log('== 编辑台状态 ==');
    console.log(JSON.stringify(report.overview, null, 2));
    return;
  }

  if (command === 'inspect') {
    console.log(JSON.stringify(summarizeRegistry(buildRegistry(records, ast)), null, 2));
    return;
  }

  if (command === 'run') {
    const registry = buildRegistry(records, ast);
    // 用 records 中的最新代次驱动 Worker。
    const gen = new Map();
    for (const j of records.jobs ?? []) gen.set(j.job, j.workerGeneration);
    const runner = new Runner(registry, ast, compiled, {
      generationFor: (jobId) => gen.get(jobId) ?? 1,
      misbehaveFor: () => null,
    });
    const report = await runner.run();
    console.log('== 事实台账 ==');
    for (const f of report.facts) console.log(`  ${String(f.seq).padStart(2)}. ${f.kind} ${JSON.stringify(withoutAt(f))}`);
    console.log('== 编辑台状态 ==');
    console.log(JSON.stringify(report.overview, null, 2));
    console.log('== 编译冲突（未派发）==');
    for (const c of report.conflicts) console.log(`  ✗ 第${c.line ?? '?'}行 ${c.kind}: ${c.message}`);
    return;
  }

  throw new Error(`未知命令 ${command}，可用 compile|run|replay|inspect`);
}

function withoutAt(fact) {
  const { at, seq, ...rest } = fact;
  return rest;
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
