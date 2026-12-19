import { contextBridge, ipcRenderer } from 'electron';
import { CHANNELS, type LoreweaveApi } from './api.ts';

const api: LoreweaveApi = {
  appearance: {
    bootstrap: () => ipcRenderer.invoke(CHANNELS.appearanceBootstrap),
    update: (patch) => ipcRenderer.invoke(CHANNELS.appearanceUpdate, patch),
    rendererReady: () => ipcRenderer.send(CHANNELS.appearanceRendererReady),
    onSystemDarkChange(listener) {
      const handler = (_e: Electron.IpcRendererEvent, change: { systemDark: boolean; seq: number }) => listener(change);
      ipcRenderer.on(CHANNELS.appearanceSystemDark, handler);
      return () => ipcRenderer.off(CHANNELS.appearanceSystemDark, handler);
    },
  },
  project: {
    choose: () => ipcRenderer.invoke(CHANNELS.projectChoose),
    reopenLast: () => ipcRenderer.invoke(CHANNELS.projectReopenLast),
  },
  chapters: {
    list: (token) => ipcRenderer.invoke(CHANNELS.chaptersList, token),
    read: (file, token) => ipcRenderer.invoke(CHANNELS.chapterRead, file, token),
    hash: (file, token) => ipcRenderer.invoke(CHANNELS.chapterHash, file, token),
    write: (file, text, expectedHash, token, keepReplaced) => ipcRenderer.invoke(CHANNELS.chapterWrite, file, text, expectedHash, token, keepReplaced),
    create: (token) => ipcRenderer.invoke(CHANNELS.chapterCreate, token),
    search: (query, token) => ipcRenderer.invoke(CHANNELS.chaptersSearch, query, token),
    reissueId: (file, token) => ipcRenderer.invoke(CHANNELS.chapterReissueId, file, token),
    setTitle: (file, title, knownHash, token) => ipcRenderer.invoke(CHANNELS.chapterSetTitle, file, title, knownHash, token),
    onChangedOutside(listener) {
      const handler = (_e: Electron.IpcRendererEvent, change: { file: string; hash: string | null }) => listener(change);
      ipcRenderer.on(CHANNELS.chapterChangedOutside, handler);
      return () => ipcRenderer.off(CHANNELS.chapterChangedOutside, handler);
    },
  },
  ai: {
    status: () => ipcRenderer.invoke(CHANNELS.aiStatus),
    setKey: (key) => ipcRenderer.invoke(CHANNELS.aiSetKey, key),
    deleteKey: () => ipcRenderer.invoke(CHANNELS.aiDeleteKey),
    setModel: (model) => ipcRenderer.invoke(CHANNELS.aiSetModel, model),
    check: () => ipcRenderer.invoke(CHANNELS.aiCheck),
    setConsent: (consent) => ipcRenderer.invoke(CHANNELS.aiSetConsent, consent),
    analysisStatus: (token) => ipcRenderer.invoke(CHANNELS.aiAnalysisStatus, token),
    estimate: (files, token) => ipcRenderer.invoke(CHANNELS.aiEstimate, files, token),
    analyze: (files, token, model) => ipcRenderer.invoke(CHANNELS.aiAnalyze, files, token, model),
    cancel: () => ipcRenderer.invoke(CHANNELS.aiCancel),
    onProgress(listener) {
      const handler = (_e: Electron.IpcRendererEvent, progress: Parameters<typeof listener>[0]) => listener(progress);
      ipcRenderer.on(CHANNELS.aiProgress, handler);
      return () => ipcRenderer.off(CHANNELS.aiProgress, handler);
    },
    analysis: (file, token) => ipcRenderer.invoke(CHANNELS.aiAnalysis, file, token),
    planCheck: (file, token) => ipcRenderer.invoke(CHANNELS.aiPlanCheck, file, token),
    runCheck: (file, token, model) => ipcRenderer.invoke(CHANNELS.aiRunCheck, file, token, model),
    checkResult: (file, token) => ipcRenderer.invoke(CHANNELS.aiCheckResult, file, token),
    dismiss: (file, ord, token) => ipcRenderer.invoke(CHANNELS.aiDismiss, file, ord, token),
    undismiss: (file, ord, token) => ipcRenderer.invoke(CHANNELS.aiUndismiss, file, ord, token),
  },
  app: {
    onBeforeClose(listener) {
      const handler = (_event: unknown, attempt: number) => listener(attempt);
      ipcRenderer.on(CHANNELS.beforeClose, handler);
      return () => ipcRenderer.off(CHANNELS.beforeClose, handler);
    },
    replyClose: (proceed, attempt) => ipcRenderer.send(CHANNELS.replyClose, proceed, attempt),
    unsavedClose: (attempt) => ipcRenderer.send(CHANNELS.closeUnsaved, attempt),
    confirmDiscard: (message, kind) => ipcRenderer.invoke(CHANNELS.confirmDiscard, message, kind),
    onCloseCancelled(listener) {
      const handler = (_event: unknown, attempt: number) => listener(attempt);
      ipcRenderer.on(CHANNELS.closeCancelled, handler);
      return () => ipcRenderer.off(CHANNELS.closeCancelled, handler);
    },
  },
};

contextBridge.exposeInMainWorld('loreweave', api);
