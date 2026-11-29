// 区间一律为字节偏移、左闭右开 [lo, hi)，与交换约定一致。

export function makeSpan(lo, hi) {
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 0 || hi < lo) {
    throw new Error(`非法区间 [${lo}, ${hi})`);
  }
  return [lo, hi];
}

// 两个视图区间是否相交（字节层面有重叠）。
export function overlaps(a, b) {
  return a[0] < b[1] && b[0] < a[1];
}

// 是否共用同一个底层缓冲（即使区间不相交）。
export function sharesBuffer(va, vb) {
  return va.buffer === vb.buffer;
}

// outer 是否完整包含 inner。
export function contains(outer, inner) {
  return outer[0] <= inner[0] && inner[1] <= outer[1];
}

export function intersection(a, b) {
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  return lo < hi ? [lo, hi] : null;
}

// 把若干区间合并为互不相交的区间组；组号即最少需要物化的独立缓冲区数。
export function mergeRanges(ranges) {
  const sorted = ranges.map((r) => [...r]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) {
      last[1] = Math.max(last[1], r[1]);
    } else {
      out.push([...r]);
    }
  }
  return out;
}

export function spanLength(s) {
  return s[1] - s[0];
}
