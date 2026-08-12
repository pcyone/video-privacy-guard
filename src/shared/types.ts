export type ThemeMode = 'system' | 'light' | 'dark';
export type PrivacyPlatform = 'douyin' | 'wechat' | 'xiaohongshu' | 'generic';
export type PrivacyMode = 'mosaic' | 'blur' | 'black';
export type PrivacyOcrBackend = 'auto' | 'paddle' | 'easyocr' | 'none';
export type PrivacyQrBackend = 'auto' | 'opencv' | 'pyzbar' | 'none';

export type Preset =
  | 'ultrafast'
  | 'superfast'
  | 'veryfast'
  | 'faster'
  | 'fast'
  | 'medium'
  | 'slow'
  | 'slower'
  | 'veryslow';

export type HardwareMode = 'auto' | 'software' | 'apple' | 'nvenc' | 'qsv' | 'amf';

export type JobStatus =
  | 'queued'
  | 'analyzing'
  | 'converting'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'canceled';

export type ConversionMode = 'pending' | 'remux' | 'transcode';

export interface AppConfig {
  defaultOutputDir: string;
  overwriteOutput: boolean;
  crf: number;
  preset: Preset;
  deleteSourceOnSuccess: boolean;
  enableSound: boolean;
  maxConcurrentJobs: number;
  hardwareAcceleration: boolean;
  hardwareMode: HardwareMode;
  monitorEnabled: boolean;
  monitorDir: string;
  monitorOutputDir: string;
  theme: ThemeMode;
  privacyPlatform: PrivacyPlatform;
  privacyMode: PrivacyMode;
  privacyScanInterval: number;
  privacyTimePadding: number;
  privacyExpandRatio: number;
  privacyOcrBackend: PrivacyOcrBackend;
  privacyQrBackend: PrivacyQrBackend;
  privacyReportRawText: boolean;
}

export interface CodecAnalysis {
  durationSeconds: number;
  videoCodec: string;
  audioCodec: string;
  pixelFormat?: string;
  width?: number;
  height?: number;
  frameRate?: string;
  bitrate?: number;
  subtitleCount: number;
  textSubtitleCount: number;
  unsupportedSubtitleCount: number;
  canRemux: boolean;
  reasons: string[];
}

export interface HardwareCapabilities {
  platform: NodeJS.Platform | string;
  arch: string;
  ffmpegPath: string;
  ffprobePath: string;
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  encoders: {
    videotoolbox: boolean;
    nvenc: boolean;
    qsv: boolean;
    amf: boolean;
    libx264: boolean;
  };
  preferredEncoder: string;
  error?: string;
}

export interface ConversionJob {
  id: string;
  inputPath: string;
  fileName: string;
  outputDir: string;
  outputPath?: string;
  status: JobStatus;
  mode: ConversionMode;
  progress: number;
  speed?: string;
  etaSeconds?: number;
  durationSeconds?: number;
  elapsedSeconds?: number;
  sizeBytes?: number;
  videoCodec?: string;
  audioCodec?: string;
  pixelFormat?: string;
  encoder?: string;
  message?: string;
  error?: string;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
}

export interface QueueStats {
  total: number;
  queued: number;
  active: number;
  paused: number;
  completed: number;
  failed: number;
  canceled: number;
  averageSpeed?: string;
  totalElapsedSeconds?: number;
  allFinished: boolean;
}

export interface QueueSnapshot {
  jobs: ConversionJob[];
  stats: QueueStats;
  paused: boolean;
}

export interface LogEntry {
  id: string;
  time: number;
  level: 'info' | 'warn' | 'error' | 'debug';
  message: string;
  jobId?: string;
}

export interface CompletionSummary {
  total: number;
  completed: number;
  failed: number;
  canceled: number;
  elapsedSeconds: number;
  averageSpeed?: string;
  allSucceeded: boolean;
}

export interface PrivacyOptions {
  platform: PrivacyPlatform;
  mode: PrivacyMode;
  outputDir?: string;
  overwrite: boolean;
  scanInterval: number;
  timePadding: number;
  expandRatio: number;
  ocrBackend: PrivacyOcrBackend;
  qrBackend: PrivacyQrBackend;
  crf: number;
  preset: Preset;
  reportRawText: boolean;
}

export interface PrivacyBBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PrivacyTimelineItem {
  id: string;
  type: string;
  source: string;
  start_time: number;
  end_time: number;
  duration: number;
  bbox: PrivacyBBox;
  expanded_bbox: PrivacyBBox;
  confidence: number;
  occurrences: number;
  content_preview?: string | null;
  content_hash?: string | null;
  raw_text?: string;
}

export interface PrivacyReport {
  version: string;
  generated_at: string;
  input: string;
  output: string;
  platform: PrivacyPlatform | string;
  mode: PrivacyMode | string;
  video: {
    width: number;
    height: number;
    fps: number;
    duration: number;
    frame_count: number;
    video_codec: string;
    audio_codec: string;
    bit_rate?: number | null;
    pix_fmt?: string | null;
    rotation?: number | null;
  };
  scan: Record<string, unknown>;
  summary: {
    raw_detection_count: number;
    timeline_segment_count: number;
    types: Record<string, number>;
  };
  timeline: PrivacyTimelineItem[];
}

export interface PrivacyScanResult {
  inputPath: string;
  outputPath: string;
  reportPath: string;
  timelinePath: string;
  report: PrivacyReport;
}

export interface PrivacyExportResult {
  inputPath: string;
  outputPath: string;
  reportPath: string;
}

export interface PrivacyProgress {
  phase: 'scan' | 'render' | 'encode' | 'done' | 'log';
  inputPath: string;
  progress?: number;
  message: string;
  outputPath?: string;
  reportPath?: string;
}

export interface PrivacyDependencies {
  pythonPath: string;
  ffmpegPath: string;
  ffprobePath: string;
  pythonAvailable: boolean;
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  modules: {
    cv2: boolean;
    numpy: boolean;
    easyocr: boolean;
    paddleocr: boolean;
    pyzbar: boolean;
  };
  error?: string;
}
