// Actual signed admission/Lua/owned target through the customer lifetime and main
// event wiring. Electron is an event-only test double; no app or game is launched.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import lifetimeModule from "../../launcher/desktop/customer-runtime-lifecycle.cjs";
import playModule from "../../launcher/desktop/customer-play.cjs";
import nativeTrust from "../../launcher/desktop/download-trust.cjs";
import nativeBundle from "../../launcher/desktop/bundle.cjs";
import fixtureStore from "../../launcher/tests/fixtures/install-store.cjs";
import { signedFixture } from "./fixtures/admission-fixture.mjs";
import { runtimeAuthorityFixture } from "./fixtures/runtime-authority-fixture.mjs";
import {
  deadline,
  stageRuntimeOwner,
  until,
} from "./fixtures/runtime-owner-fixture.mjs";

const desktop = fileURLToPath(
  new URL("../../launcher/desktop/", import.meta.url),
);
const nativeRequire = createRequire(
  new URL("../../launcher/desktop/main.cjs", import.meta.url),
);
const numeric = { kind: "number", default: 1, min: -10, max: 10, step: 0.25 };
const controls = {
  schema_version: 1,
  controls: [
    {
      id: "a",
      label: "A",
      description: "Owned number",
      required_benefits: ["premium-tools"],
      bindings: ["a"],
      value: { ...numeric, kind: "slider" },
    },
  ],
  bindings: [{ id: "a", value: numeric }],
};
const script = `return {
 on_start=function(snapshot) assert(snapshot.a==1); return {{binding='a',value=2}} end,
 on_set=function(id,value,snapshot) assert(id=='a' and snapshot.a~=nil);return {{binding='a',value=value}} end
}`;

async function setup(t, normal = false) {
  const stage = await stageRuntimeOwner(t, { normal });
  const profile = path.join(stage.directory, "customer");
  await fs.mkdir(profile);
  const fixture = signedFixture({
    gameId: "fixture-broker",
    script,
    controls: JSON.stringify(controls),
  });
  const trusted = {
    ...nativeTrust.verifyGrant(
      fixture.grant(),
      fixture.release,
      fixture.settings.keys,
    ),
    signer_sha256: fixture.signer,
  };
  const bundle = await nativeBundle.verifyBundleArchive(
    fixture.archive,
    trusted.document,
    { includeEntries: true },
  );
  const store = fixtureStore.createInstallStore(profile);
  await (
    await store.prepare(fixture.release, {
      archive: fixture.archive,
      trusted,
      entries: bundle.entries,
    })
  ).commit();
  const http = await runtimeAuthorityFixture(t, fixture);
  const catalog = {
    getCatalog: async () => ({ status: "ready", items: [fixture.release] }),
  };
  const events = new Map();
  const on = (prefix) => (name, fn) => {
    const key = prefix + name;
    if (!events.has(key)) events.set(key, []);
    events.get(key).push(fn);
  };
  let lifecycle,
    play,
    downloadStore,
    storeConstructions = 0,
    quits = 0;
  const paths = { userData: stage.directory };
  const handlers = new Map();
  const appUrl = "tweakloom://app/index.html";
  const contents = {
    on: on("contents:"),
    setWindowOpenHandler() {},
    getURL: () => appUrl,
    isDestroyed: () => false,
    mainFrame: { url: appUrl, parent: null },
  };
  class BrowserWindow {
    constructor() {
      this.webContents = contents;
    }
    setMenu() {}
    isDestroyed() {
      return false;
    }
    once() {}
    on(name, fn) {
      on("window:")(name, fn);
    }
    loadURL() {
      return Promise.resolve();
    }
  }
  const electron = {
    app: {
      isPackaged: false,
      on: on("app:"),
      enableSandbox() {},
      setName() {},
      setAppUserModelId() {},
      getPath: (name) => paths[name],
      setPath: (name, value) => {
        paths[name] = value;
      },
      requestSingleInstanceLock: () => true,
      whenReady: () => Promise.resolve(),
      quit() {
        quits++;
      },
    },
    BrowserWindow,
    ipcMain: {
      handle(channel, fn) {
        handlers.set(channel, fn);
      },
      on() {},
    },
    protocol: { registerSchemesAsPrivileged() {} },
    session: {
      fromPartition: () => ({
        protocol: { handle() {} },
        webRequest: { onBeforeRequest() {} },
        on() {},
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        setDevicePermissionHandler() {},
      }),
    },
  };
  vm.runInNewContext(
    await fs.readFile(path.join(desktop, "main.cjs"), "utf8"),
    {
      __dirname: desktop,
      process: {
        platform: "win32",
        argv: ["electron", "desktop/main.cjs"],
        env: {},
      },
      console: {
        error() {
          assert.fail("unexpected main startup or cleanup warning");
        },
      },
      require(name) {
        if (name === "electron") return electron;
        if (name === "./auth-session.cjs")
          return { createAccountSession: () => http.account };
        if (name === "./catalog.cjs")
          return { ...nativeRequire(name), createCatalog: () => catalog };
        if (name === "./downloads.cjs")
          return {
            ...nativeRequire(name),
            downloadSettings: () => fixture.settings,
            createDownloads(config) {
              downloadStore = config.installationStore;
              return nativeRequire(name).createDownloads(config);
            },
          };
        if (name === "./install-store.cjs")
          return {
            ...nativeRequire(name),
            createInstallStore(directory) {
              storeConstructions++;
              assert.equal(directory, profile);
              return store;
            },
          };
        if (name === "./customer-runtime-lifecycle.cjs")
          return {
            createCustomerRuntimeLifecycle(config) {
              assert.equal(config.account, http.account);
              assert.equal(config.catalog, catalog);
              assert.equal(config.directory, profile);
              assert.equal(config.installationStore, downloadStore);
              lifecycle = lifetimeModule.createCustomerRuntimeLifecycle(config);
              return lifecycle;
            },
          };
        if (name === "./customer-play.cjs")
          return {
            ...playModule,
            createCustomerPlay(config) {
              play = playModule.createCustomerPlay({
                ...config,
                deployment: {
                  owner: stage.config,
                  deploymentId: http.deploymentId,
                },
              });
              return play;
            },
          };
        return nativeRequire(name);
      },
    },
  );
  await until(() => lifecycle && play);
  const emit = (key, ...args) => {
    for (const fn of events.get(key) ?? []) fn(...args);
  };
  return {
    ...stage,
    profile,
    store,
    fixture,
    lifecycle,
    play,
    selection: {
      gameId: fixture.release.game_id,
      releaseId: fixture.release.release_id,
      channel: fixture.release.channel,
      revision: fixture.release.revision,
      gameBuild: fixture.release.game_build,
      mode: "single-player-offline",
    },
    invoke(channel, ...args) {
      return handlers.get("tweakloom:" + channel)(
        { sender: contents, senderFrame: contents.mainFrame },
        ...args,
      );
    },
    emit,
    get quits() {
      return quits;
    },
    get storeConstructions() {
      return storeConstructions;
    },
  };
}

