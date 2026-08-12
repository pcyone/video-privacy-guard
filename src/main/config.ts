import { app } from 'electron';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AppConfig } from '../shared/types';

export class ConfigStore {
  private filePath: string;
  private config: AppConfig;

  constructor() {
    const videosDir = app.getPath('videos');
    const defaultOutputDir = join(videosDir, 'MKV Auto Converter');

    this.filePath = join(app.getPath('userData'), 'config.json');
    this.config = {
      defaultOutputDir,
      overwriteOutput: false,
      crf: 18,
      preset: 'medium',
      deleteSourceOnSuccess: false,
      enableSound: true,
      maxConcurrentJobs: 2,
      hardwareAcceleration: true,
      hardwareMode: 'auto',
      monitorEnabled: false,
      monitorDir: '',
      monitorOutputDir: join(defaultOutputDir, 'output'),
      theme: 'system',
      privacyPlatform: 'douyin',
      privacyMode: 'mosaic',
      privacyScanInterval: 0.5,
      privacyTimePadding: 0.5,
      privacyExpandRatio: 0.15,
      privacyOcrBackend: 'auto',
      privacyQrBackend: 'auto',
      privacyReportRawText: false
    };
  }

  get path(): string {
    return this.filePath;
  }

  get(): AppConfig {
    return { ...this.config };
  }

  async load(): Promise<AppConfig> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const saved = JSON.parse(raw) as Partial<AppConfig>;
      this.config = { ...this.config, ...saved };
    } catch {
      await this.save();
    }

    await mkdir(this.config.defaultOutputDir, { recursive: true });
    if (this.config.monitorOutputDir) {
      await mkdir(this.config.monitorOutputDir, { recursive: true });
    }

    return this.get();
  }

  async update(partial: Partial<AppConfig>): Promise<AppConfig> {
    this.config = {
      ...this.config,
      ...partial,
      crf: Math.max(12, Math.min(30, Number(partial.crf ?? this.config.crf))),
      maxConcurrentJobs: Math.max(
        1,
        Math.min(8, Number(partial.maxConcurrentJobs ?? this.config.maxConcurrentJobs))
      ),
      privacyScanInterval: Math.max(
        0.1,
        Math.min(10, Number(partial.privacyScanInterval ?? this.config.privacyScanInterval))
      ),
      privacyTimePadding: Math.max(
        0,
        Math.min(5, Number(partial.privacyTimePadding ?? this.config.privacyTimePadding))
      ),
      privacyExpandRatio: Math.max(
        0,
        Math.min(1, Number(partial.privacyExpandRatio ?? this.config.privacyExpandRatio))
      )
    };

    if (partial.defaultOutputDir) {
      await mkdir(partial.defaultOutputDir, { recursive: true });
    }
    if (partial.monitorOutputDir) {
      await mkdir(partial.monitorOutputDir, { recursive: true });
    }

    await this.save();
    return this.get();
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(this.config, null, 2), 'utf8');
  }
}
