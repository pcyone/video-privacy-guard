import { app } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, parse } from 'node:path';
import { existsSync } from 'node:fs';
import type {
  PrivacyDependencies,
  PrivacyExportResult,
  PrivacyOptions,
  PrivacyProgress,
  PrivacyReport,
  PrivacyScanResult
} from '../shared/types';
import { FfmpegService } from './ffmpeg';
import { AppLogger } from './logger';

interface ActivePrivacyRun {
  process: ChildProcessWithoutNullStreams;
  inputPath: string;
  outputPath: string;
  reportPath?: string;
  canceled: boolean;
}

function isVideoPath(pathValue: string): boolean {
  const lower = pathValue.toLowerCase();
  return lower.endsWith('.mp4') || lower.endsWith('.mkv');
}

function sanitizeName(value: string): string {
  return value.replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^_+|_+$/g, '') || 'video';
}

function scriptPath(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, 'video_privacy_guard.py');
  }
  return join(app.getAppPath(), 'video_privacy_guard.py');
}

function pythonPath(): string {
  if (process.env.PRIVACY_GUARD_PYTHON || process.env.PYTHON_PATH || process.env.PYTHON) {
    return process.env.PRIVACY_GUARD_PYTHON || process.env.PYTHON_PATH || process.env.PYTHON || 'python3';
  }

  if (!app.isPackaged) {
    const venvPython =
      process.platform === 'win32'
        ? join(app.getAppPath(), '.venv', 'Scripts', 'python.exe')
        : join(app.getAppPath(), '.venv', 'bin', 'python');
    if (existsSync(venvPython)) {
      return venvPython;
    }
  }

  return 'python3';
}

function easyOcrModelDir(): string {
  if (process.env.EASYOCR_MODEL_DIR) {
    return process.env.EASYOCR_MODEL_DIR;
  }
  return app.isPackaged
    ? join(app.getPath('userData'), 'easyocr-models')
    : join(app.getAppPath(), '.easyocr-models');
}

function parseCliProgress(line: string): Pick<PrivacyProgress, 'phase' | 'progress'> | undefined {
  const scan = line.match(/^Scan\s+([0-9.]+)%/);
  if (scan) {
    return { phase: 'scan', progress: Number(scan[1]) };
  }

  const render = line.match(/^Render\s+([0-9.]+)%/);
  if (render) {
    return { phase: 'render', progress: Number(render[1]) };
  }

  if (line.includes('Encoding final MP4')) {
    return { phase: 'encode', progress: 98 };
  }

  if (line.startsWith('Done:')) {
    return { phase: 'done', progress: 100 };
  }

  return undefined;
}

