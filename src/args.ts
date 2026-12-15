/** 基于 registry Schema 的强类型 CLI 参数解析器。 */

import { CliError } from "./output.ts";
import { COMMANDS, GLOBAL_FLAGS, resolveCommandKey, type FlagSchema } from "./registry.ts";

export interface ParsedArgs {
  /** 位置参数（含命令与子命令） */
  pos: string[];
  /** 解析后的强类型 flag 字典 */
  flags: Record<string, string | number | boolean>;
  /** 匹配到的规范命令名（若识别出） */
  commandKey: string | null;
}

const BOOL_TRUE = new Set(["true", "1", "yes", "on"]);
const BOOL_FALSE = new Set(["false", "0", "no", "off"]);

function parseBoolLiteral(raw: string, flagName: string): boolean {
  const low = raw.toLowerCase();
  if (BOOL_TRUE.has(low)) return true;
  if (BOOL_FALSE.has(low)) return false;
  throw new CliError(`参数 --${flagName} 需要布尔值（true/false），收到: ${raw}`, {
    errType: "usage",
  });
}

function parseNumberLiteral(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!trimmed || Number.isNaN(Number(trimmed))) {
    throw new CliError(`参数 --${flagName} 需要数字，收到: ${raw}`, {
      errType: "usage",
    });
  }
  return Number(trimmed);
}

