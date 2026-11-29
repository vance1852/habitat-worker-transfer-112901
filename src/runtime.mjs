// 本地线程执行与编辑台：据实际消息核定移交、等待、退回与硬件回收事实，
// 维护每个登记片段的真实状态，并支持导入下一份合成观察后重跑。
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = join(HERE, 'worker.mjs');
const POOL_SIZE = 4;

// ---------------------------------------------------------------------------
// 观察登记台：登记缓冲/片段，记录每次实际写入的授权范围与结果代次。
// ---------------------------------------------------------------------------
export class ObservationRegistry {
  constructor() {
    this.buffers = new Map(); // name -> Uint8Array（持有底层 ArrayBuffer）
    this.views = new Map();   // name -> { name, buffer, span, generation }
    this.imports = [];
    this.counter = 0;
  }

  registerBuffer(name, bytes, source = 'primary') {
    this.buffers.set(name, bytes);
    this.counter += 1;
    return this.counter;
  }

  registerView(name, bufferName, span, generation = this.counter) {
    const buf = this.buffers.get(bufferName);
    if (!buf) throw new Error(`缓冲 ${bufferName} 尚未登记`);
    if (span[1] > buf.byteLength) throw new Error(`视图 ${name} 越出缓冲 ${bufferName}`);
    this.views.set(name, { name, buffer: bufferName, span: [...span], generation });
    return this.views.get(name);
  }

  // 导入下一份合成观察：同一缓冲名按新代次再登记，旧片段的结果代次保留可查。
  importObservation(obs) {
    this.counter += 1;
    const generation = this.counter;
    const bytes = Uint8Array.from(obs.source);
    this.buffers.set(obs.buffer, bytes);
    const entry = { ...obs, generation, authorizedWrites: [], results: [] };
    this.imports.push(entry);
    return generation;
  }

  recordAuthorizedWrite(job, viewName, mode, span, generation) {
    this.imports.forEach((i) => {
      if (i.job === job) i.authorizedWrites.push({ job, view: viewName, mode, span: [...span], generation });
    });
  }

  recordResult(job, receipt, verdict) {
    this.imports.forEach((i) => {
      if (i.job === job) i.results.push({ ...receipt, verdict });
    });
  }

  // 从已登记观察查某作业实际写入的授权范围与结果代次。
  queryJob(job) {
    const found = this.imports.filter((i) => i.job === job);
    return found.map((i) => ({
      buffer: i.buffer, generation: i.generation,
      authorizedWrites: i.authorizedWrites,
      results: i.results,
    }));
  }

  get backingBuffer() {
    return this.buffers;
  }
}

// ---------------------------------------------------------------------------
// 回执核定（纯函数，离线复算与在线运行共用）。
// 三类事实必须与实际消息一致：授权范围、结果代次、移交状态。
// ---------------------------------------------------------------------------
export function verifyReceipt(receipt, expectation) {
  const problems = [];
  const span = receipt.claimedSpan;
  if (!Array.isArray(span) || span.length !== 2 || span[0] < expectation.authorized[0] || span[1] > expectation.authorized[1]) {
    problems.push({
      code: 'out-of-authorization',
      detail: `声明范围 [${span}] 超出授权 [${expectation.authorized}]`,
    });
  }
  if (receipt.workerGeneration !== expectation.generation) {
    problems.push({
      code: 'stale-generation',
      detail: `回执代次 ${receipt.workerGeneration} 与当前作业代次 ${expectation.generation} 不符（疑似重启后送回旧作业结果）`,
    });
  }
  if (receipt.job !== expectation.job) {
    problems.push({ code: 'wrong-job', detail: `回执作业 ${receipt.job} 与期望 ${expectation.job} 不符` });
  }
  // 仅当回执显式声明了移交事实却未兑现时才判错；旧代次记录无此字段视为事实未知。
  const needsTransfer = expectation.mode === 'transfer';
  if (needsTransfer && receipt.transferredBack === false) {
    problems.push({ code: 'missing-transfer', detail: '移交作业未随消息退回底层缓冲' });
  }
  return {
    accepted: problems.length === 0,
    problems,
    quarantine: problems.some((p) => p.code === 'out-of-authorization'),
  };
}

