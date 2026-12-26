import "~/index.css";

import { useState, type CSSProperties } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { SidebarBrandWidthProbe, SidebarChromeHeader } from "../components/sidebar/SidebarChrome";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "../components/threadSidebarWidth";
import { SidebarProvider } from "../components/ui/sidebar";
import { SIDEBAR_MODE_STORAGE_KEY, useSidebarMode } from "./sidebarMode";
import { AGENTS_SIDEBAR_WIDTH_STORAGE_KEY, useSidebarModeWidth } from "./sidebarModeWidth";

const NO_BRAND = { full: 0, compact: 0 };

function Probe(props: { readonly brand?: { full: number; compact: number } }) {
  const [mode, setMode] = useSidebarMode();
  const width = useSidebarModeWidth({ brand: props.brand ?? NO_BRAND, interfaceFontSize: 16 });
  return (
    <div>
      <output data-testid="state">
        {JSON.stringify({
          mode,
          width: width.width,
          minimumWidth: width.minimumWidth,
          compactBrand: width.compactBrand,
          storageKey: width.storageKey,
        })}
      </output>
      <button type="button" onClick={() => setMode(mode === "inbox" ? "agents" : "inbox")}>
        Switch
      </button>
      <button type="button" onClick={() => width.setWidth(300)}>
        Resize
      </button>
      <button type="button" onClick={width.resetWidth}>
        Reset
      </button>
    </div>
  );
}

const readState = (container: HTMLElement) =>
  JSON.parse(container.querySelector('[data-testid="state"]')!.textContent!) as {
    mode: string;
    width: number;
    minimumWidth: number;
    compactBrand: boolean;
    storageKey: string;
  };

/** The stored view and both widths, cleared when the test ends. */
function sidebarStorage() {
  return {
    set: (key: string, value: string) => localStorage.setItem(key, value),
    [Symbol.dispose]: () => {
      for (const key of [
        SIDEBAR_MODE_STORAGE_KEY,
        THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
        AGENTS_SIDEBAR_WIDTH_STORAGE_KEY,
      ]) {
        localStorage.removeItem(key);
      }
    },
  };
}

describe("useSidebarModeWidth", () => {
  it("gives Agents a narrower default and minimum than Inbox", async () => {
    using _storage = sidebarStorage();
    await using screen = await render(<Probe />);
    expect(readState(screen.container)).toEqual({
      mode: "inbox",
      width: 256,
      minimumWidth: 224,
      compactBrand: false,
      storageKey: THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
    });
    await userEvent.click(screen.getByRole("button", { name: "Switch" }));
    expect(readState(screen.container)).toEqual({
      mode: "agents",
      width: 224,
      minimumWidth: 200,
      compactBrand: false,
      storageKey: AGENTS_SIDEBAR_WIDTH_STORAGE_KEY,
    });
  });

  it("remembers each mode's width on its own", async () => {
    using storage = sidebarStorage();
    storage.set(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, "320");
    storage.set(AGENTS_SIDEBAR_WIDTH_STORAGE_KEY, "200");
    await using screen = await render(<Probe />);
    expect(readState(screen.container).width).toBe(320);
    await userEvent.click(screen.getByRole("button", { name: "Switch" }));
    expect(readState(screen.container).width).toBe(200);
    await userEvent.click(screen.getByRole("button", { name: "Resize" }));
    await userEvent.click(screen.getByRole("button", { name: "Switch" }));
    expect(readState(screen.container).width).toBe(320);
    await userEvent.click(screen.getByRole("button", { name: "Switch" }));
    expect(readState(screen.container).width).toBe(300);
  });

  it("resets only the mode shown", async () => {
    using storage = sidebarStorage();
    storage.set(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, "320");
    storage.set(AGENTS_SIDEBAR_WIDTH_STORAGE_KEY, "200");
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    await using screen = await render(<Probe />);
    await userEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(readState(screen.container).width).toBe(224);
    expect(localStorage.getItem(AGENTS_SIDEBAR_WIDTH_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY)).toBe("320");
  });

  it("keeps Inbox at the full brand row and lets Agents drop to the mark alone", async () => {
    using _storage = sidebarStorage();
    const macBrand = { full: 257.45, compact: 219.84 };
    await using screen = await render(<Probe brand={macBrand} />);
    expect(readState(screen.container)).toMatchObject({ minimumWidth: 258, compactBrand: false });
    await userEvent.click(screen.getByRole("button", { name: "Switch" }));
    expect(readState(screen.container)).toMatchObject({ minimumWidth: 220, compactBrand: true });
    await screen.rerender(<Probe brand={{ full: 180, compact: 150 }} />);
    expect(readState(screen.container)).toMatchObject({ minimumWidth: 200, compactBrand: false });
  });
});

