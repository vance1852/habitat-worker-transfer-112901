// 作业语言与编译期错误：全部携带源稿位置，便于指出冲突源。
export class JobLangError extends Error {
  constructor(message, loc) {
    super(loc ? `第 ${loc.line} 行第 ${loc.col} 列: ${message}` : message);
    this.name = 'JobLangError';
    this.loc = loc ?? null;
  }
}

// 编译冲突：除位置外记录冲突类别与涉及的视图/缓冲，供编辑台归类。
export class CompileConflict extends Error {
  constructor(message, { loc, kind, buffer = null, views = [], needed = null, budget = null }) {
    super(message);
    this.name = 'CompileConflict';
    this.loc = loc ?? null;
    this.kind = kind;
    this.buffer = buffer;
    this.views = views;
    this.needed = needed;
    this.budget = budget;
  }
}