// ---------------------------------------------------------------------------
// 编辑台：片段状态机 + 事实台账。
// ---------------------------------------------------------------------------
const STATE = Object.freeze({
  REGISTERED: 'registered',       // 可在主线程继续编辑
  LOANED: 'loaned',               // 只读借阅在外，不可改
  EXCLUSIVE: 'exclusive',         // 独占修改在外，不可读改
  HARDWARE_TRANSFERRED: 'hardware-transferred', // 底层缓冲已移交，全部别名不可读
  RETURNED: 'returned',           // 已真正收回，可继续编辑
  FAULT: 'fault-quarantined',     // 越权切片，隔离待人工处理
  SUSPENDED: 'suspended',         // 只能挂起等新 Worker
  RELEASED: 'released',           // 已放弃，不再登记
});

export class Desk {
  constructor(registry) {
    this.registry = registry;
    this.state = new Map();
    this.facts = [];
    for (const name of registry.views.keys()) this.state.set(name, STATE.REGISTERED);
  }

  note(fact) {
    this.facts.push({ seq: this.facts.length + 1, at: new Date().toISOString(), ...fact });
  }

  dispatch(jobId, viewName, mode, generation) {
    const view = this.registry.views.get(viewName);
    const cur = this.state.get(viewName);
    // 已在外或已隔离的片段不能再次派发；隔离态保持故障标记，仅登记挂起事实。
    if ([STATE.EXCLUSIVE, STATE.HARDWARE_TRANSFERRED, STATE.LOANED, STATE.FAULT].includes(cur)) {
      if (cur !== STATE.FAULT) this.state.set(viewName, STATE.SUSPENDED);
      this.note({ kind: 'suspend', job: jobId, view: viewName, from: cur });
      return false;
    }
    const next = mode === 'borrow' ? STATE.LOANED
      : mode === 'modify' ? STATE.EXCLUSIVE
        : STATE.HARDWARE_TRANSFERRED;
    this.state.set(viewName, next);
    // 整缓冲移交会波及同一底层缓冲的全部别名。
    if (mode === 'transfer') {
      for (const [name, v] of this.registry.views) {
        if (v.buffer === view.buffer && name !== viewName && this.state.get(name) === STATE.REGISTERED) {
          this.state.set(name, STATE.HARDWARE_TRANSFERRED);
          this.note({ kind: 'alias-detached', job: jobId, view: name, buffer: view.buffer });
        }
      }
    }
    this.registry.recordAuthorizedWrite(jobId, viewName, mode, view.span, generation);
    this.note({ kind: 'dispatch', job: jobId, view: viewName, mode, generation, authorized: [...view.span] });
    return true;
  }

  settle(jobId, viewName, receipt, expectation, returnedBuffer) {
    const verdict = verifyReceipt(receipt, expectation);
    this.note({
      kind: 'receipt', job: jobId, view: viewName,
      receipt, verdict,
      waitingObserved: true,
    });
    if (!verdict.accepted) {
      this.state.set(viewName, STATE.FAULT);
      this.note({ kind: 'quarantine', job: jobId, view: viewName, problems: verdict.problems });
      this.registry.recordResult(jobId, receipt, verdict);
      return verdict;
    }
    const view = this.registry.views.get(viewName);
    if (returnedBuffer) {
      if (expectation.mode === 'modify') {
        // 退回的是视图大小的克隆：物化一份完整缓冲副本，再把改动拼回授权区间，
        // 共底别名因此仍然成立（这正是编译期计入的那 1 份拷贝）。
        const full = this.registry.buffers.get(view.buffer).slice();
        full.set(new Uint8Array(returnedBuffer), view.span[0]);
        this.registry.buffers.set(view.buffer, full);
        this.note({ kind: 'hardware-reclaim', job: jobId, view: viewName, buffer: view.buffer, spliced: view.span });
      } else {
        // transfer：同一块底层 ArrayBuffer 真实回到主线程。
        this.registry.buffers.set(view.buffer, new Uint8Array(returnedBuffer));
        this.note({ kind: 'hardware-reclaim', job: jobId, view: viewName, buffer: view.buffer });
      }
    } else {
      this.note({ kind: 'software-return', job: jobId, view: viewName });
    }
    this.state.set(viewName, STATE.RETURNED);
    // 共底别名随缓冲回收一并恢复可读。
    for (const [name, v] of this.registry.views) {
      if (v.buffer === view.buffer && this.state.get(name) === STATE.HARDWARE_TRANSFERRED) {
        this.state.set(name, STATE.RETURNED);
      }
    }
    this.registry.recordResult(jobId, receipt, verdict);
    return verdict;
  }

