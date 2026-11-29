// 把合成观察记录（records.json 同构数据）装入登记台，并支持追加导入下一份观察。
// ast 可选：传入时按作业语言声明的独立缓冲视图名补登记，使程序与记录对齐。
import { ObservationRegistry } from './runtime.mjs';

export function buildRegistry(records, ast = null) {
  const registry = new ObservationRegistry();
  registry.registerBuffer('samples', Uint8Array.from(records.buffer), 'primary');
  for (const [name, span] of Object.entries(records.views)) {
    registry.registerView(name, 'samples', span);
  }
  // 独立观察（records.independent / newObservations 指向 aux 缓冲）。
  for (const obs of records.newObservations ?? []) {
    registry.importObservation(obs);
    const [lo, hi] = records.independent?.view ?? [0, obs.source.length];
    const span = records.independent?.buffer === obs.buffer ? [lo, hi] : [0, obs.source.length];
    registry.registerView(`${obs.job}-view`, obs.buffer, span);
  }
  // 按程序声明补齐独立缓冲上的视图名（如 auxPart）。
  if (ast) {
    for (const view of ast.views.values()) {
      if (view.buffer !== 'samples' && registry.buffers.has(view.buffer) && !registry.views.has(view.name)) {
        registry.registerView(view.name, view.buffer, view.span);
      }
    }
  }
  return registry;
}

// 从已登记观察查实际写入的授权范围与结果代次（CLI/测试共用）。
export function summarizeRegistry(registry) {
  return {
    buffers: [...registry.buffers.entries()].map(([name, bytes]) => ({
      name, bytes: bytes.byteLength, detached: bytes.byteLength === 0,
    })),
    views: [...registry.views.values()],
    imports: registry.imports.map((i) => ({
      job: i.job, buffer: i.buffer, generation: i.generation,
      authorizedWrites: i.authorizedWrites,
      resultGenerations: i.results.map((r) => r.workerGeneration),
    })),
  };
}
