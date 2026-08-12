import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cpu,
  Download,
  ExternalLink,
  FilePlus,
  FileText,
  FileVideo,
  FolderOpen,
  Gauge,
  Loader2,
  MapPin,
  QrCode,
  RefreshCw,
  Search,
  Settings,
  Shield,
  SlidersHorizontal,
  Square,
  Table,
  Upload,
  X
} from 'lucide-react';
import type {
  AppConfig,
  Preset,
  PrivacyDependencies,
  PrivacyMode,
  PrivacyOptions,
  PrivacyOcrBackend,
  PrivacyPlatform,
  PrivacyProgress,
  PrivacyQrBackend,
  PrivacyScanResult,
  PrivacyTimelineItem
} from '../../shared/types';

const DEFAULT_CONFIG: AppConfig = {
  defaultOutputDir: '',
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
  monitorOutputDir: '',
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

const PRESETS: Preset[] = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'];
const PLATFORMS: Array<[PrivacyPlatform, string]> = [
  ['douyin', '抖音'],
  ['wechat', '视频号'],
  ['xiaohongshu', '小红书'],
  ['generic', '通用']
];
const MODES: Array<[PrivacyMode, string]> = [
  ['mosaic', '马赛克'],
  ['blur', '模糊'],
  ['black', '黑块']
];
const OCR_BACKENDS: Array<[PrivacyOcrBackend, string]> = [
  ['auto', '自动'],
  ['paddle', 'PaddleOCR'],
  ['easyocr', 'EasyOCR'],
  ['none', '关闭']
];
const QR_BACKENDS: Array<[PrivacyQrBackend, string]> = [
  ['auto', '自动'],
  ['opencv', 'OpenCV'],
  ['pyzbar', 'pyzbar'],
  ['none', '关闭']
];

interface VideoEntry {
  id: string;
  path: string;
  fileName: string;
  result?: PrivacyScanResult;
  outputPath?: string;
  error?: string;
  status: 'ready' | 'scanning' | 'scanned' | 'exporting' | 'completed' | 'failed';
}

interface OperationState {
  busy: boolean;
  phase: PrivacyProgress['phase'];
  progress: number;
  message: string;
  inputPath?: string;
}

function fileName(pathValue: string): string {
  return pathValue.split(/[\\/]/).pop() || pathValue;
}

function fileBase(pathValue: string): string {
  return fileName(pathValue).replace(/\.[^.]+$/, '');
}

function formatSeconds(value?: number): string {
  if (!value || value < 0) return '0s';
  const minutes = Math.floor(value / 60);
  const seconds = Math.round(value % 60);
  if (minutes <= 0) return `${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

function formatTimeRange(item: PrivacyTimelineItem): string {
  return `${formatSeconds(item.start_time)} - ${formatSeconds(item.end_time)}`;
}

function typeLabel(type: string): string {
  const labels: Record<string, string> = {
    qr_code: '二维码',
    qq_group_qr: 'QQ 群码',
    wechat_qr: '微信码',
    payment_qr: '支付码',
    telegram_qr: 'Telegram 码',
    github_qr: 'GitHub 码',
    x_twitter_qr: 'X/Twitter 码',
    url_qr: '网址码',
    qq_group: 'QQ 群',
    wechat_id: '微信号',
    telegram: 'Telegram',
    x_twitter: 'X/Twitter',
    github: 'GitHub',
    phone: '手机号',
    email: '邮箱',
    wallet_address: '钱包地址',
    api_key_or_token: 'Key/Token',
    url: '网址',
    suspicious_text: '可疑文本'
  };
  return labels[type] || type;
}

function phaseLabel(phase: PrivacyProgress['phase']): string {
  const labels: Record<PrivacyProgress['phase'], string> = {
    scan: '扫描',
    render: '打码',
    encode: '导出',
    done: '完成',
    log: '运行'
  };
  return labels[phase];
}

function IconButton({
  title,
  onClick,
  children,
  disabled
}: {
  title: string;
  onClick: () => void;
  children: ReactNode;
  disabled?: boolean;
}): JSX.Element {
  return (
    <button
      title={title}
      onClick={onClick}
      disabled={disabled}
      className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-700 transition hover:border-teal-300 hover:text-teal-700 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:border-teal-500"
    >
      {children}
    </button>
  );
}

function Field({
  label,
  children
}: {
  label: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <label className="grid gap-2">
      <span className="text-xs font-semibold uppercase tracking-normal text-slate-500 dark:text-slate-400">
        {label}
      </span>
      {children}
    </label>
  );
}

function StatusPill({ entry }: { entry: VideoEntry }): JSX.Element {
  const styles: Record<VideoEntry['status'], string> = {
    ready: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
    scanning: 'bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-200',
    scanned: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200',
    exporting: 'bg-teal-100 text-teal-700 dark:bg-teal-950 dark:text-teal-200',
    completed: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-200',
    failed: 'bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-200'
  };
  const labels: Record<VideoEntry['status'], string> = {
    ready: '待扫描',
    scanning: '扫描中',
    scanned: '已扫描',
    exporting: '导出中',
    completed: '已导出',
    failed: '失败'
  };
  return <span className={`rounded-md px-2 py-1 text-xs font-semibold ${styles[entry.status]}`}>{labels[entry.status]}</span>;
}

function DependencyBadge({ label, ok }: { label: string; ok: boolean }): JSX.Element {
  return (
    <div
      className={`flex items-center justify-between gap-2 rounded-md px-2.5 py-2 text-xs ${
        ok
          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-200'
          : 'bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-200'
      }`}
    >
      <span className="truncate">{label}</span>
      {ok ? <CheckCircle2 size={14} /> : <X size={14} />}
    </div>
  );
}

export default function App(): JSX.Element {
  const [config, setConfig] = useState<AppConfig>(DEFAULT_CONFIG);
  const [dependencies, setDependencies] = useState<PrivacyDependencies>();
  const [entries, setEntries] = useState<VideoEntry[]>([]);
  const [activeId, setActiveId] = useState<string>();
  const [dragging, setDragging] = useState(false);
  const [selectedSegmentId, setSelectedSegmentId] = useState<string>();
  const [logs, setLogs] = useState<PrivacyProgress[]>([]);
  const [operation, setOperation] = useState<OperationState>({
    busy: false,
    phase: 'log',
    progress: 0,
    message: '空闲'
  });

  useEffect(() => {
    let mounted = true;
    async function load(): Promise<void> {
      const [loadedConfig, loadedDependencies] = await Promise.all([
        window.converter.getConfig(),
        window.converter.getPrivacyDependencies()
      ]);
      if (!mounted) return;
      setConfig(loadedConfig);
      setDependencies(loadedDependencies);
    }

    void load();
    const unsubscribe = window.converter.onPrivacyProgress((progress) => {
      setOperation({
        busy: progress.phase !== 'done',
        phase: progress.phase,
        progress: progress.progress ?? 0,
        message: progress.message,
        inputPath: progress.inputPath
      });
      setLogs((current) => [progress, ...current].slice(0, 180));
    });

    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    const applyTheme = (): void => {
      const dark =
        config.theme === 'dark' ||
        (config.theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
      root.classList.toggle('dark', dark);
    };
    applyTheme();
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', applyTheme);
    return () => media.removeEventListener('change', applyTheme);
  }, [config.theme]);

  const activeEntry = entries.find((entry) => entry.id === activeId);
  const report = activeEntry?.result?.report;
  const timeline = report?.timeline || [];
  const selectedSegment = timeline.find((item) => item.id === selectedSegmentId) || timeline[0];
  const detectionCount = report?.summary.timeline_segment_count || 0;
  const rawDetectionCount = report?.summary.raw_detection_count || 0;
  const dependencyReady = Boolean(
    dependencies?.pythonAvailable &&
      dependencies.ffmpegAvailable &&
      dependencies.ffprobeAvailable &&
      dependencies.modules.cv2 &&
      dependencies.modules.numpy &&
      (dependencies.modules.easyocr || dependencies.modules.paddleocr || config.privacyOcrBackend === 'none') &&
      (config.privacyQrBackend !== 'pyzbar' || dependencies.modules.pyzbar)
  );

  const typeCounts = useMemo(() => Object.entries(report?.summary.types || {}), [report]);

  function privacyOptions(): PrivacyOptions {
    return {
      platform: config.privacyPlatform,
      mode: config.privacyMode,
      outputDir: config.defaultOutputDir || undefined,
      overwrite: config.overwriteOutput,
      scanInterval: config.privacyScanInterval,
      timePadding: config.privacyTimePadding,
      expandRatio: config.privacyExpandRatio,
      ocrBackend: config.privacyOcrBackend,
      qrBackend: config.privacyQrBackend,
      crf: config.crf,
      preset: config.preset,
      reportRawText: config.privacyReportRawText
    };
  }

  async function updateConfig(partial: Partial<AppConfig>): Promise<void> {
    const next = await window.converter.updateConfig(partial);
    setConfig(next);
  }

  function addPaths(paths: string[]): void {
    const clean = paths.filter((pathValue) => /\.(mp4|mkv)$/i.test(pathValue));
    if (clean.length === 0) return;
    const existing = new Set(entries.map((entry) => entry.path));
    const nextEntries = clean
      .filter((pathValue) => !existing.has(pathValue))
      .map((pathValue) => ({
        id: `${pathValue}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        path: pathValue,
        fileName: fileName(pathValue),
        status: 'ready' as const
      }));
    if (nextEntries.length === 0) return;
    setEntries((current) => [...current, ...nextEntries]);
    setActiveId((current) => current || nextEntries[0].id);
  }

  async function chooseVideos(): Promise<void> {
    const paths = await window.converter.selectVideos();
    addPaths(paths);
  }

  async function chooseOutputDir(): Promise<void> {
    const folder = await window.converter.selectOutputFolder();
    if (folder) {
      await updateConfig({ defaultOutputDir: folder });
    }
  }

  async function refreshDependencies(): Promise<void> {
    setDependencies(await window.converter.getPrivacyDependencies());
  }

  function droppedPaths(files: FileList): string[] {
    return Array.from(files)
      .map((file) => window.converter.getPathForFile(file) || (file as File & { path?: string }).path || '')
      .filter(Boolean);
  }

  function patchEntry(id: string, patch: Partial<VideoEntry>): void {
    setEntries((current) => current.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)));
  }

  async function scanActive(): Promise<void> {
    if (!activeEntry || operation.busy) return;
    patchEntry(activeEntry.id, { status: 'scanning', error: undefined });
    setSelectedSegmentId(undefined);
    setOperation({ busy: true, phase: 'scan', progress: 0, message: '扫描开始', inputPath: activeEntry.path });
    try {
      const result = await window.converter.scanPrivacy(activeEntry.path, privacyOptions());
      patchEntry(activeEntry.id, { status: 'scanned', result, outputPath: result.outputPath });
      setSelectedSegmentId(result.report.timeline[0]?.id);
      setOperation({ busy: false, phase: 'done', progress: 100, message: '扫描完成', inputPath: activeEntry.path });
    } catch (error) {
      patchEntry(activeEntry.id, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error)
      });
      setOperation({
        busy: false,
        phase: 'log',
        progress: 0,
        message: error instanceof Error ? error.message : String(error),
        inputPath: activeEntry.path
      });
    }
  }

  async function exportActive(): Promise<void> {
    if (!activeEntry?.result || operation.busy) return;
    patchEntry(activeEntry.id, { status: 'exporting', error: undefined });
    setOperation({ busy: true, phase: 'render', progress: 0, message: '导出开始', inputPath: activeEntry.path });
    try {
      const result = await window.converter.exportPrivacy(
        activeEntry.path,
        activeEntry.result.reportPath,
        privacyOptions()
      );
      patchEntry(activeEntry.id, { status: 'completed', outputPath: result.outputPath });
      setOperation({ busy: false, phase: 'done', progress: 100, message: '导出完成', inputPath: activeEntry.path });
    } catch (error) {
      patchEntry(activeEntry.id, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error)
      });
      setOperation({
        busy: false,
        phase: 'log',
        progress: 0,
        message: error instanceof Error ? error.message : String(error),
        inputPath: activeEntry.path
      });
    }
  }

  async function cancelOperation(): Promise<void> {
    await window.converter.cancelPrivacy();
    setOperation({ busy: false, phase: 'log', progress: 0, message: '已取消' });
  }

  function removeEntry(id: string): void {
    setEntries((current) => current.filter((entry) => entry.id !== id));
    if (activeId === id) {
      const next = entries.find((entry) => entry.id !== id);
      setActiveId(next?.id);
    }
  }

  return (
    <div className="flex h-screen flex-col bg-[#f7f8fa] text-slate-900 dark:bg-[#101318] dark:text-slate-100">
      <header className="drag-region flex h-16 shrink-0 items-center justify-between border-b border-slate-200 bg-white/90 px-5 backdrop-blur dark:border-slate-800 dark:bg-slate-950/85">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-teal-600 text-white">
            <Shield size={20} />
          </div>
          <div className="min-w-0">
            <h1 className="truncate text-base font-semibold tracking-normal">Video Privacy Guard</h1>
            <div className="truncate text-xs text-slate-500 dark:text-slate-400">
              {dependencyReady ? '引擎就绪' : '依赖待检查'} · {PLATFORMS.find(([value]) => value === config.privacyPlatform)?.[1]}
            </div>
          </div>
        </div>

        <div className="no-drag flex items-center gap-2">
          <button
            onClick={scanActive}
            disabled={!activeEntry || operation.busy}
            className="inline-flex h-9 items-center gap-2 rounded-md bg-slate-950 px-3 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-white dark:text-slate-950 dark:hover:bg-slate-200"
          >
            <Search size={16} />
            扫描
          </button>
          <button
            onClick={exportActive}
            disabled={!activeEntry?.result || operation.busy}
            className="inline-flex h-9 items-center gap-2 rounded-md bg-teal-600 px-3 text-sm font-semibold text-white transition hover:bg-teal-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Download size={16} />
            导出
          </button>
          {operation.busy && (
            <IconButton title="取消任务" onClick={() => void cancelOperation()}>
              <Square size={16} />
            </IconButton>
          )}
          <IconButton
            title="切换主题"
            onClick={() =>
              void updateConfig({
                theme: config.theme === 'dark' ? 'light' : config.theme === 'light' ? 'system' : 'dark'
              })
            }
          >
            <Settings size={16} />
          </IconButton>
        </div>
      </header>

      <main className="grid min-h-0 flex-1 grid-cols-[310px_minmax(0,1fr)_330px] gap-4 p-4">
        <section className="flex min-h-0 flex-col gap-4">
          <div
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              addPaths(droppedPaths(event.dataTransfer.files));
            }}
            className={`flex min-h-[134px] flex-col justify-between rounded-md border-2 border-dashed p-4 transition ${
              dragging
                ? 'border-teal-400 bg-teal-50 dark:border-teal-500 dark:bg-teal-950/40'
                : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-950'
            }`}
          >
            <div className="flex items-center gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                <Upload size={21} />
              </div>
              <div className="min-w-0">
                <div className="text-sm font-semibold">拖拽 MP4 / MKV</div>
                <div className="mt-1 truncate text-xs text-slate-500 dark:text-slate-400">
                  {config.defaultOutputDir || '输出到原视频目录'}
                </div>
              </div>
            </div>
            <div className="mt-4 flex items-center gap-2">
              <button
                onClick={chooseVideos}
                className="inline-flex h-9 flex-1 items-center justify-center gap-2 rounded-md bg-slate-950 px-3 text-sm font-semibold text-white transition hover:bg-slate-800 dark:bg-white dark:text-slate-950 dark:hover:bg-slate-200"
              >
                <FilePlus size={16} />
                选择视频
              </button>
              <IconButton title="选择输出目录" onClick={chooseOutputDir}>
                <FolderOpen size={16} />
              </IconButton>
            </div>
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-950">
            <div className="flex h-11 shrink-0 items-center justify-between border-b border-slate-200 px-3 dark:border-slate-800">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <FileVideo size={16} />
                视频
              </div>
              <span className="text-xs text-slate-500 dark:text-slate-400">{entries.length}</span>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-2 scrollbar-thin">
              {entries.length === 0 ? (
                <div className="flex h-full min-h-[220px] items-center justify-center text-sm text-slate-500 dark:text-slate-400">
                  暂无视频
                </div>
              ) : (
                <div className="grid gap-2">
                  {entries.map((entry) => (
                    <button
                      key={entry.id}
                      onClick={() => {
                        setActiveId(entry.id);
                        setSelectedSegmentId(entry.result?.report.timeline[0]?.id);
                      }}
                      className={`grid gap-2 rounded-md border p-3 text-left transition ${
                        activeId === entry.id
                          ? 'border-teal-300 bg-teal-50 dark:border-teal-700 dark:bg-teal-950/30'
                          : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-slate-950 dark:hover:border-slate-700'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate text-sm font-semibold">{entry.fileName}</div>
                          <div className="mt-1 truncate text-xs text-slate-500 dark:text-slate-400">
                            {entry.outputPath || `${fileBase(entry.path)}_${config.privacyPlatform}_safe.mp4`}
                          </div>
                        </div>
                        <StatusPill entry={entry} />
                      </div>
                      {entry.error && <div className="line-clamp-2 text-xs text-rose-600">{entry.error}</div>}
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>{entry.result ? `${entry.result.report.timeline.length} 段` : '未扫描'}</span>
                        <button
                          onClick={(event) => {
                            event.stopPropagation();
                            removeEntry(entry.id);
                          }}
                          className="rounded-md p-1 hover:bg-slate-100 dark:hover:bg-slate-800"
                          title="移除"
                        >
                          <X size={14} />
                        </button>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>

        <section className="flex min-w-0 flex-col gap-4">
          <div className="rounded-md border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-950">
            <div className="grid grid-cols-4 gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <Gauge size={14} />
                  状态
                </div>
                <div className="mt-1 truncate text-lg font-semibold">{phaseLabel(operation.phase)}</div>
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <Table size={14} />
                  时间段
                </div>
                <div className="mt-1 truncate text-lg font-semibold">{detectionCount}</div>
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <QrCode size={14} />
                  原始命中
                </div>
                <div className="mt-1 truncate text-lg font-semibold">{rawDetectionCount}</div>
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <Clock size={14} />
                  时长
                </div>
                <div className="mt-1 truncate text-lg font-semibold">{formatSeconds(report?.video.duration)}</div>
              </div>
            </div>
            <div className="mt-4 h-2 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
              <div
                className="h-full rounded-full bg-teal-500 transition-all"
                style={{ width: `${Math.max(0, Math.min(100, operation.progress))}%` }}
              />
            </div>
            <div className="mt-2 truncate text-xs text-slate-500 dark:text-slate-400">{operation.message}</div>
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-950">
            <div className="flex h-12 shrink-0 items-center justify-between border-b border-slate-200 px-4 dark:border-slate-800">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Table size={16} />
                扫描结果
              </div>
              <div className="flex items-center gap-2">
                {activeEntry?.result && (
                  <>
                    <IconButton title="打开 report.json" onClick={() => void window.converter.openPath(activeEntry.result!.reportPath)}>
                      <FileText size={15} />
                    </IconButton>
                    <IconButton title="打开 timeline.csv" onClick={() => void window.converter.openPath(activeEntry.result!.timelinePath)}>
                      <ExternalLink size={15} />
                    </IconButton>
                  </>
                )}
              </div>
            </div>

            {timeline.length === 0 ? (
              <div className="flex min-h-[280px] flex-1 items-center justify-center text-sm text-slate-500 dark:text-slate-400">
                {activeEntry ? '等待扫描结果' : '请选择视频'}
              </div>
            ) : (
              <div className="min-h-0 flex-1 overflow-auto scrollbar-thin">
                <table className="w-full table-fixed text-left text-sm">
                  <thead className="sticky top-0 z-10 bg-slate-50 text-xs uppercase text-slate-500 dark:bg-slate-900 dark:text-slate-400">
                    <tr>
                      <th className="w-[150px] px-4 py-3 font-semibold">时间</th>
                      <th className="w-[130px] px-4 py-3 font-semibold">类型</th>
                      <th className="w-[150px] px-4 py-3 font-semibold">位置</th>
                      <th className="w-[120px] px-4 py-3 font-semibold">置信度</th>
                      <th className="px-4 py-3 font-semibold">预览</th>
                    </tr>
                  </thead>
                  <tbody>
                    {timeline.map((item) => (
                      <tr
                        key={item.id}
                        onClick={() => setSelectedSegmentId(item.id)}
                        className={`cursor-pointer border-t border-slate-100 transition dark:border-slate-800 ${
                          selectedSegment?.id === item.id
                            ? 'bg-teal-50 dark:bg-teal-950/30'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-900'
                        }`}
                      >
                        <td className="px-4 py-3 align-top font-medium">{formatTimeRange(item)}</td>
                        <td className="px-4 py-3 align-top">
                          <span className="rounded-md bg-slate-100 px-2 py-1 text-xs font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                            {typeLabel(item.type)}
                          </span>
                        </td>
                        <td className="px-4 py-3 align-top text-xs text-slate-500 dark:text-slate-400">
                          {item.expanded_bbox.x}, {item.expanded_bbox.y} · {item.expanded_bbox.width}x
                          {item.expanded_bbox.height}
                        </td>
                        <td className="px-4 py-3 align-top">{Math.round(item.confidence * 100)}%</td>
                        <td className="truncate px-4 py-3 align-top text-slate-600 dark:text-slate-300">
                          {item.content_preview || item.content_hash || '-'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>

        <aside className="flex min-h-0 flex-col gap-4">
          <div className="rounded-md border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-950">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Cpu size={16} />
                依赖
              </div>
              <IconButton title="刷新依赖" onClick={() => void refreshDependencies()}>
                <RefreshCw size={15} />
              </IconButton>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <DependencyBadge label="Python" ok={Boolean(dependencies?.pythonAvailable)} />
              <DependencyBadge label="OpenCV" ok={Boolean(dependencies?.modules.cv2)} />
              <DependencyBadge label="NumPy" ok={Boolean(dependencies?.modules.numpy)} />
              <DependencyBadge label="OCR" ok={Boolean(dependencies?.modules.easyocr || dependencies?.modules.paddleocr)} />
              <DependencyBadge label="pyzbar" ok={Boolean(dependencies?.modules.pyzbar)} />
              <DependencyBadge label="FFmpeg" ok={Boolean(dependencies?.ffmpegAvailable)} />
              <DependencyBadge label="FFprobe" ok={Boolean(dependencies?.ffprobeAvailable)} />
            </div>
            {dependencies?.error && (
              <div className="mt-3 line-clamp-3 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-100">
                {dependencies.error}
              </div>
            )}
          </div>

          <div className="rounded-md border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-950">
            <div className="mb-3 flex items-center gap-2 text-sm font-semibold">
              <MapPin size={16} />
              区域预览
            </div>
            <div
              className="relative overflow-hidden rounded-md bg-slate-100 dark:bg-slate-900"
              style={{
                aspectRatio: report?.video.width && report?.video.height ? `${report.video.width} / ${report.video.height}` : '16 / 9'
              }}
            >
              {selectedSegment && report && (
                <div
                  className="absolute border-2 border-teal-500 bg-teal-400/25"
                  style={{
                    left: `${(selectedSegment.expanded_bbox.x / report.video.width) * 100}%`,
                    top: `${(selectedSegment.expanded_bbox.y / report.video.height) * 100}%`,
                    width: `${(selectedSegment.expanded_bbox.width / report.video.width) * 100}%`,
                    height: `${(selectedSegment.expanded_bbox.height / report.video.height) * 100}%`
                  }}
                />
              )}
              {!selectedSegment && (
                <div className="flex h-full items-center justify-center text-xs text-slate-500 dark:text-slate-400">
                  无选中区域
                </div>
              )}
            </div>
            {selectedSegment && (
              <div className="mt-3 grid gap-1 text-xs text-slate-600 dark:text-slate-300">
                <div className="flex justify-between gap-3">
                  <span className="text-slate-500 dark:text-slate-400">类型</span>
                  <span className="truncate">{typeLabel(selectedSegment.type)}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-slate-500 dark:text-slate-400">时间</span>
                  <span className="truncate">{formatTimeRange(selectedSegment)}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-slate-500 dark:text-slate-400">次数</span>
                  <span>{selectedSegment.occurrences}</span>
                </div>
              </div>
            )}
          </div>

          <div className="rounded-md border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-950">
            <div className="mb-3 flex items-center gap-2 text-sm font-semibold">
              <SlidersHorizontal size={16} />
              设置
            </div>
            <div className="grid gap-3">
              <Field label="平台">
                <select
                  value={config.privacyPlatform}
                  onChange={(event) => void updateConfig({ privacyPlatform: event.target.value as PrivacyPlatform })}
                  className="h-9 rounded-md border border-slate-200 bg-white px-2 text-sm dark:border-slate-700 dark:bg-slate-900"
                >
                  {PLATFORMS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </Field>

              <div className="grid grid-cols-2 gap-2">
                <Field label="遮挡">
                  <select
                    value={config.privacyMode}
                    onChange={(event) => void updateConfig({ privacyMode: event.target.value as PrivacyMode })}
                    className="h-9 rounded-md border border-slate-200 bg-white px-2 text-sm dark:border-slate-700 dark:bg-slate-900"
                  >
                    {MODES.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="CRF">
                  <input
                    type="number"
                    min={12}
                    max={30}
                    value={config.crf}
                    onChange={(event) => void updateConfig({ crf: Number(event.target.value) })}
                    className="h-9 rounded-md border border-slate-200 bg-white px-2 text-sm dark:border-slate-700 dark:bg-slate-900"
                  />
                </Field>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <Field label="OCR">
                  <select
                    value={config.privacyOcrBackend}
                    onChange={(event) => void updateConfig({ privacyOcrBackend: event.target.value as PrivacyOcrBackend })}
                    className="h-9 rounded-md border border-slate-200 bg-white px-2 text-sm dark:border-slate-700 dark:bg-slate-900"
                  >
                    {OCR_BACKENDS.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="QR">
                  <select
                    value={config.privacyQrBackend}
                    onChange={(event) => void updateConfig({ privacyQrBackend: event.target.value as PrivacyQrBackend })}
                    className="h-9 rounded-md border border-slate-200 bg-white px-2 text-sm dark:border-slate-700 dark:bg-slate-900"
                  >
                    {QR_BACKENDS.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <Field label="间隔">
                  <input
                    type="number"
                    min={0.1}
                    max={10}
                    step={0.1}
                    value={config.privacyScanInterval}
                    onChange={(event) => void updateConfig({ privacyScanInterval: Number(event.target.value) })}
                    className="h-9 rounded-md border border-slate-200 bg-white px-2 text-sm dark:border-slate-700 dark:bg-slate-900"
                  />
                </Field>
                <Field label="边距">
                  <input
                    type="number"
                    min={0}
                    max={1}
                    step={0.05}
                    value={config.privacyExpandRatio}
                    onChange={(event) => void updateConfig({ privacyExpandRatio: Number(event.target.value) })}
                    className="h-9 rounded-md border border-slate-200 bg-white px-2 text-sm dark:border-slate-700 dark:bg-slate-900"
                  />
                </Field>
                <Field label="Preset">
                  <select
                    value={config.preset}
                    onChange={(event) => void updateConfig({ preset: event.target.value as Preset })}
                    className="h-9 rounded-md border border-slate-200 bg-white px-2 text-sm dark:border-slate-700 dark:bg-slate-900"
                  >
                    {PRESETS.map((preset) => (
                      <option key={preset} value={preset}>
                        {preset}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>

              <label className="flex items-center justify-between gap-3 rounded-md border border-slate-200 px-3 py-2 text-sm dark:border-slate-800">
                <span>覆盖已有文件</span>
                <input
                  type="checkbox"
                  checked={config.overwriteOutput}
                  onChange={(event) => void updateConfig({ overwriteOutput: event.target.checked })}
                  className="h-4 w-4 accent-teal-600"
                />
              </label>
            </div>
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-950">
            <div className="flex h-11 shrink-0 items-center justify-between border-b border-slate-200 px-4 dark:border-slate-800">
              <div className="text-sm font-semibold">日志</div>
              {operation.busy && <Loader2 size={16} className="animate-spin text-teal-600" />}
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-3 scrollbar-thin">
              {logs.length === 0 ? (
                <div className="flex h-full items-center justify-center text-sm text-slate-500 dark:text-slate-400">
                  暂无日志
                </div>
              ) : (
                <div className="grid gap-2">
                  {logs.map((entry, index) => (
                    <div
                      key={`${entry.message}-${index}`}
                      className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
                    >
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="font-semibold">{phaseLabel(entry.phase)}</span>
                        {entry.progress !== undefined && <span className="text-slate-400">{Math.round(entry.progress)}%</span>}
                      </div>
                      <div className="break-words leading-relaxed">{entry.message}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </aside>
      </main>

      {!dependencyReady && (
        <div className="fixed bottom-4 left-1/2 z-40 flex max-w-[720px] -translate-x-1/2 items-start gap-3 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 shadow-soft dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
          <AlertTriangle size={18} className="mt-0.5 shrink-0" />
          <div className="min-w-0">
            <div className="font-semibold">Python 视频/OCR 依赖未就绪</div>
            <div className="mt-1 truncate">运行 python3 -m pip install -r requirements.txt 后刷新依赖。</div>
          </div>
        </div>
      )}
    </div>
  );
}
