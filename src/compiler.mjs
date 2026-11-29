// 编译器：区分视图相交与共底别名，按拷贝预算判断承诺的可用视图能否保留，
// 并把相互独立的作业排成可运行波次。冲突全部回溯源稿位置。
import { CompileConflict } from './errors.mjs';
import { overlaps, intersection, mergeRanges } from './spans.mjs';

const MUTATING = new Set(['modify', 'transfer']);

// 视图两两关系：相交（字节重叠）与共用底层缓冲（别名）是两件不同的事。
export function analyzeAliases(ast) {
  const views = [...ast.views.values()];
  const pairs = [];
  for (let i = 0; i < views.length; i += 1) {
    for (let j = i + 1; j < views.length; j += 1) {
      const a = views[i];
      const b = views[j];
      const sameBuffer = a.buffer === b.buffer;
      const hit = sameBuffer ? intersection(a.span, b.span) : null;
      pairs.push({
        a: a.name, b: b.name,
        sameBuffer,
        intersects: Boolean(hit),
        intersection: hit,
      });
    }
  }
  // 按底层缓冲分组：同一组内任何一次整缓冲移交都会波及全部别名。
  const aliasGroups = new Map();
  for (const v of views) {
    if (!aliasGroups.has(v.buffer)) aliasGroups.set(v.buffer, []);
    aliasGroups.get(v.buffer).push(v.name);
  }
  return { pairs, aliasGroups };
}

// 一个作业（或子作业）自身需要的拷贝数与受保护视图。
// 规则：
//   borrow   从不物化缓冲，需要 0 份拷贝；
//   modify   独占修改，若同缓冲仍有受保护视图，须克隆后修改，计 1 份；
//   transfer 移交底层 ArrayBuffer；只要同缓冲还有受保护视图，计 1 份拷贝
//            （无保护时直接零拷贝移交，但全部别名随之失效）。
function planNode(node, ast, scopeLabel) {
  const primary = node.ops.filter((o) => MUTATING.has(o.op) || o.op === 'borrow');
  const keeps = new Set(node.ops.filter((o) => o.op === 'keep').map((o) => o.view));
  // 本作业正在访问的视图由调度互斥保证，不属于“仍需在主线程保留”的集合。
  const touched = new Set(primary.map((o) => o.view));
  const conflicts = [];
  let copiesNeeded = 0;

  for (const op of primary) {
    const view = ast.views.get(op.view);
    // 同缓冲上承诺仍可用的视图：keep 显式保留，其余已登记视图默认保留；
    // 本作业自己正在访问的视图排除（互斥由调度波处理）。
    const protectedOnBuffer = [...ast.views.values()].filter(
      (v) => v.buffer === view.buffer && !touched.has(v.name),
    );

    if (op.op === 'borrow') {
      // 只读借阅不物化缓冲，拷贝需求为 0；并发互斥由调度波保证。
      continue;
    }

    const intersecting = protectedOnBuffer.filter((v) => overlaps(v.span, view.span));
    const aliased = protectedOnBuffer.filter((v) => !overlaps(v.span, view.span));

    if (op.op === 'modify') {
      if (intersecting.length > 0 && intersecting.some((v) => keeps.has(v.name))) {
        conflicts.push(new CompileConflict(
          `${scopeLabel} 的独占修改 ${view.name} 与显式 keep 的相交视图 ${intersecting.filter((v) => keeps.has(v.name)).map((v) => v.name).join('、')} 无法同时满足`,
          { loc: op.loc, kind: 'overlap-exclusive', buffer: view.buffer, views: [view.name, ...intersecting.map((v) => v.name)] },
        ));
      }
      // 同缓冲仍有任何受保护视图，克隆后修改即可，计 1 份拷贝。
      if (protectedOnBuffer.length > 0) copiesNeeded = Math.max(copiesNeeded, 1);
    }

    if (op.op === 'transfer') {
      if (intersecting.length > 0) {
        conflicts.push(new CompileConflict(
          `${scopeLabel} 移交 ${view.name} 的底层缓冲，但相交视图 ${intersecting.map((v) => v.name).join('、')} 承诺保留`,
          { loc: op.loc, kind: 'overlap-transfer', buffer: view.buffer, views: [view.name, ...intersecting.map((v) => v.name)] },
        ));
      }
      if (protectedOnBuffer.length > 0) {
        // 共底别名即便区间不相交，整缓冲移交也会使其失效，必须先克隆。
        copiesNeeded = Math.max(copiesNeeded, 1);
        if (aliased.length > 0) {
          conflicts.push(new CompileConflict(
            `${scopeLabel} 移交 ${view.name} 的底层缓冲会使共底别名 ${aliased.map((v) => v.name).join('、')} 同时失效，需拷贝保留`,
            { loc: op.loc, kind: 'alias-transfer', buffer: view.buffer, views: [view.name, ...aliased.map((v) => v.name)], needed: 1 },
          ));
        }
      }
    }
  }

  // 同一作业对同一视图既借又改本身即冲突。
  const seenAccess = new Map();
  for (const op of primary) {
    if (seenAccess.has(op.view)) {
      conflicts.push(new CompileConflict(
        `${scopeLabel} 对视图 ${op.view} 同时声明 ${seenAccess.get(op.view)} 与 ${op.op}`,
        { loc: op.loc, kind: 'double-access', views: [op.view] },
      ));
    }
    seenAccess.set(op.view, op.op);
  }

  return { copiesNeeded, conflicts, keeps };
}

function budgetOf(job, ast) {
  if (!job.target) return Number.POSITIVE_INFINITY;
  return ast.targets.get(job.target).copies;
}