  suspend(viewName, jobId) {
    this.state.set(viewName, STATE.SUSPENDED);
    this.note({ kind: 'suspend', job: jobId, view: viewName });
  }

  release(viewName, jobId) {
    this.state.set(viewName, STATE.RELEASED);
    this.note({ kind: 'release', job: jobId, view: viewName });
  }

  // 编辑台视图：哪些真正收回、哪些仍不能改、哪些只能挂起。
  overview() {
    const groups = {
      reclaimed: [], notEditable: [], suspended: [], editable: [], quarantined: [],
    };
    for (const [name, s] of this.state) {
      const view = this.registry.views.get(name);
      const entry = { view: name, state: s, buffer: view.buffer, span: view.span };
      if (s === STATE.RETURNED) groups.reclaimed.push(entry);
      else if (s === STATE.FAULT) groups.quarantined.push(entry);
      else if (s === STATE.SUSPENDED) groups.suspended.push(entry);
      else if (s === STATE.REGISTERED) groups.editable.push(entry);
      else groups.notEditable.push(entry);
    }
    return groups;
  }
}

// ---------------------------------------------------------------------------
// 运行器：按编译波次用有界 Worker 池真实派发。
// ---------------------------------------------------------------------------
export class Runner {
  constructor(registry, ast, compiled, options = {}) {
    this.registry = registry;
    this.ast = ast;
    this.compiled = compiled;
    this.desk = new Desk(registry);
    this.poolSize = options.poolSize ?? POOL_SIZE;
    this.generationFor = options.generationFor ?? (() => (this.generation ??= 1));
    this.misbehaveFor = options.misbehaveFor ?? (() => null);
    this.echoModify = options.echoModify ?? true;
  }

  async run() {
    const feasible = new Set(
      this.compiled.feasibility.filter((f) => f.status === 'feasible').map((f) => f.job),
    );
    for (const wave of this.compiled.schedule.waves) {
      const runnable = wave.filter((id) => feasible.has(id));
      await this.#runWave(runnable);
    }
    for (const link of this.ast.links) {
      const job = this.ast.jobs.find((j) => j.id === link.job);
      const viewName = job.ops.find((o) => o.op !== 'keep')?.view;
      if (!viewName) continue;
      if (link.kind === 'suspend') this.desk.suspend(viewName, link.job);
      if (link.kind === 'release') this.desk.release(viewName, link.job);
    }
    return {
      facts: this.desk.facts,
      overview: this.desk.overview(),
      conflicts: this.compiled.conflicts.map((c) => ({
        message: c.message, kind: c.kind, line: c.loc?.line ?? null, views: c.views,
      })),
    };
  }