/**
 * The brand row as `AppSidebarLayout` lays it out: both probes, the shown view's width clamped to
 * its minimum, and the compact flag on the sidebar.
 */
function DesktopSidebar(props: { readonly controlsLeft?: string; readonly isElectron: boolean }) {
  const [full, setFull] = useState(0);
  const [compact, setCompact] = useState(0);
  const [mode, setMode] = useSidebarMode();
  const width = useSidebarModeWidth({ brand: { full, compact }, interfaceFontSize: 16 });
  return (
    <SidebarProvider
      style={
        (props.controlsLeft
          ? { "--workspace-controls-left": props.controlsLeft }
          : {}) as CSSProperties
      }
    >
      <SidebarBrandWidthProbe isElectron={props.isElectron} onWidthChange={setFull} />
      <SidebarBrandWidthProbe compact isElectron={props.isElectron} onWidthChange={setCompact} />
      <div
        data-testid="sidebar"
        data-sidebar-brand={width.compactBrand ? "compact" : undefined}
        style={{ width: Math.max(width.width, width.minimumWidth) }}
      >
        <SidebarChromeHeader isElectron={props.isElectron} />
      </div>
      <button type="button" onClick={() => setMode(mode === "inbox" ? "agents" : "inbox")}>
        Switch
      </button>
    </SidebarProvider>
  );
}

function readBrandRow(container: HTMLElement) {
  const sidebar = container.querySelector<HTMLElement>('[data-testid="sidebar"]')!;
  const brand = sidebar.querySelector<HTMLElement>('a[aria-label="T3 Code home"]')!;
  const forward = sidebar.querySelector<HTMLElement>('button[aria-label="Go forward"]');
  return {
    width: sidebar.getBoundingClientRect().width,
    brandLeft: brand.getBoundingClientRect().left,
    brandText: brand.innerText.replace(/\s+/g, " ").trim(),
    forwardRight: forward?.getBoundingClientRect().right ?? null,
  };
}

describe("brand row", () => {
  it("lets Agents render narrower than Inbox beside the macOS traffic lights", async () => {
    using _storage = sidebarStorage();
    await page.viewport(1280, 800);
    // AppSidebarLayout's macOS desktop inset when the window is not fullscreen.
    await using screen = await render(<DesktopSidebar controlsLeft="90px" isElectron />);

    // The header keeps 12px of padding after Go forward.
    await expect
      .poll(() => {
        const row = readBrandRow(screen.container);
        return row.width - row.forwardRight!;
      })
      .toBeGreaterThanOrEqual(12);
    const inbox = readBrandRow(screen.container);
    expect(inbox.width).toBeGreaterThanOrEqual(256);
    expect(inbox.brandText).toBe("Code");

    await userEvent.click(screen.getByRole("button", { name: "Switch" }));
    await expect.poll(() => readBrandRow(screen.container).width).toBe(224);
    const agents = readBrandRow(screen.container);
    expect(agents.width).toBeLessThan(inbox.width);
    expect(agents.brandText).toBe("");
    expect(agents.brandLeft).toBe(inbox.brandLeft);
    expect(agents.width - agents.forwardRight!).toBeGreaterThanOrEqual(12);
  });

  it("keeps the whole brand in Agents where it already fits the roster", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    await page.viewport(1280, 800);
    await using screen = await render(<DesktopSidebar isElectron={false} />);
    await expect.poll(() => readBrandRow(screen.container).width).toBe(224);
    expect(readBrandRow(screen.container).brandText).toBe("Code");
  });
});
