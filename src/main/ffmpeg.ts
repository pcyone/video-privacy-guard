import { app } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { access, stat } from 'node:fs/promises';
import os from 'node:os';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import type { AppConfig, CodecAnalysis, HardwareCapabilities } from '../shared/types';

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  bit_rate?: string;
}

interface ProbeFormat {
  duration?: string;
  bit_rate?: string;
}

interface ProbeResult {
  streams?: ProbeStream[];
  format?: ProbeFormat;
}

export interface ConversionPlan {
  args: string[];
  encoder: string;
  subtitleNote?: string;
}

const TEXT_SUBTITLE_CODECS = new Set([
  'ass',
  'ssa',
  'subrip',
  'srt',
  'webvtt',
  'mov_text',
  'text'
]);

function packagedPath(pathValue: string | null | undefined, fallback: string): string {
  const value = pathValue || fallback;
  if (app.isPackaged && value.includes('app.asar')) {
    return value.replace('app.asar', 'app.asar.unpacked');
  }
  return value;
}

function ffprobePath(): string {
  return packagedPath(ffprobeStatic?.path, process.env.FFPROBE_PATH || 'ffprobe');
}

function ffmpegPath(): string {
  return packagedPath(process.env.FFMPEG_PATH || ffmpegStatic, 'ffmpeg');
}

function runCapture(command: string, args: string[], timeoutMs = 20000): Promise<string> {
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
        reject(new Error(stderr || `${command} exited with code ${code}`));
      }
    });
  });
}

function parseNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function firstCodec(streams: ProbeStream[], type: string): string {
  return streams.find((stream) => stream.codec_type === type)?.codec_name || 'none';
}

function platformPreferredEncoder(capabilities: HardwareCapabilities, config: AppConfig): string {
  if (!config.hardwareAcceleration || config.hardwareMode === 'software') {
    return 'libx264';
  }

  const encoders = capabilities.encoders;
  if (config.hardwareMode === 'apple' && encoders.videotoolbox) return 'h264_videotoolbox';
  if (config.hardwareMode === 'nvenc' && encoders.nvenc) return 'h264_nvenc';
  if (config.hardwareMode === 'qsv' && encoders.qsv) return 'h264_qsv';
  if (config.hardwareMode === 'amf' && encoders.amf) return 'h264_amf';

  if (process.platform === 'darwin' && encoders.videotoolbox) return 'h264_videotoolbox';
  if (process.platform === 'win32') {
    if (encoders.nvenc) return 'h264_nvenc';
    if (encoders.qsv) return 'h264_qsv';
    if (encoders.amf) return 'h264_amf';
  }
  if (encoders.libx264) return 'libx264';
  return 'libx264';
}

function estimateBitrate(analysis: CodecAnalysis): string {
  if (analysis.bitrate && analysis.bitrate > 1_000_000) {
    return `${Math.round(analysis.bitrate / 1000)}k`;
  }

  const width = analysis.width || 1920;
  const height = analysis.height || 1080;
  const pixels = width * height;
  if (pixels >= 3840 * 2160) return '24000k';
  if (pixels >= 2560 * 1440) return '16000k';
  if (pixels >= 1920 * 1080) return '10000k';
  if (pixels >= 1280 * 720) return '6000k';
  return '3500k';
}

function softwareVideoArgs(config: AppConfig): string[] {
  return ['-c:v', 'libx264', '-preset', config.preset, '-crf', String(config.crf)];
}

function hardwareVideoArgs(encoder: string, analysis: CodecAnalysis, config: AppConfig): string[] {
  const cq = String(Math.max(16, Math.min(28, config.crf + 1)));
  if (encoder === 'h264_videotoolbox') {
    return ['-c:v', encoder, '-b:v', estimateBitrate(analysis), '-allow_sw', '1'];
  }
  if (encoder === 'h264_nvenc') {
    return ['-c:v', encoder, '-preset', 'p5', '-cq', cq, '-b:v', '0'];
  }
  if (encoder === 'h264_qsv') {
    return ['-c:v', encoder, '-preset', config.preset, '-global_quality', cq];
  }
  if (encoder === 'h264_amf') {
    return ['-c:v', encoder, '-quality', 'balanced', '-qp_i', cq, '-qp_p', String(Number(cq) + 2)];
  }
  return softwareVideoArgs(config);
}

export class FfmpegService {
  readonly ffmpegPath = ffmpegPath();
  readonly ffprobePath = ffprobePath();

  async inspectBinaries(config: AppConfig): Promise<HardwareCapabilities> {
    const capabilities: HardwareCapabilities = {
      platform: process.platform,
      arch: os.arch(),
      ffmpegPath: this.ffmpegPath,
      ffprobePath: this.ffprobePath,
      ffmpegAvailable: false,
      ffprobeAvailable: false,
      encoders: {
        videotoolbox: false,
        nvenc: false,
        qsv: false,
        amf: false,
        libx264: false
      },
      preferredEncoder: 'libx264'
    };

    try {
      await access(this.ffmpegPath);
    } catch {
      if (this.ffmpegPath !== 'ffmpeg') {
        capabilities.error = `找不到 FFmpeg：${this.ffmpegPath}`;
      }
    }

    try {
      await access(this.ffprobePath);
    } catch {
      if (this.ffprobePath !== 'ffprobe') {
        capabilities.error = `找不到 FFprobe：${this.ffprobePath}`;
      }
    }

    try {
      await runCapture(this.ffmpegPath, ['-version'], 10000);
      capabilities.ffmpegAvailable = true;
    } catch (error) {
      capabilities.error = `FFmpeg 不可用：${error instanceof Error ? error.message : String(error)}`;
    }

    try {
      await runCapture(this.ffprobePath, ['-version'], 10000);
      capabilities.ffprobeAvailable = true;
    } catch (error) {
      capabilities.error = `FFprobe 不可用：${error instanceof Error ? error.message : String(error)}`;
    }

    if (capabilities.ffmpegAvailable) {
      try {
        const encoders = await runCapture(this.ffmpegPath, ['-hide_banner', '-encoders'], 15000);
        capabilities.encoders = {
          videotoolbox: encoders.includes('h264_videotoolbox'),
          nvenc: encoders.includes('h264_nvenc'),
          qsv: encoders.includes('h264_qsv'),
          amf: encoders.includes('h264_amf'),
          libx264: encoders.includes('libx264')
        };
      } catch {
        capabilities.encoders.libx264 = true;
      }
    }

    capabilities.preferredEncoder = platformPreferredEncoder(capabilities, config);
    return capabilities;
  }

