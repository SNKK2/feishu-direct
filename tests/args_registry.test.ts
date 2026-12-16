import { describe, expect, test } from "bun:test";
import { coercePropValue, parseArgv } from "../src/args.ts";
import { runCli } from "../src/cli.ts";
import { VERSION } from "../src/index.ts";
import { COMMANDS, DOMAINS, buildHelp, resolveCommandKey } from "../src/registry.ts";

async function invokeCli(argv: string[]): Promise<{ code: number; out: string; json?: any }> {
  let out = "";
  const code = await runCli(argv, { write: (s) => (out += s) });
  let json: any;
  try {
    json = JSON.parse(out);
  } catch {
    json = undefined;
  }
  return { code, out, json };
}

describe("参数解析器与自省注册表", () => {
  test("回归修复：doc quote --container 不会吞掉后续 --text", () => {
    const parsed = parseArgv(["doc", "quote", "DocTok", "--container", "--text", "引用内容"]);
    expect(parsed.commandKey).toBe("doc quote");
    expect(parsed.pos).toEqual(["doc", "quote", "DocTok"]);
    expect(parsed.flags.container).toBe(true);
    expect(parsed.flags.text).toBe("引用内容");
  });

  test("回归修复：doc table --header false / --no-header / --header=false 正确关闭表头", () => {
    expect(parseArgv(["doc", "table", "Tok", "--header", "false"]).flags.header).toBe(false);
    expect(parseArgv(["doc", "table", "Tok", "--header=false"]).flags.header).toBe(false);
    expect(parseArgv(["doc", "table", "Tok", "--no-header"]).flags.header).toBe(false);
    expect(parseArgv(["doc", "table", "Tok", "--header", "true"]).flags.header).toBe(true);
  });

  test("回归修复：doc prop 按属性名强类型转换 bool / int / string", () => {
    expect(coercePropValue("folded", "true")).toBe(true);
    expect(coercePropValue("done", "false")).toBe(false);
    expect(coercePropValue("locked", "1")).toBe(true);
    expect(coercePropValue("seq_level", "2")).toBe(2);
    expect(coercePropValue("align", "center")).toBe("center");
    expect(() => coercePropValue("seq_level", "abc")).toThrow();
    expect(() => coercePropValue("folded", "maybe")).toThrow();
  });

  test("严格校验未知 flag、缺失取值与非法数字", () => {
    expect(() => parseArgv(["doc", "heading", "Tok", "--unknown-flag", "1"])).toThrow();
    expect(() => parseArgv(["doc", "heading", "Tok", "--level"])).toThrow();
    expect(() => parseArgv(["doc", "heading", "Tok", "--level", "NaN"])).toThrow();
  });

  test("命令别名可解析回规范命令且全部 4 大精炼域均在 registry 登记", () => {
    expect(DOMAINS.map((d) => d.domain)).toEqual(["daemon", "api", "doc", "base"]);
    expect(resolveCommandKey("login")).toBe("login");
    expect(resolveCommandKey("init")).toBe("init");
    expect(resolveCommandKey("setup")).toBe("init");
    expect(resolveCommandKey("doc set")).toBe("doc write");
    expect(resolveCommandKey("doc img")).toBe("doc image");
    expect(resolveCommandKey("doc attach")).toBe("doc file");
    expect(resolveCommandKey("doc create-http")).toBe("doc new");
    expect(resolveCommandKey("doc todo-check")).toBe("doc done");
    expect(resolveCommandKey("doc comment")).toBe("doc comments");
    expect(resolveCommandKey("doc add-comment")).toBe("doc comment-add");
    expect(resolveCommandKey("doc reply")).toBe("doc comment-reply");
    expect(resolveCommandKey("doc like")).toBe("doc comment-react");
    expect(resolveCommandKey("doc comment-like")).toBe("doc comment-react");
    expect(resolveCommandKey("doc resolve-comment")).toBe("doc comment-resolve");
    expect(resolveCommandKey("base ls")).toBe("base list");
    expect(resolveCommandKey("bitable list")).toBe("base list");
    expect(resolveCommandKey("bitable rows")).toBe("base records");
    expect(resolveCommandKey("bitable add")).toBe("base record-add");
    expect(Object.keys(COMMANDS).length).toBeGreaterThanOrEqual(46);
    expect(buildHelp("api").commands).toHaveProperty("api whoami");
    expect(buildHelp("api").commands).toHaveProperty("api tree");
    expect(buildHelp("doc").commands).toHaveProperty("doc comments");
    expect(buildHelp("doc").commands).toHaveProperty("doc comment-add");
    expect(buildHelp("doc").commands).toHaveProperty("doc comment-reply");
    expect(buildHelp("doc").commands).toHaveProperty("doc comment-react");
    expect(buildHelp("doc").commands).toHaveProperty("doc import");
    expect(buildHelp("base").commands).toHaveProperty("base list");
    expect(buildHelp("base").commands).toHaveProperty("base records");
    expect(buildHelp("bitable").domain).toBe("base");

    // 校验 doc like 别名与 --remove 布尔标志解析
    const reactParsed = parseArgv([
      "doc",
      "like",
      "DocTok",
      "--comment",
      "cid_1",
      "--emoji",
      "ok",
      "--remove",
    ]);
    expect(reactParsed.commandKey).toBe("doc comment-react");
    expect(reactParsed.flags.comment).toBe("cid_1");
    expect(reactParsed.flags.emoji).toBe("ok");
    expect(reactParsed.flags.remove).toBe(true);

    // 校验 bitable 域别名与默认子命令解析
    const baseDefault = parseArgv(["bitable"]);
    expect(baseDefault.commandKey).toBe("base list");
    const recParsed = parseArgv(["bitable", "rows", "BaseTok", "--limit", "20", "--format", "csv", "--raw-values"]);
    expect(recParsed.commandKey).toBe("base records");
    expect(recParsed.flags.limit).toBe(20);
    expect(recParsed.flags.format).toBe("csv");
    expect(recParsed.flags["raw-values"]).toBe(true);

    // 校验 login 与 init --attach 标志解析
    const loginParsed = parseArgv(["login", "--timeout", "120", "--refresh", "--host", "demo.feishu.cn"]);
    expect(loginParsed.commandKey).toBe("login");
    expect(loginParsed.flags.timeout).toBe(120);
    expect(loginParsed.flags.refresh).toBe(true);
    expect(loginParsed.flags.host).toBe("demo.feishu.cn");

    const initParsed = parseArgv(["setup", "--attach", "--timeout", "60", "--skip-daemon"]);
    expect(initParsed.commandKey).toBe("init");
    expect(initParsed.flags.attach).toBe(true);
    expect(initParsed.flags.timeout).toBe(60);
    expect(initParsed.flags["skip-daemon"]).toBe(true);
  });

  test("CLI 离线自省与错误契约（退出码 + 标准 JSON）", async () => {
    const v = await invokeCli(["--version", "--compact"]);
    expect(v.code).toBe(0);
    expect(v.json).toEqual({ ok: true, data: { version: VERSION } });

    const h = await invokeCli(["help", "api"]);
    expect(h.code).toBe(0);
    expect(h.json.ok).toBe(true);
    expect(h.json.data.domain).toBe("api");
    expect(h.json.data.commands["api tree"]).toBeDefined();

    const d = await invokeCli(["describe", "doc", "blocks"]);
    expect(d.code).toBe(0);
    expect(d.json.ok).toBe(true);
    expect(d.json.data.command).toBe("doc blocks");

    const aliasDesc = await invokeCli(["describe", "doc", "set"]);
    expect(aliasDesc.code).toBe(0);
    expect(aliasDesc.json.data.command).toBe("doc write");

    const bad = await invokeCli(["unknown-cmd"]);
    expect(bad.code).toBe(1);
    expect(bad.json.ok).toBe(false);
    expect(bad.json.error.type).toBe("usage");

    const missingBlock = await invokeCli(["doc", "write", "DocTok", "--text", "hi"]);
    expect(missingBlock.code).toBe(1);
    expect(missingBlock.json.ok).toBe(false);
    expect(missingBlock.json.error.next_command).toBe("feishu describe doc write");
  });
});