for (const trigger of ["stop", "renderer-loss", "quit"])
  test(
    `actual customer Play IPC ${trigger} restores signed Lua effects while owned target survives`,
    { skip: process.platform !== "win32", timeout: 30000 },
    async (t) => {
      const state = await setup(t);
      await state.holdRetirement();
      const running = await deadline(
        state.invoke("start-trainer", state.selection),
      );
      assert.equal(running.status, "running");
      assert.equal(running.controls[0].currentValue, null);
      assert.equal(running.controls[0].bindings, undefined);
      assert.equal(
        (
          await deadline(
            state.invoke("set-trainer-control", running.sessionId, "a", 4.25),
          )
        ).status,
        "running",
      );
      assert.equal(state.storeConstructions, 1);
      assert.equal((await state.observation()).values.a, 4.25);
      assert.equal(state.records.length, 1);
      const observer = await state.observer(state.records[0].child.pid);
      await assert.rejects(
        state.store.remove(state.fixture.release.release_id),
        (error) => error.code === "installation_busy",
      );
      let stopping;
      if (trigger === "quit") {
        let prevented = false;
        state.emit("app:before-quit", {
          preventDefault() {
            prevented = true;
          },
        });
        assert.equal(prevented, true);
        stopping = state.lifecycle.shutdown();
      } else {
        if (trigger === "renderer-loss")
          state.emit("contents:render-process-gone", {}, { reason: "crashed" });
        stopping =
          trigger === "stop"
            ? state.invoke("stop-trainer")
            : state.lifecycle.stop();
      }
      const restored = await until(async () => {
        const value = await state.observation();
        return value?.event === "before-retire" && value;
      });
      assert.equal(restored.values.a, 1);
      assert.equal(restored.lua_exited, true);
      assert.equal(restored.target_alive, true);
      const held = await observer.command("check");
      assert.equal(held.lua_alive, false);
      assert.equal(held.target_alive, true);
      await state.permitRetirement();
      assert.equal((await observer.command("finish")).all_exited, true);
      assert.equal(
        (await deadline(stopping)).status,
        trigger === "stop" ? "idle" : "closed",
      );
      assert.equal(state.records[0].closed, true);
      assert.equal(state.records[0].code, 0);
      if (trigger === "quit") await until(() => state.quits === 1);
      else assert.equal((await state.lifecycle.shutdown()).status, "closed");
      assert.equal((await state.store.list()).length, 1);
    },
  );

test(
  "customer lifetime with exact normal runtime still rejects unsupported activation and preserves installed bytes",
  { skip: process.platform !== "win32", timeout: 30000 },
  async (t) => {
    const state = await setup(t, true);
    assert.equal(
      (await deadline(state.invoke("start-trainer", state.selection))).status,
      "unavailable",
    );
    assert.equal((await state.lifecycle.shutdown()).status, "closed");
    assert.equal(await state.observation(), null);
    assert.equal(state.records.length, 1);
    assert.equal(state.records[0].closed, true);
    assert.equal(
      (await state.store.read(state.fixture.release)).archive.equals(
        state.fixture.archive,
      ),
      true,
    );
  },
);