function runCapture(command: string, args: string[], timeoutMs = 15000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${command} 执行超时`));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout || stderr);
      } else {
        reject(new Error(stderr || stdout || `${command} exited with code ${code}`));
      }
    });
  });
}

export class PrivacyService extends EventEmitter {
  private active?: ActivePrivacyRun;

  constructor(
    private readonly ffmpeg: FfmpegService,
    private readonly logger: AppLogger
  ) {
    super();
  }

  async checkDependencies(): Promise<PrivacyDependencies> {
    const result: PrivacyDependencies = {
      pythonPath: pythonPath(),
      ffmpegPath: this.ffmpeg.ffmpegPath,
      ffprobePath: this.ffmpeg.ffprobePath,
      pythonAvailable: false,
      ffmpegAvailable: false,
      ffprobeAvailable: false,
      modules: {
        cv2: false,
        numpy: false,
        easyocr: false,
        paddleocr: false,
        pyzbar: false
      }
    };

    try {
      await runCapture(this.ffmpeg.ffmpegPath, ['-version'], 10000);
      result.ffmpegAvailable = true;
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
    }

    try {
      await runCapture(this.ffmpeg.ffprobePath, ['-version'], 10000);
      result.ffprobeAvailable = true;
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
    }

    try {
      const output = await runCapture(
        result.pythonPath,
        [
          '-B',
          '-c',
          "import importlib.util as u,json; mods={m: bool(u.find_spec(m)) for m in ['cv2','numpy','easyocr','paddleocr']};\ntry:\n from pyzbar.pyzbar import decode\n mods['pyzbar']=True\nexcept Exception:\n mods['pyzbar']=False\nprint(json.dumps(mods))"
        ],
        15000
      );
      result.pythonAvailable = true;
      result.modules = { ...result.modules, ...(JSON.parse(output) as PrivacyDependencies['modules']) };
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
    }

    return result;
  }

  defaultOutputPath(inputPath: string, options: PrivacyOptions): string {
    const parsed = parse(inputPath);
    const outputDir = options.outputDir || dirname(inputPath);
    return join(outputDir, `${parsed.name}_${options.platform}_safe.mp4`);
  }

  async scan(inputPath: string, options: PrivacyOptions): Promise<PrivacyScanResult> {
    this.assertIdle();
    await this.assertVideo(inputPath);

    const outputPath = this.defaultOutputPath(inputPath, options);
    const reportDir = await this.createReportDir(inputPath);
    const reportPath = join(reportDir, 'report.json');
    const timelinePath = join(reportDir, 'timeline.csv');

    const args = this.commonArgs(inputPath, outputPath, options);
    args.push('--report-dir', reportDir, '--scan-only');
    if (options.overwrite) {
      args.push('--overwrite');
    }

    await this.runCli(inputPath, outputPath, reportPath, args);
    const report = await this.readReport(reportPath);
    return { inputPath, outputPath, reportPath, timelinePath, report };
  }

  async export(inputPath: string, reportPath: string, options: PrivacyOptions): Promise<PrivacyExportResult> {
    this.assertIdle();
    await this.assertVideo(inputPath);

    const outputPath = this.defaultOutputPath(inputPath, options);
    const args = this.commonArgs(inputPath, outputPath, options);
    args.push('--use-report', reportPath);
    if (options.overwrite) {
      args.push('--overwrite');
    }

    await mkdir(dirname(outputPath), { recursive: true });
    await this.runCli(inputPath, outputPath, reportPath, args);
    return { inputPath, outputPath, reportPath };
  }

  cancel(): void {
    if (!this.active) return;
    this.active.canceled = true;
    this.active.process.kill('SIGTERM');
    this.logger.warn(`取消脱敏任务：${basename(this.active.inputPath)}`);
  }

  private commonArgs(inputPath: string, outputPath: string, options: PrivacyOptions): string[] {
    const args = [
      scriptPath(),
      inputPath,
      '--platform',
      options.platform,
      '--mode',
      options.mode,
      '--output',
      outputPath,
      '--scan-interval',
      String(options.scanInterval),
      '--time-padding',
      String(options.timePadding),
      '--expand-ratio',
      String(options.expandRatio),
      '--ocr-backend',
      options.ocrBackend,
      '--qr-backend',
      options.qrBackend,
      '--crf',
      String(options.crf),
      '--preset',
      options.preset,
      '--ffmpeg',
      this.ffmpeg.ffmpegPath,
      '--ffprobe',
      this.ffmpeg.ffprobePath
    ];

    if (options.reportRawText) {
      args.push('--report-raw-text');
    }

    return args;
  }

  private runCli(
    inputPath: string,
    outputPath: string,
    reportPath: string | undefined,
    args: string[]
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(pythonPath(), ['-B', ...args], {
        windowsHide: true,
        env: {
          ...process.env,
          EASYOCR_MODEL_DIR: easyOcrModelDir()
        }
      });
      this.active = { process: child, inputPath, outputPath, reportPath, canceled: false };

      let stderr = '';
      let stdoutRemainder = '';
      let stderrRemainder = '';

      const handleLine = (line: string, level: 'info' | 'warn' = 'info'): void => {
        const clean = line.trim();
        if (!clean) return;
        if (level === 'warn') {
          stderr += `${clean}\n`;
        }
        const parsed = parseCliProgress(clean);
        const progress: PrivacyProgress = {
          phase: parsed?.phase || 'log',
          progress: parsed?.progress,
          inputPath,
          outputPath,
          reportPath,
          message: clean
        };
        this.emit('progress', progress);
      };

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutRemainder += chunk.toString('utf8');
        const lines = stdoutRemainder.split(/\r?\n/);
        stdoutRemainder = lines.pop() || '';
        lines.forEach((line) => handleLine(line));
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrRemainder += chunk.toString('utf8');
        const lines = stderrRemainder.split(/\r?\n/);
        stderrRemainder = lines.pop() || '';
        lines.forEach((line) => handleLine(line, 'warn'));
      });

      child.on('error', (error) => {
        this.active = undefined;
        reject(error);
      });

      child.on('close', (code) => {
        if (stdoutRemainder.trim()) handleLine(stdoutRemainder);
        if (stderrRemainder.trim()) handleLine(stderrRemainder, 'warn');
        const wasCanceled = this.active?.canceled;
        this.active = undefined;
        if (wasCanceled) {
          reject(new Error('任务已取消'));
          return;
        }
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(stderr.trim() || `脱敏引擎退出，代码 ${code}`));
        }
      });
    });
  }

  private async readReport(reportPath: string): Promise<PrivacyReport> {
    const raw = await readFile(reportPath, 'utf8');
    return JSON.parse(raw) as PrivacyReport;
  }

  private async createReportDir(inputPath: string): Promise<string> {
    const parsed = parse(inputPath);
    const reportDir = join(
      app.getPath('userData'),
      'privacy-reports',
      `${sanitizeName(parsed.name)}-${Date.now()}`
    );
    await mkdir(reportDir, { recursive: true });
    return reportDir;
  }

  private assertIdle(): void {
    if (this.active) {
      throw new Error('已有脱敏任务正在运行');
    }
  }

  private async assertVideo(inputPath: string): Promise<void> {
    if (!isVideoPath(inputPath)) {
      throw new Error('请选择 MP4 或 MKV 视频');
    }
    const fileStat = await stat(inputPath);
    if (!fileStat.isFile() || fileStat.size <= 0) {
      throw new Error('视频文件不可用');
    }
  }
}
