# Video Privacy Guard

本地视频自动脱敏工具，用于把直播录屏里的二维码、联系方式、网址、支付码、钱包地址、API Key / Token 等敏感区域打码后导出为可发布的 MP4。

## GUI

开发模式：

```bash
npm install
npm run dev
```

生产构建：

```bash
npm run build
```

打包安装包：

```bash
npm run dist
```

桌面端能力：

- 拖拽或选择 MP4 / MKV 视频
- 一键扫描全视频
- 预览扫描时间线、敏感类型、时间段和遮挡区域
- 一键导出 `原文件名_douyin_safe.mp4`
- 支持马赛克、模糊、黑块三种遮挡模式
- 支持抖音、视频号、小红书、通用平台配置
- 实时显示 Python / OpenCV / OCR / FFmpeg 依赖状态

## CLI

仓库根目录的 `video_privacy_guard.py` 是脱敏引擎，GUI 会复用它。

安装 Python 依赖：

```bash
python3 -m pip install -r requirements.txt
```

基础用法：

```bash
python3 video_privacy_guard.py input.mp4 --platform douyin --mode mosaic
```

扫描并生成报告，不导出视频：

```bash
python3 video_privacy_guard.py input.mp4 --scan-only --report-dir ./scan-report
```

复用已有扫描报告导出：

```bash
python3 video_privacy_guard.py input.mp4 \
  --use-report ./scan-report/report.json \
  --platform douyin \
  --mode mosaic \
  --overwrite
```

输出：

- 视频：`原文件名_douyin_safe.mp4`
- 报告：`report.json`
- 时间线：`timeline.csv`

## 检测范围

- QQ 群二维码、微信二维码、支付宝/微信支付二维码
- QQ 群号、微信号
- Telegram、X/Twitter、GitHub
- 手机号、邮箱、网址
- 钱包地址
- API Key / Token

默认每 0.5 秒抽帧扫描一次，对检测框扩大 15% 后遮挡。报告默认只写 `content_preview` 和 `content_hash`，需要完整本地排查时可加 `--report-raw-text`。

## 依赖说明

- Node/Electron：桌面端界面
- Python：脱敏引擎
- OpenCV + NumPy：视频读写、二维码检测、遮挡渲染
- EasyOCR 或 PaddleOCR：文字识别
- FFmpeg / FFprobe：视频信息读取和 H.264/AAC MP4 导出

项目已包含 `ffmpeg-static` 和 `ffprobe-static`，CLI 和 GUI 会优先传入项目内置二进制路径。

## License

MIT
