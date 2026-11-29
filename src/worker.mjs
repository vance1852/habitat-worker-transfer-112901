// 后台 Worker：接收主线程派发的观察片段，真实地用 transfer 列表移交 ArrayBuffer。
// misbehave 仅用于演练编辑台的事实核定，正常生产路径始终守信。
import { parentPort } from 'node:worker_threads';

if (!parentPort) throw new Error('该模块只能作为 Worker 线程运行');

parentPort.on('message', (msg) => {
  const {
    job, generation, mode, buffer, view, authorized,
    misbehave = null, echo,
  } = msg;
  // 进入 Worker 后从 ArrayBuffer 重建它实际拿到的视图。
  const bytes = new Uint8Array(buffer, view.byteOffset, view.byteLength);

  const baseReceipt = {
    job, workerGeneration: generation, mode,
    claimedSpan: authorized.slice(),
    transferredBack: false,
  };

  if (mode === 'borrow') {
    // 只读借阅：只回消息，从不移交缓冲（主线程缓冲始终可读）。
    if (misbehave === 'unauthorized-read') {
      // 故意声明一个超出授权视图的切片，由编辑台核定拒收。
      baseReceipt.claimedSpan = [authorized[0], authorized[1] + 1];
      baseReceipt.fault = 'unauthorized-read';
    }
    parentPort.postMessage({ ...baseReceipt, type: 'result', checksum: checksum(bytes) });
    return;
  }

  if (mode === 'modify') {
    // 独占修改：在 Worker 内改写首字节，再按 echo 决定是否把缓冲随消息退回。
    bytes[0] = (bytes[0] + 1) & 0xff;
    const back = { ...baseReceipt, type: 'returned', checksum: checksum(bytes) };
    if (echo) {
      // 被转移的 ArrayBuffer 必须出现在消息体中。
      back.buffer = buffer;
      back.transferredBack = true;
      parentPort.postMessage(back, [buffer]);
    } else {
      parentPort.postMessage(back);
    }
    return;
  }

  if (mode === 'transfer') {
    // 主线程已把底层缓冲移交过来；Worker 完成后再把同一块缓冲移回去。
    if (misbehave === 'overclaim') {
      baseReceipt.claimedSpan = [authorized[0], authorized[1] + 1];
      baseReceipt.fault = 'overclaim';
    }
    parentPort.postMessage(
      { ...baseReceipt, type: 'returned', transferredBack: true, buffer, checksum: checksum(bytes) },
      [buffer],
    );
  }
});

function checksum(bytes) {
  let sum = 0;
  for (const b of bytes) sum = (sum + b) % 65521;
  return sum;
}
