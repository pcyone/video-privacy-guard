import chokidar, { type FSWatcher } from 'chokidar';
import { extname } from 'node:path';
import { stat } from 'node:fs/promises';
import type { AppConfig } from '../shared/types';
import { ConversionQueue } from './queue';
import { AppLogger } from './logger';

function isMkv(pathValue: string): boolean {
  return extname(pathValue).toLowerCase() === '.mkv';
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForStableFile(pathValue: string, attempts = 3): Promise<boolean> {
  let previousSize = -1;
  let stableCount = 0;

  for (let index = 0; index < attempts + 8; index += 1) {
    const fileStat = await stat(pathValue).catch(() => undefined);
    if (!fileStat || !fileStat.isFile()) return false;

    if (fileStat.size > 0 && fileStat.size === previousSize) {
      stableCount += 1;
      if (stableCount >= attempts) return true;
    } else {
      stableCount = 0;
    }

    previousSize = fileStat.size;
    await sleep(2000);
  }

  return false;
}

export class FolderWatcher {
  private watcher?: FSWatcher;
  private pending = new Set<string>();
  private currentDir = '';

  constructor(
    private readonly queue: ConversionQueue,
    private readonly logger: AppLogger
  ) {}

  async applyConfig(config: AppConfig): Promise<void> {
    if (!config.monitorEnabled || !config.monitorDir) {
      await this.stop();
      return;
    }

    if (this.currentDir === config.monitorDir && this.watcher) {
      return;
    }

    await this.start(config.monitorDir, config.monitorOutputDir || config.defaultOutputDir);
  }

  async start(directory: string, outputDir: string): Promise<void> {
    await this.stop();
    this.currentDir = directory;
    this.logger.info(`启动监控文件夹：${directory}`);

    this.watcher = chokidar.watch(directory, {
      ignoreInitial: true,
      awaitWriteFinish: {
        stabilityThreshold: 2500,
        pollInterval: 1000
      }
    });

    this.watcher.on('add', (pathValue) => {
      if (!isMkv(pathValue) || this.pending.has(pathValue)) return;
      this.pending.add(pathValue);
      void this.enqueueWhenStable(pathValue, outputDir);
    });

    this.watcher.on('error', (error) => {
      this.logger.error(`监控文件夹失败：${error instanceof Error ? error.message : String(error)}`);
    });
  }

  async stop(): Promise<void> {
    if (!this.watcher) return;
    this.logger.info(`停止监控文件夹：${this.currentDir}`);
    await this.watcher.close();
    this.watcher = undefined;
    this.currentDir = '';
    this.pending.clear();
  }

  private async enqueueWhenStable(pathValue: string, outputDir: string): Promise<void> {
    try {
      this.logger.info(`检测到新 MKV，等待写入完成：${pathValue}`);
      const stable = await waitForStableFile(pathValue);
      if (!stable) {
        this.logger.warn(`文件长时间未稳定，暂不转换：${pathValue}`);
        return;
      }
      await this.queue.addFiles([pathValue], outputDir, true);
    } finally {
      this.pending.delete(pathValue);
    }
  }
}