/** 根据前几个非 flag token 预先识别目标命令，以便加载其精确 flag Schema。 */
function detectCommandKey(argv: string[]): string | null {
  const globalLookup = new Map<string, FlagSchema>();
  for (const f of GLOBAL_FLAGS) {
    globalLookup.set(f.name, f);
    for (const a of f.aliases ?? []) globalLookup.set(a, f);
  }

  const headPos: string[] = [];
  let i = 0;
  while (i < argv.length && headPos.length < 2) {
    const tok = argv[i]!;
    if (tok === "--") break;
    if (tok.startsWith("--") || (tok.startsWith("-") && tok.length === 2)) {
      const stripped = tok.replace(/^-+/, "");
      const [name] = stripped.split("=", 1);
      const spec = globalLookup.get(name!);
      if (tok.includes("=")) {
        i += 1;
      } else if (spec && spec.type !== "boolean") {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    headPos.push(tok);
    i += 1;
  }

  if (headPos.length >= 2) {
    const two = resolveCommandKey(`${headPos[0]} ${headPos[1]}`);
    if (two) return two;
  }
  if (headPos.length >= 1) {
    const one = resolveCommandKey(headPos[0]!);
    if (one) return one;
    // 支持默认子命令：daemon -> daemon status, api -> api whoami, base/bitable -> base list
    if (headPos[0] === "daemon") return "daemon status";
    if (headPos[0] === "api") return "api whoami";
    if (headPos[0] === "base" || headPos[0] === "bitable") return "base list";
  }
  return null;
}

/** 将命令行 argv 按全局 + 命令 Schema 严格解析为位置参数与强类型 flags。 */
export function parseArgv(argv: string[]): ParsedArgs {
  const commandKey = detectCommandKey(argv);
  const cmdSpec = commandKey ? COMMANDS[commandKey] : undefined;

  const lookup = new Map<string, FlagSchema>();
  for (const f of [...GLOBAL_FLAGS, ...(cmdSpec?.flags ?? [])]) {
    lookup.set(f.name, f);
    for (const a of f.aliases ?? []) lookup.set(a, f);
  }

  const pos: string[] = [];
  const flags: Record<string, string | number | boolean> = {};

  let i = 0;
  let stopFlags = false;
  while (i < argv.length) {
    const tok = argv[i]!;
    if (stopFlags) {
      pos.push(tok);
      i += 1;
      continue;
    }
    if (tok === "--") {
      stopFlags = true;
      i += 1;
      continue;
    }

    // 短选项（-h / -v）
    if (tok.startsWith("-") && !tok.startsWith("--") && tok.length === 2) {
      const shortName = tok.slice(1);
      const spec = lookup.get(shortName);
      if (spec) {
        flags[spec.name] = true;
        i += 1;
        continue;
      }
      // 负数如 -1 作为位置参数
      pos.push(tok);
      i += 1;
      continue;
    }

    if (tok.startsWith("--") && tok.length > 2) {
      const body = tok.slice(2);
      const eqIdx = body.indexOf("=");
      const rawName = eqIdx !== -1 ? body.slice(0, eqIdx) : body;
      const inlineVal = eqIdx !== -1 ? body.slice(eqIdx + 1) : undefined;

      // 支持 --no-<boolFlag> 语法（若 rawName 本身未直接注册为 flag）
      let negated = false;
      let spec = lookup.get(rawName);
      if (!spec && rawName.startsWith("no-")) {
        const base = lookup.get(rawName.slice(3));
        if (base && base.type === "boolean") {
          spec = base;
          negated = true;
        }
      }

      if (!spec) {
        // 识别到明确命令时严格拒绝未知 flag，避免静默忽略拼写错误
        if (cmdSpec) {
          throw new CliError(`命令 '${commandKey}' 不支持参数 --${rawName}`, {
            errType: "usage",
            nextCommand: `feishu describe ${commandKey}`,
          });
        }
        // 未匹配具体命令（如 help/describe/未知域）时宽容解析
        if (inlineVal !== undefined) {
          flags[rawName] = inlineVal;
          i += 1;
        } else if (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) {
          flags[rawName] = argv[i + 1]!;
          i += 2;
        } else {
          flags[rawName] = true;
          i += 1;
        }
        continue;
      }

      if (spec.type === "boolean") {
        if (inlineVal !== undefined) {
          const parsed = parseBoolLiteral(inlineVal, rawName);
          flags[spec.name] = negated ? !parsed : parsed;
          i += 1;
        } else if (negated) {
          flags[spec.name] = false;
          i += 1;
        } else if (
          i + 1 < argv.length &&
          (BOOL_TRUE.has(argv[i + 1]!.toLowerCase()) ||
            BOOL_FALSE.has(argv[i + 1]!.toLowerCase())) &&
          (argv[i + 1]!.toLowerCase() === "true" || argv[i + 1]!.toLowerCase() === "false")
        ) {
          // 显式兼容 `--header false` / `--to true` 写法，且绝不误吞普通位置参数或下一个 `--flag`
          flags[spec.name] = parseBoolLiteral(argv[i + 1]!, spec.name);
          i += 2;
        } else {
          flags[spec.name] = true;
          i += 1;
        }
        continue;
      }

      // string / number 类型
      let valStr: string;
      if (inlineVal !== undefined) {
        valStr = inlineVal;
        i += 1;
      } else if (i + 1 < argv.length) {
        valStr = argv[i + 1]!;
        i += 2;
      } else {
        throw new CliError(`参数 --${rawName} 缺少取值`, {
          errType: "usage",
          nextCommand: commandKey ? `feishu describe ${commandKey}` : "feishu help",
        });
      }

      flags[spec.name] =
        spec.type === "number" ? parseNumberLiteral(valStr, spec.name) : valStr;
      continue;
    }

    pos.push(tok);
    i += 1;
  }

  return { pos, flags, commandKey };
}

/** 将 `doc prop` 的字符串值按属性名自动转为服务端期望的 boolean / number / string 类型。 */
export function coercePropValue(key: string, raw: string): boolean | number | string {
  const boolProps = new Set(["done", "folded", "hidden", "locked"]);
  const intProps = new Set(["seq_level"]);
  if (boolProps.has(key)) {
    return parseBoolLiteral(raw, key);
  }
  if (intProps.has(key)) {
    const n = parseNumberLiteral(raw, key);
    if (!Number.isInteger(n)) {
      throw new CliError(`属性 ${key} 需要整数，收到: ${raw}`, { errType: "usage" });
    }
    return n;
  }
  return raw;
}
