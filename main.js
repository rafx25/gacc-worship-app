// GACC Worship desktop shell.
// Wraps the offline HTML app (app/index.html) in an Electron window and adds
// the things a browser can't: automatic projector placement on the second
// screen, media autoplay with sound, and a proper installed app.
const { app, BrowserWindow, Menu, dialog, ipcMain, net, protocol, screen, session, shell } = require('electron');
const { spawn } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const SCHEME = 'gacc';
const ORIGIN = `${SCHEME}://app`;
const APP_URL = `${ORIGIN}/index.html`;
const APP_DIR = path.join(__dirname, 'app');
const ICON = path.join(__dirname, 'build', 'icon.png');
const PROJECTOR_SIZE = { width: 1280, height: 720 };

// A fixed custom origin keeps localStorage, IndexedDB and BroadcastChannel
// stable no matter where the app is installed.
protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

const webPreferences = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  spellcheck: false,
  backgroundThrottling: false,
  autoplayPolicy: 'no-user-gesture-required',
  preload: path.join(__dirname, 'preload.js'),
};

// Windows marks a covered or minimized window as hidden, and Chromium then pauses
// video-only media "to save power" — the projector video froze whenever the
// operator window sat on top of it. The projector must never count as hidden.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-background-media-suspend');

let mainWindow = null;
let projectorWindow = null;

function isProjectorUrl(url) {
  try {
    // Node reports the origin of custom schemes as "null", so compare parts.
    const u = new URL(url);
    return u.protocol === `${SCHEME}:` && u.host === 'app' && u.searchParams.get('present') === '1';
  } catch {
    return false;
  }
}

function alive(win) {
  return win && !win.isDestroyed();
}

function operatorDisplay() {
  return alive(mainWindow) ? screen.getDisplayMatching(mainWindow.getBounds()) : screen.getPrimaryDisplay();
}

// The first screen that isn't showing the operator window, if any.
function audienceDisplay() {
  const operator = operatorDisplay();
  return screen.getAllDisplays().find((d) => d.id !== operator.id) || null;
}

function windowedBounds(display) {
  const { x, y, width, height } = display.workArea;
  const w = Math.min(PROJECTOR_SIZE.width, width);
  const h = Math.min(PROJECTOR_SIZE.height, height);
  return { x: x + Math.round((width - w) / 2), y: y + Math.round((height - h) / 2), width: w, height: h };
}

function placeOnDisplay(win, display, fullscreen) {
  const move = () => {
    if (!alive(win)) return;
    if (fullscreen) {
      win.setBounds(display.bounds);
      win.setFullScreen(true);
    } else {
      win.setBounds(windowedBounds(display));
    }
    win.show();
  };
  if (win.isFullScreen()) {
    win.once('leave-full-screen', move);
    win.setFullScreen(false);
  } else {
    move();
  }
}

function moveProjectorToNextScreen() {
  if (!alive(projectorWindow)) {
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'GACC Worship',
      message: 'The projector window is not open.',
      detail: 'Click Present (or press P) to open it first.',
    });
    return;
  }
  const displays = screen.getAllDisplays();
  const current = screen.getDisplayMatching(projectorWindow.getBounds());
  const next = displays[(displays.findIndex((d) => d.id === current.id) + 1) % displays.length];
  placeOnDisplay(projectorWindow, next, displays.length > 1 && next.id !== operatorDisplay().id);
}

