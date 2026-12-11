// Bridge for the few things the page can't do itself. Runs sandboxed: only electron's
// contextBridge / ipcRenderer / webUtils are available here.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('gaccDesktop', {
  // Re-encodes a video the app can't play (WMV, old AVI/FLV, HEVC...) to MP4 (H.264 + AAC).
  // Resolves to a File, or rejects with an Error whose message is shown to the operator.
  async convertVideo(file, onProgress) {
    const src = webUtils.getPathForFile(file);
    if (!src) throw new Error('This file has no path on disk, so it cannot be converted.');
    const listener = (_e, pct) => onProgress?.(pct);
    ipcRenderer.on('convert-progress', listener);
    try {
      const bytes = await ipcRenderer.invoke('convert-video', src);
      const name = file.name.replace(/\.[^.]+$/, '') + '.mp4';
      return new File([bytes], name, { type: 'video/mp4' });
    } finally {
      ipcRenderer.removeListener('convert-progress', listener);
    }
  },
});
