import { EventEmitter } from 'node:events';
import { mkdir, appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { app } from 'electron';
import type { LogEntry } from '../shared/types';

function dayStamp(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function lineFor(entry: LogEntry): string {
  const time = new Date(entry.time).toISOString();
  const job = entry.jobId ? ` job=${entry.jobId}` : '';
  return `[${time}] [${entry.level.toUpperCase()}]${job} ${entry.message}\n`;
}

export class AppLogger extends EventEmitter {
  private logFile: string;

  constructor() {
    super();
    this.logFile = join(app.getPath('userData'), 'logs', `converter-${dayStamp(new Date())}.log`);
  }

  get path(): string {
    return this.logFile;
  }

  async write(level: LogEntry['level'], message: string, jobId?: string): Promise<void> {
    const entry: LogEntry = {
      id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      time: Date.now(),
      level,
      message,
      jobId
    };

    this.emit('entry', entry);

    try {
      await mkdir(dirname(this.logFile), { recursive: true });
      await appendFile(this.logFile, lineFor(entry), 'utf8');
    } catch {
      this.emit('entry', {
        ...entry,
        id: `${entry.id}-log-error`,
        level: 'warn',
        message: `日志文件写入失败：${this.logFile}`
      } satisfies LogEntry);
    }
  }

  info(message: string, jobId?: string): void {
    void this.write('info', message, jobId);
  }

  warn(message: string, jobId?: string): void {
    void this.write('warn', message, jobId);
  }

  error(message: string, jobId?: string): void {
    void this.write('error', message, jobId);
  }

  debug(message: string, jobId?: string): void {
    void this.write('debug', message, jobId);
  }
}