function setupProjector(win) {
  projectorWindow = win;
  win.removeMenu();
  win.setTitle('GACC Worship — Projector');
  // The projector has no menu bar, so handle F11 here.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') {
      win.setFullScreen(!win.isFullScreen());
      event.preventDefault();
    }
  });
  win.on('closed', () => {
    if (projectorWindow === win) projectorWindow = null;
  });
  // Safety net for a live service: a projector that crashes, or stays frozen for 4 s, reloads itself
  // and comes back on the current slide (it reads the live state on load).
  let stuck = null;
  win.on('unresponsive', () => {
    clearTimeout(stuck);
    stuck = setTimeout(() => alive(win) && win.webContents.forcefullyCrashRenderer(), 4000);
  });
  win.on('responsive', () => clearTimeout(stuck));
  win.webContents.on('render-process-gone', (_e, details) => {
    clearTimeout(stuck);
    if (alive(win) && details.reason !== 'clean-exit') win.webContents.reload();
  });
  const audience = audienceDisplay();
  if (audience) placeOnDisplay(win, audience, true);
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'GACC Worship',
    backgroundColor: '#10141c',
    icon: ICON,
    autoHideMenuBar: true,
    webPreferences,
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isProjectorUrl(url)) {
      // The projector is its own window with its own renderer process, not a window.open popup:
      // a popup shares the operator's thread, so heavy work there (imports, thumbnails) froze the live screen.
      // It still gets every update through BroadcastChannel / localStorage.
      if (alive(projectorWindow)) {
        projectorWindow.show();
        projectorWindow.focus();
        return { action: 'deny' };
      }
      const audience = audienceDisplay();
      const win = new BrowserWindow({
        ...windowedBounds(audience || operatorDisplay()),
        show: false,
        title: 'GACC Worship — Projector',
        backgroundColor: '#000000',
        icon: ICON,
        autoHideMenuBar: true,
        webPreferences,
      });
      setupProjector(win);
      win.loadURL(url);
      if (!audience) win.once('ready-to-show', () => alive(win) && win.show());
      return { action: 'deny' };
    }
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('did-create-window', (win, { url }) => {
    if (isProjectorUrl(url)) setupProjector(win);
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.maximize();
    mainWindow.show();
  });
  mainWindow.on('close', (event) => {
    if (!alive(projectorWindow)) return;
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'question',
      buttons: ['Close', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'GACC Worship',
      message: 'Close GACC Worship?',
      detail: 'The projector screen is still open and will close too.',
    });
    if (choice === 1) event.preventDefault();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    app.quit();
  });

  mainWindow.loadURL(APP_URL);
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Open Data Folder', click: () => shell.openPath(app.getPath('userData')) },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { role: 'resetZoom' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Projector',
      submenu: [
        { label: 'Move Projector to Next Screen', accelerator: 'CmdOrCtrl+Shift+P', click: moveProjectorToNextScreen },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'About GACC Worship',
          click: () =>
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'About GACC Worship',
              message: `GACC Worship ${app.getVersion()}`,
              detail: `God's Anointing Christian Church\n\nYour library and media are stored in:\n${app.getPath('userData')}`,
            }),
        },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Bundled ffmpeg. Inside the packaged app it lives in app.asar.unpacked (a binary can't run from the asar).
function ffmpegPath() {
  return require('ffmpeg-static').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}

// Re-encode a video Chromium can't play (WMV, old AVI/FLV, HEVC...) to H.264 MP4 and hand the bytes back.
function registerVideoConverter() {
  ipcMain.handle('convert-video', async (event, src) => {
    if (typeof src !== 'string' || !fs.statSync(src, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Video file not found.');
    }
    const out = path.join(os.tmpdir(), `gacc-convert-${Date.now()}-${process.pid}.mp4`);
    const args = ['-hide_banner', '-y', '-i', src, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast',
      '-crf', '20', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:a', 'aac', '-b:a', '160k',
      '-movflags', '+faststart', out];
    try {
      await new Promise((resolve, reject) => {
        const ff = spawn(ffmpegPath(), args, { windowsHide: true });
        let total = 0, tail = '';
        const secs = (h, m, s) => +h * 3600 + +m * 60 + +s;
        ff.stderr.on('data', (d) => {
          const t = d.toString();
          tail = (tail + t).slice(-2000);
          const dur = /Duration: (\d+):(\d+):([\d.]+)/.exec(t);
          if (dur) total = secs(dur[1], dur[2], dur[3]);
          const at = /time=(\d+):(\d+):([\d.]+)/.exec(t);
          if (at && total && !event.sender.isDestroyed()) {
            event.sender.send('convert-progress', Math.min(99, Math.round((secs(at[1], at[2], at[3]) / total) * 100)));
          }
        });
        ff.on('error', reject);
        ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Could not convert this video (ffmpeg exit ${code}). ${tail.trim().split(/\r?\n/).pop()}`))));
      });
      return await fs.promises.readFile(out);
    } finally {
      fs.promises.rm(out, { force: true }).catch(() => {});
    }
  });
}

function registerAppProtocol() {
  protocol.handle(SCHEME, (request) => {
    const { pathname } = new URL(request.url);
    const file = path.normalize(path.join(APP_DIR, decodeURIComponent(pathname)));
    if (!file.startsWith(APP_DIR + path.sep)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

function hardenSessions() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'fullscreen'));
  // Backups download as JSON; suggest saving them in Documents.
  ses.on('will-download', (_event, item) => {
    item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('documents'), item.getFilename()) });
  });
}

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`${ORIGIN}/`)) event.preventDefault();
  });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

// Keep the projector on the audience screen when cables are plugged in or out.
function watchDisplays() {
  screen.on('display-added', () => {
    setTimeout(() => {
      if (!alive(projectorWindow)) return;
      const audience = audienceDisplay();
      const onOperator = screen.getDisplayMatching(projectorWindow.getBounds()).id === operatorDisplay().id;
      if (audience && onOperator) placeOnDisplay(projectorWindow, audience, true);
    }, 750);
  });
  screen.on('display-removed', () => {
    setTimeout(() => {
      if (alive(projectorWindow) && !audienceDisplay()) placeOnDisplay(projectorWindow, operatorDisplay(), false);
    }, 750);
  });
}

// The portable .exe keeps its library in a folder beside itself so it travels
// with the USB drive. Falls back to %APPDATA% if that folder isn't writable.
function usePortableDataFolder() {
  const exeDir = process.env.PORTABLE_EXECUTABLE_DIR;
  if (!exeDir) return;
  const dataDir = path.join(exeDir, 'GACC Worship Data');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const probe = path.join(dataDir, '.write-test');
    fs.writeFileSync(probe, '');
    fs.rmSync(probe);
    app.setPath('userData', dataDir);
  } catch {
    // Read-only location: keep the default data folder.
  }
}

usePortableDataFolder();

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!alive(mainWindow)) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  if (process.platform === 'win32') app.setAppUserModelId('org.gacc.worship');
  app.whenReady().then(() => {
    registerAppProtocol();
    registerVideoConverter();
    hardenSessions();
    buildMenu();
    watchDisplays();
    createMainWindow();
  });
  app.on('window-all-closed', () => app.quit());
}
