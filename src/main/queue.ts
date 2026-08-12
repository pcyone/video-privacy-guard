import { EventEmitter } from 'node:events';
import { constants } from 'node:fs';
import { access, mkdir, rename, stat, statfs, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, parse } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type {
  AppConfig,
  CodecAnalysis,
  CompletionSummary,
  ConversionJob,
  HardwareCapabilities,
  JobStatus,
  QueueSnapshot,
  QueueStats
} from '../shared/types';
import { ConfigStore } from './config';
import { FfmpegService } from './ffmpeg';
import { AppLogger } from './logger';

interface ActiveProcess {
  process?: ChildProcessWithoutNullStreams;
  pausedBySignal: boolean;
  pauseRequested: boolean;
  cancelRequested: boolean;
  tempOutputPath?: string;
}

class PausedConversionError extends Error {
  constructor() {
    super('任务已暂停');
  }
}

class CanceledConversionError extends Error {
  constructor() {
    super('任务已取消');
  }
}

function isFinished(status: JobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

function isMkvPath(pathValue: string): boolean {
  return extname(pathValue).toLowerCase() === '.mkv';
}

async function exists(pathValue: string): Promise<boolean> {
  try {
    await access(pathValue);
    return true;
  } catch {
    return false;
  }
}

function parseProgressLine(line: string): [string, string] | undefined {
  const index = line.indexOf('=');
  if (index === -1) return undefined;
  return [line.slice(0, index), line.slice(index + 1)];
}

function parseSpeed(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const number = Number(value.replace('x', '').trim());
  return Number.isFinite(number) ? number : undefined;
}

function humanEncoderName(encoder: string): string {
  if (encoder === 'copy') return 'Remux';
  if (encoder === 'h264_videotoolbox') return 'Apple VideoToolbox';
  if (encoder === 'h264_nvenc') return 'NVIDIA NVENC';
  if (encoder === 'h264_qsv') return 'Intel Quick Sync';
  if (encoder === 'h264_amf') return 'AMD AMF';
  return 'libx264';
}

export class ConversionQueue extends EventEmitter {
  private jobs = new Map<string, ConversionJob>();
  private active = new Map<string, ActiveProcess>();
  private paused = false;
  private capabilities?: HardwareCapabilities;
  private summaryEmitted = true;
  private batchStartedAt = Date.now();
  private lastEmitAt = 0;

  constructor(
    private readonly configStore: ConfigStore,
    private readonly ffmpeg: FfmpegService,
    private readonly logger: AppLogger
  ) {
    super();
  }

  setCapabilities(capabilities: HardwareCapabilities): void {
    this.capabilities = capabilities;
  }

  getSnapshot(): QueueSnapshot {
    const jobs = [...this.jobs.values()].sort((a, b) => a.createdAt - b.createdAt);
    return {
      jobs,
      stats: this.getStats(jobs),
      paused: this.paused
    };
  }

  async addFiles(paths: string[], outputDir?: string, autoStart = false): Promise<ConversionJob[]> {
    const config = this.configStore.get();
    const selectedOutputDir = outputDir || config.defaultOutputDir;
    await mkdir(selectedOutputDir, { recursive: true });

    const existingInputs = new Set([...this.jobs.values()].map((job) => job.inputPath));
    const added: ConversionJob[] = [];

    for (const inputPath of paths) {
      if (!isMkvPath(inputPath) || existingInputs.has(inputPath)) continue;

      const fileStat = await stat(inputPath).catch(() => undefined);
      const job: ConversionJob = {
        id: randomUUID(),
        inputPath,
        fileName: basename(inputPath),
        outputDir: selectedOutputDir,
        status: 'queued',
        mode: 'pending',
        progress: 0,
        sizeBytes: fileStat?.size,
        createdAt: Date.now()
      };

      this.jobs.set(job.id, job);
      existingInputs.add(inputPath);
      added.push(job);
      this.logger.info(`加入队列：${inputPath}`, job.id);
    }

    if (added.length > 0) {
      this.summaryEmitted = false;
      this.batchStartedAt = Date.now();
      this.emitUpdate(true);
      if (autoStart) {
        this.start();
      }
    }

    return added;
  }

  start(): void {
    this.paused = false;
    for (const job of this.jobs.values()) {
      if (job.status === 'paused' && !this.active.has(job.id)) {
        job.status = 'queued';
        job.message = undefined;
      }
    }
    this.emitUpdate(true);
    void this.pump();
  }

  pauseQueue(): void {
    this.paused = true;
    for (const job of this.jobs.values()) {
      if (job.status === 'queued') {
        job.status = 'paused';
        job.message = '队列已暂停';
      }
      if (job.status === 'converting' || job.status === 'analyzing') {
        this.pauseJob(job.id);
      }
    }
    this.logger.info('队列已暂停');
    this.emitUpdate(true);
  }

  resumeQueue(): void {
    this.paused = false;
    for (const job of this.jobs.values()) {
      if (job.status === 'paused') {
        this.resumeJob(job.id);
      }
    }
    this.logger.info('队列已恢复');
    this.emitUpdate(true);
    void this.pump();
  }

  pauseJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || isFinished(job.status)) return;

    const active = this.active.get(jobId);
    if (active?.process) {
      if (process.platform !== 'win32') {
        active.process.kill('SIGSTOP');
        active.pausedBySignal = true;
        job.status = 'paused';
        job.message = '任务已暂停';
      } else {
        active.pauseRequested = true;
        active.process.kill('SIGTERM');
        job.status = 'paused';
        job.message = 'Windows 下恢复会从当前任务开头重新转换';
      }
    } else if (active) {
      active.pauseRequested = true;
      job.status = 'paused';
      job.message = '任务会在当前分析步骤结束后暂停';
    } else {
      job.status = 'paused';
      job.message = '任务已暂停';
    }

    this.logger.info(`暂停任务：${job.fileName}`, job.id);
    this.emitUpdate(true);
  }

  resumeJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'paused') return;

    const active = this.active.get(jobId);
    if (active?.process && active.pausedBySignal) {
      active.process.kill('SIGCONT');
      active.pausedBySignal = false;
      job.status = 'converting';
      job.message = '继续转换';
    } else if (active?.pauseRequested) {
      active.pauseRequested = false;
      job.status = 'analyzing';
      job.message = '继续处理';
    } else {
      job.status = 'queued';
      job.message = undefined;
    }

    this.logger.info(`恢复任务：${job.fileName}`, job.id);
    this.emitUpdate(true);
    void this.pump();
  }

  cancelJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || isFinished(job.status)) return;

    const active = this.active.get(jobId);
    if (active) {
      active.cancelRequested = true;
    }
    if (active?.process) {
      active.process.kill('SIGTERM');
    }

    job.status = 'canceled';
    job.message = '已取消';
    job.completedAt = Date.now();
    this.logger.warn(`取消任务：${job.fileName}`, job.id);
    this.emitUpdate(true);
    void this.pump();
  }

  clearFinished(): void {
    for (const [id, job] of this.jobs.entries()) {
      if (isFinished(job.status)) {
        this.jobs.delete(id);
      }
    }
    this.summaryEmitted = this.jobs.size === 0;
    this.emitUpdate(true);
  }

  private async pump(): Promise<void> {
    if (this.paused) return;

    const config = this.configStore.get();
    const capacity = Math.max(1, Math.min(8, config.maxConcurrentJobs));
    const activeCount = this.active.size;
    const slots = capacity - activeCount;
    if (slots <= 0) return;

    const queued = [...this.jobs.values()]
      .filter((job) => job.status === 'queued' && !this.active.has(job.id))
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, slots);

    for (const job of queued) {
      void this.processJob(job);
    }
  }

  private async processJob(job: ConversionJob): Promise<void> {
    const config = this.configStore.get();
    const active: ActiveProcess = {
      pausedBySignal: false,
      pauseRequested: false,
      cancelRequested: false
    };
    this.active.set(job.id, active);

    job.status = 'analyzing';
    job.startedAt = Date.now();
    job.message = '正在分析编码';
    this.emitUpdate(true);

    try {
      await this.ffmpeg.assertReadableFile(job.inputPath);
      await this.ensureOutputWritable(job.outputDir);
      const analysis = await this.ffmpeg.analyze(job.inputPath);
      this.throwIfStopped(active);
      this.applyAnalysis(job, analysis);

      if (!this.capabilities || !this.capabilities.ffmpegAvailable || !this.capabilities.ffprobeAvailable) {
        this.capabilities = await this.ffmpeg.inspectBinaries(config);
      }
      if (!this.capabilities.ffmpegAvailable || !this.capabilities.ffprobeAvailable) {
        throw new Error(this.capabilities.error || 'FFmpeg 或 FFprobe 不可用');
      }
      this.throwIfStopped(active);

      const outputPath = await this.resolveOutputPath(job, config.overwriteOutput);
      const tempOutputPath = this.partPath(outputPath, job.id);
      await this.ensureEnoughSpace(job, analysis);

      const plan = this.ffmpeg.buildPlan(
        job.inputPath,
        tempOutputPath,
        analysis,
        config,
        this.capabilities
      );
      job.outputPath = outputPath;
      job.encoder = humanEncoderName(plan.encoder);
      job.status = 'converting';
      job.message = analysis.canRemux ? '无损 Remux 中' : `转码中：${job.encoder}`;
      this.logger.info(
        `${job.fileName} 使用 ${job.encoder}，模式：${analysis.canRemux ? 'Remux' : '转码'}`,
        job.id
      );
      if (analysis.reasons.length > 0) {
        this.logger.info(`转码原因：${analysis.reasons.join('；')}`, job.id);
      }
      if (plan.subtitleNote) {
        this.logger.warn(plan.subtitleNote, job.id);
      }
      this.emitUpdate(true);

      active.tempOutputPath = tempOutputPath;

      await this.runFfmpeg(job, plan.args, active);
      await this.finishOutput(tempOutputPath, outputPath, config.overwriteOutput);

      if (config.deleteSourceOnSuccess) {
        await unlink(job.inputPath).catch((error) => {
          this.logger.warn(`删除原 MKV 失败：${error instanceof Error ? error.message : String(error)}`, job.id);
        });
      }

      job.progress = 100;
      job.status = 'completed';
      job.message = analysis.canRemux ? 'Remux 完成' : '转换完成';
      job.completedAt = Date.now();
      job.elapsedSeconds = Math.max(0, Math.round((job.completedAt - (job.startedAt || job.completedAt)) / 1000));
      this.logger.info(`完成：${outputPath}`, job.id);
    } catch (error) {
      await this.cleanupTemp(this.active.get(job.id)?.tempOutputPath);
      if (error instanceof PausedConversionError) {
        job.status = 'paused';
        job.message = '任务已暂停';
        this.logger.info(`任务已暂停：${job.fileName}`, job.id);
      } else if (error instanceof CanceledConversionError || active.cancelRequested) {
        job.status = 'canceled';
        job.message = '已取消';
        job.completedAt = Date.now();
      } else {
        job.status = 'failed';
        job.error = this.normalizeError(error);
        job.message = job.error;
        job.completedAt = Date.now();
        this.logger.error(`失败：${job.error}`, job.id);
      }
    } finally {
      this.active.delete(job.id);
      this.emitUpdate(true);
      this.maybeEmitCompletion();
      void this.pump();
    }
  }

  private applyAnalysis(job: ConversionJob, analysis: CodecAnalysis): void {
    job.durationSeconds = analysis.durationSeconds;
    job.videoCodec = analysis.videoCodec;
    job.audioCodec = analysis.audioCodec;
    job.pixelFormat = analysis.pixelFormat;
    job.mode = analysis.canRemux ? 'remux' : 'transcode';
    job.message = analysis.canRemux ? '符合 H.264 + AAC，准备 Remux' : '需要重新编码';
  }

  private throwIfStopped(active: ActiveProcess): void {
    if (active.cancelRequested) {
      throw new CanceledConversionError();
    }
    if (active.pauseRequested) {
      throw new PausedConversionError();
    }
  }

  private async runFfmpeg(
    job: ConversionJob,
    args: string[],
    active: ActiveProcess
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const outputPath = args.at(-1);
      const processArgs = outputPath
        ? [...args.slice(0, -1), '-progress', 'pipe:1', '-nostats', outputPath]
        : [...args, '-progress', 'pipe:1', '-nostats'];
      const processRef = this.ffmpeg.spawn(processArgs);
      active.process = processRef;
      let progressBuffer = '';
      let lastOutTimeSeconds = 0;

      processRef.stdout.on('data', (chunk: Buffer) => {
        progressBuffer += chunk.toString('utf8');
        const lines = progressBuffer.split(/\r?\n/);
        progressBuffer = lines.pop() || '';

        for (const line of lines) {
          const parsed = parseProgressLine(line);
          if (!parsed) continue;
          const [key, value] = parsed;

          if (key === 'out_time_ms' || key === 'out_time_us') {
            lastOutTimeSeconds = Number(value) / 1_000_000;
          }
          if (key === 'speed') {
            job.speed = value;
          }
          if (key === 'progress') {
            this.updateProgress(job, lastOutTimeSeconds, parseSpeed(job.speed));
          }
        }
      });

      processRef.stderr.on('data', (chunk: Buffer) => {
        const message = chunk.toString('utf8').trim();
        if (message) {
          this.logger.debug(message, job.id);
        }
      });

      processRef.on('error', (error) => {
        reject(error);
      });

      processRef.on('close', (code) => {
        active.process = undefined;
        if (active.cancelRequested) {
          reject(new CanceledConversionError());
          return;
        }
        if (active.pauseRequested) {
          reject(new PausedConversionError());
          return;
        }
        if (code === 0) {
          resolve();
          return;
        }
        reject(new Error(`FFmpeg 退出码：${code}`));
      });
    });
  }

  private updateProgress(job: ConversionJob, outTimeSeconds: number, speed?: number): void {
    const duration = job.durationSeconds || 0;
    if (duration > 0) {
      job.progress = Math.max(0, Math.min(99.5, (outTimeSeconds / duration) * 100));
      if (speed && speed > 0) {
        const remainingMediaSeconds = Math.max(0, duration - outTimeSeconds);
        job.etaSeconds = Math.round(remainingMediaSeconds / speed);
      }
    } else if (job.mode === 'remux') {
      job.progress = Math.min(99, job.progress + 3);
    }

    if (job.startedAt) {
      job.elapsedSeconds = Math.max(0, Math.round((Date.now() - job.startedAt) / 1000));
    }

    this.emitUpdate();
  }

  private async ensureOutputWritable(outputDir: string): Promise<void> {
    await mkdir(outputDir, { recursive: true });
    await access(outputDir, constants.W_OK).catch(() => {
      throw new Error(`输出目录无写入权限：${outputDir}`);
    });
  }

  private async ensureEnoughSpace(job: ConversionJob, analysis: CodecAnalysis): Promise<void> {
    try {
      const fileStat = await stat(job.inputPath);
      const disk = await statfs(job.outputDir);
      const available = Number(disk.bavail) * Number(disk.bsize);
      const multiplier = analysis.canRemux ? 1.1 : 2.2;
      const required = fileStat.size * multiplier;
      if (available < required) {
        throw new Error(
          `输出磁盘空间不足，需要约 ${Math.ceil(required / 1024 / 1024)} MB，可用 ${Math.floor(
            available / 1024 / 1024
          )} MB`
        );
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('空间不足')) {
        throw error;
      }
      this.logger.warn(`磁盘空间预检失败，将继续尝试转换：${this.normalizeError(error)}`, job.id);
    }
  }

  private async resolveOutputPath(job: ConversionJob, overwrite: boolean): Promise<string> {
    const parsed = parse(job.inputPath);
    const base = parsed.name || 'converted';
    let candidate = join(job.outputDir, `${base}.mp4`);
    if (overwrite) {
      return candidate;
    }

    let index = 1;
    while (await exists(candidate)) {
      candidate = join(job.outputDir, `${base}-${index}.mp4`);
      index += 1;
    }
    return candidate;
  }

  private partPath(outputPath: string, jobId: string): string {
    const parsed = parse(outputPath);
    return join(parsed.dir, `${parsed.name}.${jobId}.part.mp4`);
  }

  private async finishOutput(tempOutputPath: string, outputPath: string, overwrite: boolean): Promise<void> {
    await mkdir(dirname(outputPath), { recursive: true });
    if (overwrite && (await exists(outputPath))) {
      await unlink(outputPath);
    }
    await rename(tempOutputPath, outputPath);
  }

  private async cleanupTemp(tempOutputPath?: string): Promise<void> {
    if (!tempOutputPath) return;
    await unlink(tempOutputPath).catch(() => undefined);
  }

  private getStats(jobs: ConversionJob[]): QueueStats {
    const stats: QueueStats = {
      total: jobs.length,
      queued: jobs.filter((job) => job.status === 'queued').length,
      active: jobs.filter((job) => job.status === 'analyzing' || job.status === 'converting').length,
      paused: jobs.filter((job) => job.status === 'paused').length,
      completed: jobs.filter((job) => job.status === 'completed').length,
      failed: jobs.filter((job) => job.status === 'failed').length,
      canceled: jobs.filter((job) => job.status === 'canceled').length,
      allFinished: jobs.length > 0 && jobs.every((job) => isFinished(job.status))
    };

    const completed = jobs.filter((job) => job.status === 'completed');
    const totalMediaSeconds = completed.reduce((sum, job) => sum + (job.durationSeconds || 0), 0);
    const totalElapsedSeconds = completed.reduce((sum, job) => sum + (job.elapsedSeconds || 0), 0);
    if (totalElapsedSeconds > 0 && totalMediaSeconds > 0) {
      stats.averageSpeed = `${(totalMediaSeconds / totalElapsedSeconds).toFixed(2)}x`;
      stats.totalElapsedSeconds = totalElapsedSeconds;
    }

    return stats;
  }

  private maybeEmitCompletion(): void {
    const snapshot = this.getSnapshot();
    if (this.summaryEmitted || !snapshot.stats.allFinished) return;

    const elapsedSeconds = Math.max(0, Math.round((Date.now() - this.batchStartedAt) / 1000));
    const summary: CompletionSummary = {
      total: snapshot.stats.total,
      completed: snapshot.stats.completed,
      failed: snapshot.stats.failed,
      canceled: snapshot.stats.canceled,
      elapsedSeconds,
      averageSpeed: snapshot.stats.averageSpeed,
      allSucceeded: snapshot.stats.failed === 0 && snapshot.stats.canceled === 0
    };

    this.summaryEmitted = true;
    this.emit('complete', summary);
  }

  private emitUpdate(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastEmitAt < 400) return;
    this.lastEmitAt = now;
    this.emit('update', this.getSnapshot());
  }

  private normalizeError(error: unknown): string {
    if (error instanceof Error) {
      if (error.message.includes('ENOENT')) return 'FFmpeg/FFprobe 缺失或文件路径不存在';
      if (error.message.includes('Invalid data found')) return '文件损坏或编码异常，FFmpeg 无法读取';
      if (error.message.includes('Permission denied') || error.message.includes('EACCES')) {
        return '输出目录无权限或文件被占用';
      }
      if (error.message.includes('ENOSPC')) return '磁盘空间不足';
      return error.message;
    }
    return String(error);
  }
}
