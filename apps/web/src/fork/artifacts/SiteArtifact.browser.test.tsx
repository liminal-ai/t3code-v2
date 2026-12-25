import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  createFakeArtifactsClient,
  PENDING_ORIGIN_PATH,
  TEST_ENVIRONMENT_ID,
  TEST_PROJECT_ID,
} from "./artifacts.testkit";
import { ArtifactsWorkspaceModal } from "./ArtifactsWorkspaceModal";
import { openArtifacts, provideArtifactsClient, resetArtifactsStore } from "./artifactsStore";
import { ARTIFACT_FRAME_SANDBOX } from "./SiteArtifact";

async function openSite() {
  await page.viewport(1300, 900);
  resetArtifactsStore();
  const fake = createFakeArtifactsClient([
    {
      path: "travel/companion",
      title: "Trip Companion",
      siteFiles: {
        "index.html": "<h1>Companion</h1>",
        "css/site.css": "h1 { color: teal; }",
        "app.js": "console.log('ready');",
      },
    },
  ]);
  const client = provideArtifactsClient(() => fake.client);
  openArtifacts({
    environmentId: TEST_ENVIRONMENT_ID,
    projectId: TEST_PROJECT_ID,
    projectName: "Family",
    threadId: null,
    threadTitle: null,
    artifactKey: "art_travel_companion",
    presentedBy: null,
  });
  return {
    fake,
    registry: AtomRegistry.make(),
    [Symbol.dispose]: () => {
      client[Symbol.dispose]();
      resetArtifactsStore();
    },
  };
}

describe("a compound site", () => {
  it("runs from its delivery grant in a sandboxed frame that fills the stage", async () => {
    using env = await openSite();
    await using _screen = await render(
      <RegistryContext value={env.registry}>
        <ArtifactsWorkspaceModal />
      </RegistryContext>,
    );
    const frame = page.getByTitle("Trip Companion");
    await expect.element(frame).toBeVisible();
    const element = frame.element() as HTMLIFrameElement;
    expect(element.getAttribute("sandbox")).toBe(ARTIFACT_FRAME_SANDBOX);
    expect(element.hasAttribute("srcdoc")).toBe(false);
    expect(new URL(element.src).pathname).toBe(
      `${PENDING_ORIGIN_PATH}/serve/art_travel_companion/index.html`,
    );
    const stage = page.getByRole("main", { name: "Trip Companion" }).element();
    const frameBox = element.getBoundingClientRect();
    expect(frameBox.height).toBeGreaterThan(480);
    expect(stage.getBoundingClientRect().bottom - frameBox.bottom).toBeLessThan(64);
    expect(env.fake.callsTo("deliveryUrl")[0]!.input).toMatchObject({
      key: "art_travel_companion",
    });

    await page.viewport(1300, 640);
    await expect.poll(() => element.getBoundingClientRect().height).toBeLessThan(frameBox.height);
    const smaller = element.getBoundingClientRect();
    expect(smaller.height).toBeGreaterThanOrEqual(480);
    expect(stage.getBoundingClientRect().bottom - smaller.bottom).toBeLessThan(64);
    await page.viewport(1300, 900);
    await expect.poll(() => element.getBoundingClientRect().height).toBe(frameBox.height);
  });

  it("lists its files read only and downloads the whole site as a zip", async () => {
    using env = await openSite();
    await using _screen = await render(
      <RegistryContext value={env.registry}>
        <ArtifactsWorkspaceModal />
      </RegistryContext>,
    );
    await page.getByRole("button", { name: "Site files (3)" }).click();
    const panel = page.getByRole("complementary", { name: "Site files" });
    await expect.element(panel).toBeVisible();
    await expect.element(panel.getByText("<h1>Companion</h1>")).toBeVisible();
    await panel.getByRole("tab", { name: /css\/site\.css/ }).click();
    await expect.element(panel.getByText("h1 { color: teal; }")).toBeVisible();
    expect(panel.getByRole("textbox").elements()).toHaveLength(0);

    await panel.getByRole("button", { name: ".zip" }).click();
    await expect.poll(() => env.fake.callsTo("fetchDirect")).toHaveLength(1);
    const { path } = env.fake.callsTo("fetchDirect")[0]!.input as { path: string };
    expect(path).toMatch(
      /^\/api\/artifacts\/direct\/project-family\/travel\/companion\?id=art_travel_companion&format=zip$/,
    );
  });
});
