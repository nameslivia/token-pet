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
  on: (channel, fn) => {
    if (['usage', 'pet-state', 'config', 'agent-event', 'agent-sessions', 'show-agents', 'agents-cleared', 'panel-state', 'layout'].includes(channel)) {
      ipcRenderer.on(channel, (_e, data) => fn(data));
    }
  }
});
