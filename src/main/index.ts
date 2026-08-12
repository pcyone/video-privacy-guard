import { app, BrowserWindow, dialog, ipcMain, Notification, shell } from 'electron';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { is } from '@electron-toolkit/utils';
import type {
  AppConfig,
  CompletionSummary,
  LogEntry,
  PrivacyOptions,
  PrivacyProgress,
  QueueSnapshot
} from '../shared/types';
import { ConfigStore } from './config';
import { FfmpegService } from './ffmpeg';
import { collectMkvFiles } from './files';
import { AppLogger } from './logger';
import { PrivacyService } from './privacy';
import { ConversionQueue } from './queue';
import { FolderWatcher } from './watcher';

const __dirname = dirname(fileURLToPath(import.meta.url));

let mainWindow: BrowserWindow | undefined;
let configStore: ConfigStore;
let ffmpeg: FfmpegService;
let logger: AppLogger;
let queue: ConversionQueue;
let watcher: FolderWatcher;
let privacy: PrivacyService;

function sendToRenderer<T>(channel: string, payload: T): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(channel, payload);
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1220,
    height: 820,
    minWidth: 980,
    minHeight: 680,
    title: 'Video Privacy Guard',
    backgroundColor: '#f7f8fa',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  if (is.dev && process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = undefined;
  });
}

function registerIpc(): void {
  ipcMain.handle('config:get', () => configStore.get());

  ipcMain.handle('config:update', async (_event, partial: Partial<AppConfig>) => {
    const config = await configStore.update(partial);
    await watcher.applyConfig(config);
    const shouldRefreshCapabilities =
      partial.hardwareAcceleration !== undefined || partial.hardwareMode !== undefined;
    if (shouldRefreshCapabilities) {
      const capabilities = await ffmpeg.inspectBinaries(config);
      queue.setCapabilities(capabilities);
      sendToRenderer('system:capabilities', capabilities);
    }
    return config;
  });

  ipcMain.handle('dialog:select-files', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: '选择 MKV 文件',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'MKV 视频', extensions: ['mkv'] }]
    });
    return result.canceled ? [] : result.filePaths;
  });

  ipcMain.handle('dialog:select-videos', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: '选择需要脱敏的视频',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '视频文件', extensions: ['mp4', 'mkv'] }]
    });
    return result.canceled ? [] : result.filePaths;
  });

  ipcMain.handle('dialog:select-input-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: '选择包含 MKV 的文件夹',
      properties: ['openDirectory']
    });
    if (result.canceled) return [];
    return collectMkvFiles(result.filePaths);
  });

  ipcMain.handle('dialog:select-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: '选择文件夹',
      properties: ['openDirectory', 'createDirectory']
    });
    return result.canceled ? undefined : result.filePaths[0];
  });

  ipcMain.handle('dialog:select-output-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: '选择输出目录',
      properties: ['openDirectory', 'createDirectory']
    });
    return result.canceled ? undefined : result.filePaths[0];
  });

  ipcMain.handle('queue:add-files', async (_event, paths: string[], outputDir?: string) => {
    await queue.addFiles(paths, outputDir);
    return queue.getSnapshot();
  });

  ipcMain.handle('queue:start', () => {
    queue.start();
    return queue.getSnapshot();
  });

  ipcMain.handle('queue:pause', () => {
    queue.pauseQueue();
    return queue.getSnapshot();
  });

  ipcMain.handle('queue:resume', () => {
    queue.resumeQueue();
    return queue.getSnapshot();
  });

  ipcMain.handle('queue:pause-job', (_event, jobId: string) => {
    queue.pauseJob(jobId);
    return queue.getSnapshot();
  });

  ipcMain.handle('queue:resume-job', (_event, jobId: string) => {
    queue.resumeJob(jobId);
    return queue.getSnapshot();
  });

  ipcMain.handle('queue:cancel-job', (_event, jobId: string) => {
    queue.cancelJob(jobId);
    return queue.getSnapshot();
  });

  ipcMain.handle('queue:clear-finished', () => {
    queue.clearFinished();
    return queue.getSnapshot();
  });

  ipcMain.handle('queue:snapshot', () => queue.getSnapshot());

  ipcMain.handle('system:capabilities', async () => {
    const capabilities = await ffmpeg.inspectBinaries(configStore.get());
    queue.setCapabilities(capabilities);
    return capabilities;
  });

  ipcMain.handle('shell:open-path', async (_event, pathValue: string) => {
    if (!pathValue) return 'empty path';
    return shell.openPath(pathValue);
  });

  ipcMain.handle('logs:path', () => logger.path);

  ipcMain.handle('privacy:dependencies', () => privacy.checkDependencies());

  ipcMain.handle('privacy:scan', async (_event, inputPath: string, options: PrivacyOptions) =>
    privacy.scan(inputPath, options)
  );

  ipcMain.handle(
    'privacy:export',
    async (_event, inputPath: string, reportPath: string, options: PrivacyOptions) =>
      privacy.export(inputPath, reportPath, options)
  );

  ipcMain.handle('privacy:cancel', () => {
    privacy.cancel();
  });
}

async function bootstrap(): Promise<void> {
  configStore = new ConfigStore();
  await configStore.load();
  logger = new AppLogger();
  ffmpeg = new FfmpegService();
  queue = new ConversionQueue(configStore, ffmpeg, logger);
  watcher = new FolderWatcher(queue, logger);
  privacy = new PrivacyService(ffmpeg, logger);

  registerIpc();

  queue.on('update', (snapshot: QueueSnapshot) => {
    sendToRenderer('queue:update', snapshot);
  });
  queue.on('complete', (summary: CompletionSummary) => {
    sendToRenderer('conversion:complete', summary);
    if (Notification.isSupported()) {
      new Notification({
        title: summary.allSucceeded ? '视频转换完成' : '视频转换结束',
        body: `成功 ${summary.completed}/${summary.total}，耗时 ${summary.elapsedSeconds} 秒`
      }).show();
    }
  });
  logger.on('entry', (entry: LogEntry) => {
    sendToRenderer('logs:entry', entry);
  });
  privacy.on('progress', (progress: PrivacyProgress) => {
    sendToRenderer('privacy:progress', progress);
  });

  const config = configStore.get();
  const capabilities = await ffmpeg.inspectBinaries(config);
  queue.setCapabilities(capabilities);
  if (!capabilities.ffmpegAvailable || !capabilities.ffprobeAvailable) {
    logger.warn(capabilities.error || '未检测到可用 FFmpeg/FFprobe');
  }
  await watcher.applyConfig(config);

  createWindow();
}

app.whenReady().then(() => {
  void bootstrap();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', () => {
  void watcher?.stop();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
