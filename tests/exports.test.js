import assert from "node:assert/strict";
import { describe, it } from "node:test";

describe("package exports", () => {
  it("exposes server, client, vue and cli subpaths", async () => {
    const server = await import("api/server");
    const client = await import("api/client");
    const vue = await import("api/vue");
    const cli = await import("api/cli");

    assert.equal(typeof server.createApi, "function");
    assert.equal(typeof client.createApiClient, "function");
    assert.equal(typeof vue.createApiVue, "function");
    assert.equal(typeof cli.runApiKitCli, "function");
  });

  it("does not expose the package root", async () => {
    await assert.rejects(
      () => import("api"),
      /ERR_PACKAGE_PATH_NOT_EXPORTED|No "exports" main defined|Package subpath '\.' is not defined/
    );
  });

  it("exposes the log viewer and preserves the legacy entry point", async () => {
    const viewer = await import("api/log/viewer");
    const legacy = await import("api/log-viewer");
    assert.equal(typeof viewer.createLogViewer, "function");
    assert.equal(typeof viewer.parseLogLine, "function");
    assert.equal(typeof viewer.version, "string");
    assert.equal(legacy.createLogViewer, viewer.createLogViewer);
    assert.equal(legacy.parseLogLine, viewer.parseLogLine);
    assert.equal(legacy.version, viewer.version);
  });
});