// 调度：同视图访问构成依赖边；修改/移交与一切同视图访问互斥，借阅之间可并行。
function buildSchedule(ast, feasibility) {
  const jobs = ast.jobs;
  const viewHolders = new Map(); // view -> 仍持有、未收回的作业下标
  const edges = Array.from({ length: jobs.length }, () => new Set());
  const reasons = [];

  jobs.forEach((job, idx) => {
    const views = job.ops.filter((o) => o.op !== 'keep').map((o) => o.view);
    const isWriter = job.ops.some((o) => MUTATING.has(o.op));
    for (const v of views) {
      const holders = viewHolders.get(v) ?? [];
      for (const h of holders) {
        const holderJob = jobs[h];
        const holderWriter = holderJob.ops.some((o) => MUTATING.has(o.op));
        if (isWriter || holderWriter) {
          edges[idx].add(h);
          reasons.push({ from: idx, to: h, view: v, exclusive: isWriter || holderWriter });
        }
      }
      viewHolders.set(v, [...holders, idx]);
    }
    // return as owned/borrowed 之后视图才真正回到登记台，供后续作业取用。
    const link = ast.links.find((l) => l.kind === 'return' && l.job === job.id);
    if (link) viewHolders.clear();
  });

  // 贪心波次：每波放入彼此无依赖、且同缓冲访问相容的全部可运行作业。
  const remaining = new Set(jobs.map((_, i) => i));
  const waves = [];
  while (remaining.size > 0) {
    const wave = [];
    const usedViews = new Map();
    for (const idx of [...remaining].sort((a, b) => a - b)) {
      if ([...edges[idx]].some((d) => remaining.has(d))) continue;
      const job = jobs[idx];
      if (feasibility.get(job.id)?.status === 'conflict') continue;
      const writer = job.ops.some((o) => MUTATING.has(o.op));
      const clash = job.ops.some((o) => {
        if (o.op === 'keep') return false;
        const cur = usedViews.get(o.view);
        if (!cur) return false;
        return writer || cur.writer;
      });
      if (clash) continue; // 本波容不下，留待后续波次，不终止整轮扫描
      wave.push(idx);
      for (const o of job.ops) {
        if (o.op !== 'keep') usedViews.set(o.view, { writer });
      }
    }
    if (wave.length === 0) break; // 剩余作业全部冲突或依赖无法满足
    for (const idx of wave) remaining.delete(idx);
    waves.push(wave.map((idx) => jobs[idx].id));
  }

  const suspended = jobs
    .filter((_, i) => remaining.has(i))
    .map((j) => j.id);

  return { waves, edges, reasons, suspended };
}

export function compileProgram(ast) {
  const alias = analyzeAliases(ast);
  const feasibility = new Map();
  const allConflicts = [];

  for (const job of ast.jobs) {
    const budget = budgetOf(job, ast);
    const plan = planNode(job, ast, `作业 ${job.id}`);
    const conflicts = [...plan.conflicts];

    for (const child of job.children) {
      const childPlan = planNode(child, ast, `子作业 ${child.id}`);
      // 子作业只能在父作业给定的拷贝界限内物化缓冲。
      if (childPlan.copiesNeeded > child.copies) {
        conflicts.push(new CompileConflict(
          `有界子作业 ${child.id} 需要 ${childPlan.copiesNeeded} 份拷贝，超出界限 ${child.copies}`,
          {
            loc: child.loc, kind: 'subjob-budget',
            needed: childPlan.copiesNeeded, budget: child.copies,
            views: child.ops.map((o) => o.view),
          },
        ));
      }
      conflicts.push(...childPlan.conflicts);
    }

    const overBudget = plan.copiesNeeded > budget;
    if (overBudget) {
      conflicts.push(new CompileConflict(
        `作业 ${job.id} 保留承诺视图需要 ${plan.copiesNeeded} 份拷贝，目标 ${job.target} 仅允许 ${budget} 份`,
        {
          loc: job.loc, kind: 'copy-budget',
          buffer: [...new Set(job.ops.map((o) => ast.views.get(o.view).buffer))].join(','),
          needed: plan.copiesNeeded, budget,
          views: job.ops.map((o) => o.view),
        },
      ));
    }

    const status = conflicts.length > 0 ? 'conflict' : 'feasible';
    feasibility.set(job.id, {
      job: job.id, status,
      target: job.target, budget,
      copiesNeeded: plan.copiesNeeded,
      keeps: [...plan.keeps],
      conflicts,
      children: job.children.map((c) => ({ id: c.id, copies: c.copies, ops: c.ops.map((o) => `${o.op} ${o.view}`) })),
    });
    allConflicts.push(...conflicts);
  }

  const schedule = buildSchedule(ast, feasibility);

  return {
    aliasAnalysis: {
      pairs: alias.pairs,
      aliasGroups: [...alias.aliasGroups.entries()].map(([buffer, views]) => ({ buffer, views })),
      mergedProtectedRanges: mergedRangesReport(ast),
    },
    feasibility: [...feasibility.values()],
    conflicts: allConflicts,
    schedule,
  };
}

// 若真的发生移交，主线程上受影响的合并区间（用于运行时核对拷贝范围）。
function mergedRangesReport(ast) {
  const byBuffer = new Map();
  for (const v of ast.views.values()) {
    if (!byBuffer.has(v.buffer)) byBuffer.set(v.buffer, []);
    byBuffer.get(v.buffer).push(v.span);
  }
  return [...byBuffer.entries()].map(([buffer, ranges]) => ({
    buffer,
    ranges: mergeRanges(ranges),
  }));
}
