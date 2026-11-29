// 合成观测作业语言（OJL, Observation Job Language）解析器。
// 行式语法，支持花括号块；视图偏移为字节、左闭右开。
import { JobLangError } from './errors.mjs';
import { makeSpan } from './spans.mjs';

const OPS = new Set(['borrow', 'modify', 'transfer']);

// 把源稿切成带位置的语句；花括号独立成语句，# 为注释。
function tokenize(source) {
  const lines = source.split(/\r?\n/);
  const statements = [];
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const raw = lines[i].replace(/#.*$/, '').trim();
    if (!raw) continue;
    // 让行尾 { 和独立 } 成为单独语句，同时记录首个真实 token 的列。
    const parts = raw.split(/(\{|\})/).map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      if (part === '{' || part === '}') {
        statements.push({ tokens: [part], line: lineNo, col: raw.indexOf(part) + 1 });
      } else {
        statements.push({ tokens: part.split(/\s+/), line: lineNo, col: lines[i].indexOf(part) + 1 });
      }
    }
  }
  return statements;
}

function parseBufferDecl(t, loc) {
  // let raw = buffer samples[12]（调用前已剥掉开头的 let）
  if (t[1] !== '=' || t[2] !== 'buffer' || t.length !== 4) {
    throw new JobLangError('缓冲声明形如 let <名称> = buffer <来源>[<长度>]', loc);
  }
  const m = /^([A-Za-z_]\w*)\[(\d+)\]$/.exec(t[3]);
  if (!m) throw new JobLangError(`非法缓冲声明 "${t[3]}"`, loc);
  return { name: t[0], source: m[1], length: Number(m[2]), loc };
}

function parseViewDecl(t, loc, buffers) {
  // view left = raw[0:4]（调用前已剥掉开头的 view）
  if (t[1] !== '=' || t.length !== 3) {
    throw new JobLangError('视图声明形如 view <名称> = <缓冲>[lo:hi)', loc);
  }
  const m = /^([A-Za-z_]\w*)\[(\d+):(\d+)\]$/.exec(t[2]);
  if (!m) throw new JobLangError(`非法视图区间 "${t[2]}"`, loc);
  if (!buffers.has(m[1])) throw new JobLangError(`视图引用了未声明的缓冲 "${m[1]}"`, loc);
  const buf = buffers.get(m[1]);
  const span = makeSpan(Number(m[2]), Number(m[3]));
  if (span[1] > buf.length) {
    throw new JobLangError(`视图 ${t[0]} 越出缓冲 ${m[1]} 的长度 ${buf.length}`, loc);
  }
  return { name: t[0], buffer: m[1], span, loc };
}

function parseOp(tokens, loc, start = 0) {
  // transfer left / borrow check / modify left / keep right
  const op = tokens[start];
  if (!OPS.has(op) && op !== 'keep') {
    throw new JobLangError(`未知作业子句 "${op}"，允许 borrow/modify/transfer/keep`, loc);
  }
  const views = tokens.slice(start + 1);
  if (views.length === 0) throw new JobLangError(`子句 ${op} 后至少需要一个视图名`, loc);
  return views.map((v) => ({ op, view: v, loc }));
}

// 解析 job 头部及（可能存在的）花括号块，返回 job 节点与消费后的下标。
function parseJob(statement, statements, idx, targets) {
  const t = statement.tokens;
  const loc = { line: statement.line, col: statement.col };
  // job <id> ...
  const id = t[1];
  if (!id) throw new JobLangError('job 缺少作业标识', loc);
  const job = { id, target: null, ops: [], children: [], loc, block: false };
  // target 可出现在头部任意位置：job polish modify left target large
  const targetAt = t.indexOf('target');
  if (targetAt !== -1) {
    job.target = t[targetAt + 1];
    if (!job.target || !targets.has(job.target)) {
      throw new JobLangError(`作业 ${id} 引用了未声明的目标 "${job.target}"`, loc);
    }
    t.splice(targetAt, 2);
  }
  // 行式子句：job clean transfer left keep right
  if (t.length > 2) {
    let k = 2;
    while (k < t.length) {
      const kw = t[k];
      if (!OPS.has(kw) && kw !== 'keep') {
        throw new JobLangError(`作业 ${id} 中无法识别的子句 "${kw}"`, loc);
      }
      // 收集到下一个关键字之前的视图名。
      let end = k + 1;
      while (end < t.length && !OPS.has(t[end]) && t[end] !== 'keep') end += 1;
      const views = t.slice(k + 1, end);
      if (views.length === 0) throw new JobLangError(`子句 ${kw} 后至少需要一个视图名`, loc);
      for (const view of views) job.ops.push({ op: kw, view, loc });
      k = end;
    }
  }
  // 块体
  const next = statements[idx + 1];
  if (next && next.tokens[0] === '{') {
    job.block = true;
    let depth = 1;
    let k = idx + 2;
    for (; k < statements.length && depth > 0; k += 1) {
      const st = statements[k];
      const tok = st.tokens;
      if (tok[0] === '{') { depth += 1; continue; }
      if (tok[0] === '}') { depth -= 1; continue; }
      const subLoc = { line: st.line, col: st.col };
      if (tok[0] === 'subjob') {
        // subjob audit of clean copies 1 { ... }
        const ofAt = tok.indexOf('of');
        const copiesAt = tok.indexOf('copies');
        if (ofAt === -1 || copiesAt === -1) {
          throw new JobLangError('有界子作业形如 subjob <名称> of <父作业> copies <n>', subLoc);
        }
        const child = {
          id: tok[1], parent: tok[ofAt + 1],
          copies: Number(tok[copiesAt + 1]), ops: [], children: [], loc: subLoc, block: false,
        };
        if (!Number.isInteger(child.copies) || child.copies < 0) {
          throw new JobLangError(`子作业 ${child.id} 的拷贝界限必须是非负整数`, subLoc);
        }
        if (copiesAt + 2 !== tok.length || !statements[k + 1] || statements[k + 1].tokens[0] !== '{') {
          throw new JobLangError(`子作业 ${child.id} 缺少花括号块`, subLoc);
        }
        let d2 = 1;
        k += 1; // 指向被拆成独立语句的 '{'
        for (k = k + 1; k < statements.length && d2 > 0; k += 1) {
          const innerSt = statements[k];
          const inner = innerSt.tokens;
          if (inner[0] === '{') { d2 += 1; continue; }
          if (inner[0] === '}') { d2 -= 1; continue; }
          child.ops.push(...parseOp(inner, { line: innerSt.line, col: innerSt.col }));
        }
        k -= 1;
        job.children.push(child);
      } else if (OPS.has(tok[0]) || tok[0] === 'keep') {
        job.ops.push(...parseOp(tok, subLoc));
      } else {
        throw new JobLangError(`作业 ${id} 块内无法识别的语句 "${tok[0]}"`, subLoc);
      }
    }
    return { job, nextIdx: k };
  }
  return { job, nextIdx: idx + 1 };
}

