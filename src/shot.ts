/** 飞书云文档视觉截图验收（唯一保留的页面渲染辅助，基于 CDP）。 */

import * as fs from "node:fs";
import * as path from "node:path";
import { withCdp, type CdpClient } from "./cdp_client.ts";
import { hasIsolatedProfile, withIsolatedChrome } from "./chrome_profile.ts";
import { CliError } from "./output.ts";

interface DocReadyInfo {
  href: string;
  title: string;
  len: number;
}

async function waitDocReady(cdp: CdpClient, sid: string, timeoutSec = 25): Promise<DocReadyInfo> {
  for (let i = 0; i < timeoutSec; i++) {
    const info = await cdp.eval<DocReadyInfo | null>(
      "({href: location.href, title: document.title || '', len: (document.body?.innerText||'').length})",
      sid,
    );
    if (
      info &&
      (info.href.includes("/docx/") || info.href.includes("/wiki/")) &&
      info.len > 60
    ) {
      await Bun.sleep(1500);
      return info;
    }
    await Bun.sleep(1000);
  }
  throw new CliError("等待飞书文档加载超时，请确认浏览器已登录飞书且具备访问权限", {
    errType: "feishu",
    subtype: "load_timeout",
  });
}

/** 截取飞书云文档真实渲染页面 PNG 快照（优先无头隔离 Profile 零弹窗截图，否则回退主浏览器 CDP）。 */
export async function shotDoc(
  url: string,
  outPath: string,
  opts: { scroll?: number; direct?: boolean } = {},
): Promise<Record<string, unknown>> {
  const captureWith = async (cdp: CdpClient): Promise<Record<string, unknown>> => {
    const tid = String(
      ((await cdp.send("Target.createTarget", { url })).result as { targetId: string }).targetId,
    );
    const sid = String(
      ((await cdp.send("Target.attachToTarget", { targetId: tid, flatten: true })).result as {
        sessionId: string;
      }).sessionId,
    );
    try {
      await cdp.send("Target.activateTarget", { targetId: tid });
      await cdp.send("Page.enable", {}, sid);
      await cdp.send("Runtime.enable", {}, sid);
      const info = await waitDocReady(cdp, sid);

      if ((opts.scroll ?? 0) !== 0) {
        const targetScroll = Math.trunc(opts.scroll ?? 0);
        await cdp.eval(
          `(() => {
            const scroller =
              document.querySelector('.bear-web-x-container') ||
              document.querySelector('[class*="scroll-container"]') ||
              document.scrollingElement;
            if (!scroller) return;
            scroller.scrollTop = ${targetScroll} < 0 ? scroller.scrollHeight : ${targetScroll};
          })()`,
          sid,
        );
        await Bun.sleep(1500);
        if (targetScroll < 0) {
          await cdp.eval(
            `(() => {
              const scroller =
                document.querySelector('.bear-web-x-container') ||
                document.querySelector('[class*="scroll-container"]') ||
                document.scrollingElement;
              if (scroller) scroller.scrollTop = scroller.scrollHeight;
            })()`,
            sid,
          );
          await Bun.sleep(1200);
        }
      }

      const res = await cdp.send("Page.captureScreenshot", { format: "png" }, sid);
      const png = Buffer.from(String((res.result as { data: string }).data), "base64");
      const absOut = path.resolve(outPath);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, png);
      return { url: info.href || url, out: absOut, bytes: png.byteLength };
    } finally {
      await cdp.send("Target.closeTarget", { targetId: tid }).catch(() => {});
    }
  };

  // 已通过 feishu login 初始化隔离 Profile 且未显式指定 --direct 时，走无头零弹窗截图
  if (!opts.direct && hasIsolatedProfile()) {
    return withIsolatedChrome({ headless: true, windowSize: "1440,900" }, (cdp) => captureWith(cdp));
  }
  return withCdp({ direct: opts.direct }, captureWith);
}
