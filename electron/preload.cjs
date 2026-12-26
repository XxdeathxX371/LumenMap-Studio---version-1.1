const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('LumenMapDesktopBridge', {
  sendProjectorState: (json) => {
    if (typeof json === 'string') {
      ipcRenderer.send('lumenmap:send-projector-state', json);
    }
  },
  sendAudioFrame: (json) => {
    if (typeof json === 'string') {
      ipcRenderer.send('lumenmap:send-audio-frame', json);
    }
  },
  getExternalDisplayInfo: () => {
    return ipcRenderer.sendSync('lumenmap:get-external-display-info');
  },
  dismissProjector: () => {
    ipcRenderer.send('lumenmap:dismiss-projector');
  },
  setKeepScreenOn: (enabled) => {
    ipcRenderer.send('lumenmap:set-keep-screen-on', Boolean(enabled));
  },
  hasSystemAudioLoopback: true,
});

ipcRenderer.on('lumenmap:externalDisplayChanged', (_event, info) => {
  try {
    window.__LUMENMAP_NATIVE_DISPLAY__ = info;
    window.dispatchEvent(
      new CustomEvent('lumenmap:externalDisplayChanged', { detail: info }),
    );
  } catch {
    // ignore
  }
});

ipcRenderer.on('lumenmap:nativeState', (_event, stateJson) => {
  try {
    window.__LUMENMAP_LAST_NATIVE_STATE__ = stateJson;
    window.dispatchEvent(
      new CustomEvent('lumenmap:nativeState', { detail: stateJson }),
    );
  } catch {
    // ignore
  }
});

ipcRenderer.on('lumenmap:nativeAudioFrame', (_event, audioJson) => {
  try {
    window.dispatchEvent(
      new CustomEvent('lumenmap:nativeAudioFrame', { detail: audioJson }),
    );
  } catch {
    // ignore
  }
});