export function parseProgram(source) {
  const statements = tokenize(source.toString());
  const ast = { buffers: new Map(), views: new Map(), targets: new Map(), jobs: [], links: [] };
  const jobIds = new Set();

  for (let i = 0; i < statements.length; i += 1) {
    const st = statements[i];
    const t = st.tokens;
    const loc = { line: st.line, col: st.col };
    switch (t[0]) {
      case '{':
      case '}':
        throw new JobLangError('花括号没有匹配的作业块', loc);
      case 'let': {
        const b = parseBufferDecl(t.slice(1), loc);
        if (ast.buffers.has(b.name)) throw new JobLangError(`缓冲 ${b.name} 重复声明`, loc);
        ast.buffers.set(b.name, b);
        break;
      }
      case 'view': {
        const v = parseViewDecl(t.slice(1), loc, ast.buffers);
        if (ast.views.has(v.name)) throw new JobLangError(`视图 ${v.name} 重复声明`, loc);
        ast.views.set(v.name, v);
        break;
      }
      case 'target': {
        // target small copies 0
        if (t.length !== 4 || t[2] !== 'copies' || !Number.isInteger(Number(t[3])) || Number(t[3]) < 0) {
          throw new JobLangError('目标声明形如 target <名称> copies <非负整数>', loc);
        }
        ast.targets.set(t[1], { name: t[1], copies: Number(t[3]), loc });
        break;
      }
      case 'job': {
        const { job, nextIdx } = parseJob(st, statements, i, ast.targets);
        if (jobIds.has(job.id)) throw new JobLangError(`作业 ${job.id} 重复声明`, loc);
        jobIds.add(job.id);
        ast.jobs.push(job);
        i = nextIdx - 1;
        break;
      }
      case 'return': {
        // return clean as owned
        if (t.length !== 4 || t[2] !== 'as' || !['owned', 'borrowed'].includes(t[3])) {
          throw new JobLangError('收回声明形如 return <作业> as owned|borrowed', loc);
        }
        ast.links.push({ kind: 'return', job: t[1], mode: t[3], loc });
        break;
      }
      case 'release':
        if (t.length !== 2) throw new JobLangError('release 声明形如 release <作业>', loc);
        ast.links.push({ kind: 'release', job: t[1], loc });
        break;
      case 'suspend':
        if (t.length !== 2) throw new JobLangError('suspend 声明形如 suspend <作业>', loc);
        ast.links.push({ kind: 'suspend', job: t[1], loc });
        break;
      default:
        throw new JobLangError(`无法识别的语句开头 "${t[0]}"`, loc);
    }
  }

  validateReferences(ast);
  return ast;
}

function validateReferences(ast) {
  const seen = new Set();
  const checkView = (name, loc) => {
    if (!ast.views.has(name)) throw new JobLangError(`引用了未声明的视图 "${name}"`, loc);
  };
  for (const job of ast.jobs) {
    if (seen.has(job.id)) throw new JobLangError(`作业 ${job.id} 重复声明`, job.loc);
    seen.add(job.id);
    const opKinds = new Set(job.ops.map((o) => o.op));
    if (![...opKinds].some((k) => OPS.has(k))) {
      throw new JobLangError(`作业 ${job.id} 至少需要 borrow/modify/transfer 中的一个子句`, job.loc);
    }
    for (const o of job.ops) checkView(o.view, o.loc);
    for (const child of job.children) {
      if (child.parent !== job.id) {
        throw new JobLangError(`子作业 ${child.id} 声明的父作业 ${child.parent} 与所在块不符`, child.loc);
      }
      if (!child.ops.some((o) => OPS.has(o.op))) {
        throw new JobLangError(`子作业 ${child.id} 缺少 borrow/modify/transfer 子句`, child.loc);
      }
      for (const o of child.ops) checkView(o.view, o.loc);
    }
  }
  for (const link of ast.links) {
    if (!seen.has(link.job)) throw new JobLangError(`生命周期声明引用了不存在的作业 "${link.job}"`, link.loc);
  }
}
