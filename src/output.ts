/** 统一 JSON 输出契约与结构化 CLI 异常。 */

export interface CliErrorOptions {
  errType?: string;
  subtype?: string;
  hint?: string;
  nextCommand?: string;
  exitCode?: number;
  details?: Record<string, unknown>;
}

/** 结构化 CLI 异常，携带错误类型、修复建议与下一步可执行命令。 */
export class CliError extends Error {
  readonly errType: string;
  readonly subtype: string;
  readonly hint: string;
  readonly nextCommand: string;
  readonly exitCode: number;
  readonly details?: Record<string, unknown>;

  constructor(message: string, opts: CliErrorOptions = {}) {
    super(message);
    this.name = "CliError";
    this.errType = opts.errType ?? "runtime";
    this.subtype = opts.subtype ?? "";
    this.hint = opts.hint ?? "";
    this.nextCommand = opts.nextCommand ?? "";
    this.exitCode = opts.exitCode ?? 1;
    this.details = opts.details;
  }
}

export interface OutputOptions {
  compact?: boolean;
  raw?: boolean;
  write?: (chunk: string) => void;
}

/** 格式化成功响应字符串（便于单测与 stdout 输出复用）。 */
export function formatOk(data: unknown, compact = false, raw = false): string {
  if (raw && typeof data === "string") {
    return data.endsWith("\n") ? data : `${data}\n`;
  }
  const payload = { ok: true, data };
  const json = compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2);
  return `${json}\n`;
}

/** 格式化错误响应字符串。 */
export function formatError(err: CliError, compact = false): string {
  const errObj: Record<string, unknown> = {
    type: err.errType,
    message: err.message,
  };
  if (err.subtype) errObj.subtype = err.subtype;
  if (err.hint) errObj.hint = err.hint;
  if (err.nextCommand) errObj.next_command = err.nextCommand;
  if (err.details && Object.keys(err.details).length > 0) errObj.details = err.details;

  const payload = { ok: false, error: errObj };
  const json = compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2);
  return `${json}\n`;
}

/** 输出标准成功响应。 */
export function emitOk(data: unknown, opts: OutputOptions = {}): void {
  const write = opts.write ?? ((s: string) => process.stdout.write(s));
  write(formatOk(data, Boolean(opts.compact), Boolean(opts.raw)));
}

/** 输出标准结构化错误，返回建议退出码（由 CLI 顶层决定退出）。 */
export function emitError(err: CliError, opts: OutputOptions = {}): number {
  const write = opts.write ?? ((s: string) => process.stdout.write(s));
  write(formatError(err, Boolean(opts.compact)));
  return err.exitCode;
}