  async #runWave(jobIds) {
    const queue = [...jobIds];
    const workers = Array.from({ length: Math.min(this.poolSize, Math.max(1, queue.length)) }, () =>
      new Worker(WORKER_PATH));
    try {
      let cursor = 0;
      const pump = async (worker) => {
        while (cursor < queue.length) {
          const idx = cursor;
          cursor += 1;
          await this.#runJob(worker, queue[idx]);
        }
      };
      await Promise.all(workers.map(pump));
    } finally {
      await Promise.all(workers.map((w) => w.terminate()));
      for (const jobId of jobIds) {
        this.desk.note({ kind: 'hardware-recycle', job: jobId, reason: 'worker-terminated' });
      }
    }
  }

  #runJob(worker, jobId) {
    return new Promise((resolve, reject) => {
      const job = this.ast.jobs.find((j) => j.id === jobId);
      const op = job.ops.find((o) => o.op !== 'keep');
      const view = this.registry.views.get(op.view);
      const generation = this.generationFor(jobId);
      const dispatched = this.desk.dispatch(jobId, op.view, op.op, generation);
      if (!dispatched) return resolve();

      const finish = (message) => {
        worker.removeListener('error', onError);
        const mode = op.op;
        const returned = message.transferredBack ? (message.buffer ?? null) : null;
        const verdict = this.desk.settle(
          jobId, op.view, message,
          { job: jobId, generation, authorized: view.span, mode },
          returned,
        );
        resolve(verdict);
      };
      const onMessage = (message) => finish(message);
      const onError = (err) => {
        this.desk.note({ kind: 'worker-error', job: jobId, error: err.message });
        reject(err);
      };
      worker.once('message', onMessage);
      worker.once('error', onError);

      const payload = this.#buildPayload(job, op, view, generation);
      worker.postMessage(payload.message, payload.transferList);
    });
  }

  #buildPayload(job, op, view, generation) {
    const target = this.registry.buffers.get(view.buffer);
    const misbehave = this.misbehaveFor(job.id, op.view);
    const common = {
      job: job.id, generation, mode: op.op,
      authorized: [...view.span],
      view: { byteOffset: view.span[0], byteLength: view.span[1] - view.span[0] },
      misbehave,
    };
    if (op.op === 'borrow') {
      // 借阅：不进入 transfer 列表，主线程缓冲保持可读。
      return {
        message: { ...common, buffer: target.buffer, echo: false },
        transferList: [],
      };
    }
    if (op.op === 'modify') {
      // 有受保护别名时克隆；预算为 0 的冲突作业不会进入运行波。
      const clone = target.slice(view.span[0], view.span[1]);
      return {
        message: { ...common, buffer: clone.buffer, echo: this.echoModify },
        transferList: this.echoModify ? [clone.buffer] : [],
      };
    }
    // transfer：底层 ArrayBuffer 真实移交，同缓冲别名在主线程立即 detach。
    return {
      message: { ...common, buffer: target.buffer, echo: true },
      transferList: [target.buffer],
    };
  }
}

// ---------------------------------------------------------------------------
// 离线复算：不启动线程，仅据 records.json 的回执核定事实（用于跨重启对账）。
// ---------------------------------------------------------------------------
export function replayReceipts(registry, records) {
  const desk = new Desk(registry);
  const latestGen = new Map();
  for (const j of records.jobs ?? []) {
    latestGen.set(j.job, Math.max(latestGen.get(j.job) ?? 0, j.workerGeneration));
  }
  const viewByJob = new Map();
  for (const j of records.jobs ?? []) viewByJob.set(j.job, j.view);

  for (const receipt of records.receipts ?? []) {
    const viewName = viewByJob.get(receipt.job);
    const view = registry.views.get(viewName);
    if (!view) {
      desk.note({ kind: 'receipt', job: receipt.job, receipt, verdict: { accepted: false, problems: [{ code: 'unknown-view' }] } });
      continue;
    }
    const mode = receipt.type === 'result' ? 'borrow' : 'transfer';
    const expectation = {
      job: receipt.job,
      generation: latestGen.get(receipt.job),
      authorized: view.span,
      mode,
    };
    const verdict = verifyReceipt(receipt, expectation);
    desk.note({ kind: 'receipt', job: receipt.job, view: viewName, receipt, verdict, source: 'offline-replay' });
    if (verdict.accepted) desk.state.set(viewName, STATE.RETURNED);
    else desk.state.set(viewName, STATE.FAULT);
  }
  return { facts: desk.facts, overview: desk.overview() };
}

export { STATE };
