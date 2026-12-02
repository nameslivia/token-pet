const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pet', {
  setIgnore: (v) => ipcRenderer.send('set-ignore', v),
  dragStart: () => ipcRenderer.send('drag-start'),
  dragEnd: () => ipcRenderer.send('drag-end'),
  refresh: () => ipcRenderer.send('refresh'),
  contextMenu: () => ipcRenderer.send('context-menu'),
  agentsRead: () => ipcRenderer.send('agents-read'),
  panelAction: (action) => ipcRenderer.send('panel-action', action),
  panelResize: (height) => ipcRenderer.send('panel-resize', height),
  // 指令視窗
  commandRun: (req) => ipcRenderer.invoke('command-run', req),
  commandStop: (id) => ipcRenderer.send('command-stop', id),
  commandRemove: (id) => ipcRenderer.send('command-remove', id),
  commandPickDir: () => ipcRenderer.invoke('command-pick-dir'),
  commandOpenDir: (cwd) => ipcRenderer.send('command-open-dir', cwd),
  commandHide: () => ipcRenderer.send('command-hide'),
  // 訊息全文視窗
  openMessage: (msg) => ipcRenderer.send('message-open', msg),
  messageClose: () => ipcRenderer.send('message-close'),
  on: (channel, fn) => {
    if (['usage', 'pet-state', 'config', 'agent-event', 'agent-sessions', 'show-agents', 'agents-cleared', 'panel-state', 'layout', 'command-state', 'command-focus', 'pet-say', 'message-show'].includes(channel)) {
      ipcRenderer.on(channel, (_e, data) => fn(data));
    }
  }
});
