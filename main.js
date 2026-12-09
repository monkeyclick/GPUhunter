// Electron main process: window + IPC bridge to the cloud facades.

const { app, BrowserWindow, ipcMain, shell } = require("electron");
const path = require("path");
const fs = require("fs");
const aws = require("./aws");
const gcp = require("./gcp");
const { runScan } = require("./core/scan");
const { discoverCatalog } = require("./core/discover");
const { autoUpdater } = require("electron-updater");

autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

let mainWindow = null;

// --smoke-test (or GPUHUNTER_SMOKE_TEST=1): load the window, fail on any renderer error, exit.
// Used by CI to prove the packaged UI actually boots.
const SMOKE_TEST =
  process.env.GPUHUNTER_SMOKE_TEST === "1" || process.argv.includes("--smoke-test");

const LOGO_PATH = path.join(__dirname, "renderer", "gpulogo.png");

// The window may be closed (and destroyed) while the app stays alive on macOS,
// so every async send must re-check the target.
function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    title: "GPU Hunter",
    icon: LOGO_PATH,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // The renderer never needs to navigate or open windows; anything that looks
  // like a link (e.g. Leaflet's attribution) goes to the system browser.
  mainWindow.webContents.on("will-navigate", (event, url) => {
    event.preventDefault();
    openExternalSafe(url);
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: "deny" };
  });

  if (SMOKE_TEST) runSmokeTest(mainWindow);

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
}

function runSmokeTest(win) {
  const problems = [];
  const fail = (msg) => {
    console.error(`smoke: ${msg}`);
    console.log("smoke: FAIL");
    app.exit(1);
  };
  // Watchdog: never let CI hang if the page never finishes loading.
  setTimeout(() => fail("timed out after 60 s waiting for the UI"), 60_000).unref();
  win.webContents.on("console-message", (details) => {
    if (details.level === "error") problems.push(details.message);
  });
  win.webContents.on("preload-error", (_e, _p, err) => problems.push(`preload: ${err.message}`));
  win.webContents.on("render-process-gone", (_e, d) => fail(`renderer gone: ${d.reason}`));
  win.webContents.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
    if (isMainFrame) fail(`load failed: ${code} ${desc} (${url})`);
    else problems.push(`subframe load failed: ${code} ${desc}`);
  });
  win.webContents.once("did-finish-load", () => {
    setTimeout(async () => {
      try {
        const n = await win.webContents.executeJavaScript(
          "document.querySelectorAll('#familyList .family').length"
        );
        if (!n) problems.push("sidebar rendered no instance families");
        else console.log(`smoke: sidebar shows ${n} families`);
      } catch (e) {
        problems.push(`executeJavaScript: ${e.message}`);
      }
      // --screenshot=FILE saves a PNG of the window (handy for visual checks).
      const shotArg = process.argv.find((a) => a.startsWith("--screenshot="));
      if (shotArg) {
        try {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(shotArg.slice("--screenshot=".length), img.toPNG());
        } catch (e) {
          problems.push(`screenshot: ${e.message}`);
        }
      }
      for (const m of problems) console.error(`smoke: ${m}`);
      console.log(problems.length ? "smoke: FAIL" : "smoke: OK");
      app.exit(problems.length ? 1 : 0);
    }, 2000);
  });
}

function openExternalSafe(url) {
  try {
    if (new URL(url).protocol === "https:") shell.openExternal(url);
  } catch {}
}

app.whenReady().then(() => {
  // macOS: set the dock icon (BrowserWindow.icon is ignored on macOS).
  if (process.platform === "darwin" && app.dock && app.dock.setIcon) {
    try { app.dock.setIcon(LOGO_PATH); } catch {}
  }
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  // Check for updates only in packaged builds; skip during `electron .` dev runs.
  if (app.isPackaged && !SMOKE_TEST) {
    setTimeout(() => autoUpdater.checkForUpdates(), 3000);
    setInterval(() => autoUpdater.checkForUpdates(), 4 * 60 * 60 * 1000);
  }
});

// ---- Auto-updater events --------------------------------------------------

autoUpdater.on("update-available", (info) => {
  sendToRenderer("update:available", { version: info.version });
});

autoUpdater.on("download-progress", (p) => {
  sendToRenderer("update:progress", { percent: Math.round(p.percent) });
});

autoUpdater.on("update-downloaded", (info) => {
  sendToRenderer("update:downloaded", { version: info.version });
});

autoUpdater.on("error", (err) => {
  sendToRenderer("update:error", err.message || String(err));
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// ---- IPC handlers ---------------------------------------------------------

// Full scan — shared orchestration with the CLI (core/scan.js).
ipcMain.handle("scan:run", async (e, opts) => {
  return runScan({
    ...opts,
    onProgress: (phase, done, total, label) => {
      if (!e.sender.isDestroyed()) e.sender.send("scan:progress", { phase, done, total, label });
    },
  });
});

// ---- Live instance-type discovery (cached on disk) ------------------------
const catalogCachePath = () => path.join(app.getPath("userData"), "discovered-types.json");

function readCatalogCache() {
  try {
    const c = JSON.parse(fs.readFileSync(catalogCachePath(), "utf8"));
    if (c && typeof c.families === "object") return c;
  } catch {}
  return { families: {}, ts: 0 };
}

ipcMain.handle("catalog:get", () => readCatalogCache());

ipcMain.handle("catalog:refresh", async (_e, opts) => {
  const prev = readCatalogCache();
  if (SMOKE_TEST) return { ...prev, errors: [] }; // never touch cloud APIs in CI
  const found = await discoverCatalog(opts || {});
  // Accumulate: a cloud that failed this time keeps its previously found types.
  // Always record the attempt time — even when nothing was found (e.g. no
  // credentials) — so the once-a-day automatic refresh really is once a day.
  const next = { families: { ...prev.families, ...found.families }, ts: found.ts };
  try {
    fs.mkdirSync(path.dirname(catalogCachePath()), { recursive: true });
    fs.writeFileSync(catalogCachePath(), JSON.stringify(next));
  } catch (err) {
    found.errors.push({ message: `Could not cache discovered types: ${err.message}` });
  }
  return { ...next, errors: found.errors };
});

ipcMain.handle("aws:getAzIdMap", async (_e, { regions, profile }) => {
  return aws.getAzIdNameMap(regions, profile);
});

ipcMain.handle("aws:probe", async (_e, args) => {
  return aws.probeCapacity(args);
});

// GCP: read-only offering + quota check (GCP has no free capacity probe).
ipcMain.handle("gcp:probe", async (_e, args) => {
  return gcp.checkAvailability(args);
});

ipcMain.handle("update:install", () => {
  autoUpdater.quitAndInstall();
});

ipcMain.handle("app:openExternal", (_e, url) => {
  openExternalSafe(url);
});
