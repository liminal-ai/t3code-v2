import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "../components/threadSidebarWidth";
import { SIDEBAR_MODE_STORAGE_KEY, useSidebarMode } from "./sidebarMode";
import { AGENTS_SIDEBAR_WIDTH_STORAGE_KEY, useSidebarModeWidth } from "./sidebarModeWidth";

function Probe(props: { readonly brandWidth?: number }) {
  const [mode, setMode] = useSidebarMode();
  const width = useSidebarModeWidth({ brandWidth: props.brandWidth ?? 0, interfaceFontSize: 16 });
  return (
    <div>
      <output data-testid="state">
        {JSON.stringify({
          mode,
          width: width.width,
          minimumWidth: width.minimumWidth,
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
      minimumWidth: 208,
      storageKey: THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
    });
    await userEvent.click(screen.getByRole("button", { name: "Switch" }));
    expect(readState(screen.container)).toEqual({
      mode: "agents",
      width: 224,
      minimumWidth: 200,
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

  it("never lets Agents go below the brand row", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    await using screen = await render(<Probe brandWidth={257.2} />);
    expect(readState(screen.container).minimumWidth).toBe(258);
  });
});
