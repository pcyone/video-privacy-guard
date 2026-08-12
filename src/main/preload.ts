import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  AppConfig,
  CompletionSummary,
  HardwareCapabilities,
  LogEntry,
  PrivacyDependencies,
  PrivacyExportResult,
  PrivacyOptions,
  PrivacyProgress,
  PrivacyScanResult,
  QueueSnapshot
} from '../shared/types';

function subscribe<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api = {
  getConfig: (): Promise<AppConfig> => ipcRenderer.invoke('config:get'),
  updateConfig: (partial: Partial<AppConfig>): Promise<AppConfig> =>
    ipcRenderer.invoke('config:update', partial),
  selectFiles: (): Promise<string[]> => ipcRenderer.invoke('dialog:select-files'),
  selectVideos: (): Promise<string[]> => ipcRenderer.invoke('dialog:select-videos'),
  selectFolder: (): Promise<string | undefined> => ipcRenderer.invoke('dialog:select-folder'),
  selectInputFolder: (): Promise<string[]> => ipcRenderer.invoke('dialog:select-input-folder'),
  selectOutputFolder: (): Promise<string | undefined> =>
    ipcRenderer.invoke('dialog:select-output-folder'),
  addFiles: (paths: string[], outputDir?: string): Promise<QueueSnapshot> =>
    ipcRenderer.invoke('queue:add-files', paths, outputDir),
  startQueue: (): Promise<QueueSnapshot> => ipcRenderer.invoke('queue:start'),
  pauseQueue: (): Promise<QueueSnapshot> => ipcRenderer.invoke('queue:pause'),
  resumeQueue: (): Promise<QueueSnapshot> => ipcRenderer.invoke('queue:resume'),
  pauseJob: (jobId: string): Promise<QueueSnapshot> => ipcRenderer.invoke('queue:pause-job', jobId),
  resumeJob: (jobId: string): Promise<QueueSnapshot> =>
    ipcRenderer.invoke('queue:resume-job', jobId),
  cancelJob: (jobId: string): Promise<QueueSnapshot> =>
    ipcRenderer.invoke('queue:cancel-job', jobId),
  clearFinished: (): Promise<QueueSnapshot> => ipcRenderer.invoke('queue:clear-finished'),
  getSnapshot: (): Promise<QueueSnapshot> => ipcRenderer.invoke('queue:snapshot'),
  getCapabilities: (): Promise<HardwareCapabilities> => ipcRenderer.invoke('system:capabilities'),
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  openPath: (pathValue: string): Promise<string> => ipcRenderer.invoke('shell:open-path', pathValue),
  getLogPath: (): Promise<string> => ipcRenderer.invoke('logs:path'),
  getPrivacyDependencies: (): Promise<PrivacyDependencies> =>
    ipcRenderer.invoke('privacy:dependencies'),
  scanPrivacy: (inputPath: string, options: PrivacyOptions): Promise<PrivacyScanResult> =>
    ipcRenderer.invoke('privacy:scan', inputPath, options),
  exportPrivacy: (
    inputPath: string,
    reportPath: string,
    options: PrivacyOptions
  ): Promise<PrivacyExportResult> => ipcRenderer.invoke('privacy:export', inputPath, reportPath, options),
  cancelPrivacy: (): Promise<void> => ipcRenderer.invoke('privacy:cancel'),
  onQueueUpdate: (callback: (snapshot: QueueSnapshot) => void): (() => void) =>
    subscribe('queue:update', callback),
  onLogEntry: (callback: (entry: LogEntry) => void): (() => void) =>
    subscribe('logs:entry', callback),
  onComplete: (callback: (summary: CompletionSummary) => void): (() => void) =>
    subscribe('conversion:complete', callback),
  onCapabilities: (callback: (capabilities: HardwareCapabilities) => void): (() => void) =>
    subscribe('system:capabilities', callback),
  onPrivacyProgress: (callback: (progress: PrivacyProgress) => void): (() => void) =>
    subscribe('privacy:progress', callback)
};

contextBridge.exposeInMainWorld('converter', api);

export type ConverterApi = typeof api;
