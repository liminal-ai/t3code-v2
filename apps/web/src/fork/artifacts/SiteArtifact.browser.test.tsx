import "~/index.css";

import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SiteFrame } from "./SiteArtifact";

// The probe grows only when the background changes under it, which a reload would not show.
const PROBE = `<!doctype html>
<html><head></head><body style="margin:0"><p style="margin:0">Probe</p><script>
const read = () => getComputedStyle(document.documentElement).getPropertyValue("--background");
const first = read();
new MutationObserver(() => {
  if (read() !== first) document.body.style.height = "1800px";
}).observe(document.documentElement, { attributes: true });
</script></body></html>`;

describe("SiteFrame", () => {
  it("passes T3's theme changes into the running page without reloading it", async () => {
    await page.viewport(1200, 900);
    await using _screen = await render(
      <div style={{ display: "flex", flexDirection: "column" }}>
        <SiteFrame title="Probe" files={[{ path: "index.html", text: PROBE }]} />
      </div>,
    );
    const frame = page.getByTitle("Probe").element() as HTMLIFrameElement;
    await expect.poll(() => frame.getBoundingClientRect().height).toBe(540);

    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    try {
      root.classList.toggle("dark", !wasDark);
      root.style.setProperty("--background", "rgb(12, 34, 56)");
      await expect.poll(() => frame.getBoundingClientRect().height).toBe(1800);
    } finally {
      root.classList.toggle("dark", wasDark);
      root.style.removeProperty("--background");
    }
  });
});
