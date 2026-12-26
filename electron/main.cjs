const { app, BrowserWindow, screen, ipcMain, powerSaveBlocker, session, desktopCapturer } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { executeMediaProxy, executeOnlineSearch } = require('../server/mediaProxyCore.cjs');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

let httpServer = null;
let serverUrl = '';
let mainWindow = null;
let projectorWindow = null;
let projectorDisplayId = null;
let projectorReady = false;
let lastStateJson = null;
let currentDisplayInfo = { connected: false };
let powerSaveId = null;
let manuallyDismissed = false;

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(data));
}

async function handleMediaProxy(reqUrl, res) {
  const result = await executeMediaProxy(reqUrl.searchParams.get('url') || '');
  if (result.body) {
    res.writeHead(result.status, result.headers || { 'Content-Type': 'application/octet-stream' });
    res.end(result.body);
    return;
  }
  sendJson(res, result.status, result.json || { error: 'Proxy request failed' });
}

async function handleOnlineSearch(reqUrl, res) {
  const result = await executeOnlineSearch({
    source: reqUrl.searchParams.get('source') || undefined,
    q: reqUrl.searchParams.get('q') || undefined,
    url: reqUrl.searchParams.get('url') || undefined,
  });
  sendJson(res, result.status, result.json || { items: [] });
}


function resolveDistDir() {
  const packagedDist = path.join(__dirname, 'dist');
  if (fs.existsSync(path.join(packagedDist, 'index.html'))) {
    return packagedDist;
  }
  const devDist = path.join(__dirname, '..', 'dist');
  return devDist;
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const distDir = resolveDistDir();
    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (reqUrl.pathname === '/api/media-proxy') {
          await handleMediaProxy(reqUrl, res);
          return;
        }
        if (reqUrl.pathname === '/api/online-search') {
          await handleOnlineSearch(reqUrl, res);
          return;
        }
        let relPath = decodeURIComponent(reqUrl.pathname);
        if (relPath === '/' || relPath === '') relPath = '/index.html';
        const candidate = path.resolve(distDir, '.' + relPath);
        if (!candidate.startsWith(distDir)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        let targetFile = candidate;
        if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
          targetFile = path.join(distDir, 'index.html');
        }
        if (!fs.existsSync(targetFile)) {
          res.writeHead(404);
          res.end('Build not found. Run npm run build first.');
          return;
        }
        const ext = path.extname(targetFile).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Cache-Control': 'no-cache',
        });
        fs.createReadStream(targetFile).pipe(res);
      } catch {
        res.writeHead(500);
        res.end('Internal server error');
      }
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local desktop server'));
        return;
      }
      httpServer = server;
      serverUrl = `http://127.0.0.1:${addr.port}`;
      resolve(serverUrl);
    });
  });
}

function notifyController(info) {
  currentDisplayInfo = info;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('lumenmap:externalDisplayChanged', info);
  }
}

function closeProjectorWindow() {
  projectorReady = false;
  projectorDisplayId = null;
  if (projectorWindow && !projectorWindow.isDestroyed()) {
    try {
      projectorWindow.close();
    } catch {
      // ignore
    }
  }
  projectorWindow = null;
}