  async analyze(inputPath: string): Promise<CodecAnalysis> {
    const output = await runCapture(this.ffprobePath, [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_streams',
      '-show_format',
      inputPath
    ]);
    const probe = JSON.parse(output) as ProbeResult;
    const streams = probe.streams || [];
    const videoStreams = streams.filter((stream) => stream.codec_type === 'video');
    const audioStreams = streams.filter((stream) => stream.codec_type === 'audio');
    const subtitleStreams = streams.filter((stream) => stream.codec_type === 'subtitle');
    const video = videoStreams[0];
    const audio = audioStreams[0];
    const videoCodec = firstCodec(streams, 'video');
    const audioCodec = firstCodec(streams, 'audio');
    const reasons: string[] = [];

    if (!video) reasons.push('未发现视频流');
    if (videoCodec !== 'h264') reasons.push(`视频编码为 ${videoCodec}，需要转为 H.264`);
    if (audioStreams.length > 0 && !audioStreams.every((stream) => stream.codec_name === 'aac')) {
      reasons.push(`音频编码为 ${audioCodec}，需要转为 AAC`);
    }

    const textSubtitleCount = subtitleStreams.filter((stream) =>
      TEXT_SUBTITLE_CODECS.has(stream.codec_name || '')
    ).length;
    const unsupportedSubtitleCount = subtitleStreams.length - textSubtitleCount;

    const durationSeconds = parseNumber(probe.format?.duration) || 0;
    const bitrate = parseNumber(video?.bit_rate) || parseNumber(probe.format?.bit_rate);

    return {
      durationSeconds,
      videoCodec,
      audioCodec,
      pixelFormat: video?.pix_fmt,
      width: video?.width,
      height: video?.height,
      frameRate: video?.avg_frame_rate || video?.r_frame_rate,
      bitrate,
      subtitleCount: subtitleStreams.length,
      textSubtitleCount,
      unsupportedSubtitleCount,
      canRemux: reasons.length === 0,
      reasons
    };
  }

  buildPlan(
    inputPath: string,
    outputPath: string,
    analysis: CodecAnalysis,
    config: AppConfig,
    capabilities: HardwareCapabilities
  ): ConversionPlan {
    const commonStart = ['-hide_banner', '-y', '-i', inputPath];
    const metadataArgs = ['-map_metadata', '0', '-map_chapters', '0'];
    const subtitleNote =
      analysis.unsupportedSubtitleCount > 0
        ? '存在 MP4 不兼容字幕流，已跳过不兼容字幕。'
        : undefined;

    if (analysis.canRemux) {
      const mapArgs =
        analysis.unsupportedSubtitleCount > 0
          ? ['-map', '0:v', '-map', '0:a?']
          : ['-map', '0'];
      const subtitleArgs =
        analysis.textSubtitleCount > 0 ? ['-c:s', 'mov_text'] : [];
      return {
        args: [
          ...commonStart,
          ...mapArgs,
          ...metadataArgs,
          '-c',
          'copy',
          ...subtitleArgs,
          '-movflags',
          '+faststart',
          outputPath
        ],
        encoder: 'copy',
        subtitleNote
      };
    }

    const encoder = platformPreferredEncoder(capabilities, config);
    const videoArgs =
      encoder === 'libx264'
        ? softwareVideoArgs(config)
        : hardwareVideoArgs(encoder, analysis, config);
    const subtitleMap =
      analysis.textSubtitleCount > 0 && analysis.unsupportedSubtitleCount === 0
        ? ['-map', '0:s?']
        : [];
    const subtitleCodec =
      analysis.textSubtitleCount > 0 && analysis.unsupportedSubtitleCount === 0
        ? ['-c:s', 'mov_text']
        : [];

    return {
      args: [
        ...commonStart,
        '-map',
        '0:v:0',
        '-map',
        '0:a?',
        ...subtitleMap,
        ...metadataArgs,
        ...videoArgs,
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        '48000',
        ...subtitleCodec,
        '-movflags',
        '+faststart',
        outputPath
      ],
      encoder,
      subtitleNote
    };
  }

  spawn(args: string[]): ChildProcessWithoutNullStreams {
    return spawn(this.ffmpegPath, args, { windowsHide: true });
  }

  async assertReadableFile(pathValue: string): Promise<void> {
    const fileStat = await stat(pathValue);
    if (!fileStat.isFile()) {
      throw new Error('不是有效文件');
    }
    if (fileStat.size === 0) {
      throw new Error('文件为空，可能录制未完成或已损坏');
    }
  }
}