function syncExternalDisplay() {
  if (!serverUrl) return;
  const primary = screen.getPrimaryDisplay();
  const external = screen.getAllDisplays().find((d) => d.id !== primary.id);

  if (!external) {
    manuallyDismissed = false;
    closeProjectorWindow();
    notifyController({ connected: false });
    return;
  }

  if (manuallyDismissed) {
    notifyController({ connected: false });
    return;
  }

  const info = {
    connected: true,
    displayId: external.id,
    name: external.label || 'HDMI Projector',
    width: Math.round(external.size.width * (external.scaleFactor || 1)),
    height: Math.round(external.size.height * (external.scaleFactor || 1)),
  };

  if (!projectorWindow || projectorWindow.isDestroyed() || projectorDisplayId !== external.id) {
    closeProjectorWindow();
    projectorDisplayId = external.id;
    projectorReady = false;

    const bounds = external.bounds;
    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      fullscreen: true,
      autoHideMenuBar: true,
      skipTaskbar: true,
      backgroundColor: '#000000',
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });

    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) {
        win.setBounds(bounds);
        win.setFullScreen(true);
        win.showInactive();
      }
    });

    win.webContents.on('did-finish-load', () => {
      projectorReady = true;
      if (lastStateJson && !win.isDestroyed()) {
        win.webContents.send('lumenmap:nativeState', lastStateJson);
      }
    });

    win.on('closed', () => {
      if (projectorWindow === win) {
        projectorWindow = null;
        projectorReady = false;
        projectorDisplayId = null;
        notifyController({ connected: false });
      }
    });

    projectorWindow = win;
    void win.loadURL(`${serverUrl}/?projector=1&native=1`);
  }

  notifyController(info);
}

function createMainWindow() {
  const iconCandidate = path.join(__dirname, '..', 'assets', 'icon.png');
  const win = new BrowserWindow({
    width: 1366,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    title: 'LumenMap Studio',
    backgroundColor: '#161424',
    autoHideMenuBar: true,
    icon: fs.existsSync(iconCandidate) ? iconCandidate : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.webContents.on('did-finish-load', () => {
    syncExternalDisplay();
  });

  win.on('closed', () => {
    mainWindow = null;
    closeProjectorWindow();
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  mainWindow = win;
  void win.loadURL(serverUrl);
}

ipcMain.on('lumenmap:get-external-display-info', (event) => {
  event.returnValue = JSON.stringify(currentDisplayInfo);
});

ipcMain.on('lumenmap:send-projector-state', (_event, stateJson) => {
  lastStateJson = stateJson;
  if (projectorWindow && !projectorWindow.isDestroyed() && projectorReady) {
    projectorWindow.webContents.send('lumenmap:nativeState', stateJson);
  }
});

ipcMain.on('lumenmap:send-audio-frame', (_event, audioJson) => {
  if (projectorWindow && !projectorWindow.isDestroyed() && projectorReady) {
    projectorWindow.webContents.send('lumenmap:nativeAudioFrame', audioJson);
  }
});

ipcMain.on('lumenmap:dismiss-projector', () => {
  manuallyDismissed = true;
  closeProjectorWindow();
  notifyController({ connected: false });
});

ipcMain.on('lumenmap:set-keep-screen-on', (_event, enabled) => {
  if (enabled) {
    if (powerSaveId === null) {
      powerSaveId = powerSaveBlocker.start('prevent-display-sleep');
    }
  } else if (powerSaveId !== null) {
    if (powerSaveBlocker.isStarted(powerSaveId)) {
      powerSaveBlocker.stop(powerSaveId);
    }
    powerSaveId = null;
  }
});

app.whenReady().then(async () => {
  try {
    session.defaultSession.setDisplayMediaRequestHandler(
      async (_request, callback) => {
        try {
          const sources = await desktopCapturer.getSources({ types: ['screen'] });
          if (sources.length === 0) {
            callback({});
            return;
          }
          if (process.platform === 'win32') {
            callback({ video: sources[0], audio: 'loopback' });
          } else {
            callback({ video: sources[0] });
          }
        } catch {
          callback({});
        }
      },
      { useSystemPicker: false },
    );
  } catch {
    // Older Electron or restricted display capture
  }

  await startStaticServer();
  createMainWindow();

  screen.on('display-added', () => {
    manuallyDismissed = false;
    syncExternalDisplay();
  });
  screen.on('display-removed', () => {
    syncExternalDisplay();
  });
  screen.on('display-metrics-changed', () => {
    syncExternalDisplay();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  closeProjectorWindow();
  if (httpServer) {
    try {
      httpServer.close();
    } catch {
      // ignore
    }
    httpServer = null;
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
