#!/usr/bin/env python3
"""Local video privacy redaction CLI.

The tool scans MP4/MKV videos for QR codes and sensitive OCR text, merges
continuous detections into timeline segments, redacts only those regions, and
exports an H.264/AAC MP4 plus JSON/CSV reports.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Optional, Sequence
from urllib.parse import urlparse


VERSION = "0.1.0"
SUPPORTED_INPUT_SUFFIXES = {".mp4", ".mkv"}
DEFAULT_SCAN_INTERVAL_SECONDS = 0.5
DEFAULT_EXPAND_RATIO = 0.15
DEFAULT_TIME_PADDING_SECONDS = 0.5


@dataclass
class VideoInfo:
    width: int
    height: int
    fps: float
    duration: float
    frame_count: int
    video_codec: str
    audio_codec: str
    bit_rate: Optional[int] = None
    pix_fmt: Optional[str] = None
    rotation: Optional[int] = None


@dataclass
class BBox:
    x: int
    y: int
    width: int
    height: int

    @property
    def x2(self) -> int:
        return self.x + self.width

    @property
    def y2(self) -> int:
        return self.y + self.height

    @property
    def area(self) -> int:
        return max(0, self.width) * max(0, self.height)

    def to_dict(self) -> dict[str, int]:
        return {
            "x": int(self.x),
            "y": int(self.y),
            "width": int(self.width),
            "height": int(self.height),
        }


@dataclass
class Detection:
    time: float
    start_time: float
    end_time: float
    kind: str
    source: str
    bbox: BBox
    confidence: float
    text: Optional[str] = None
    content_hash: Optional[str] = None
    content_preview: Optional[str] = None


@dataclass
class Segment:
    id: str
    kind: str
    source: str
    start_time: float
    end_time: float
    bbox: BBox
    confidence: float
    occurrences: int
    content_hash: Optional[str] = None
    content_preview: Optional[str] = None
    raw_text: Optional[str] = None
    last_seen: float = field(default=0.0, repr=False)

    def to_report_dict(
        self,
        expanded_bbox: BBox,
        include_raw_text: bool,
    ) -> dict[str, Any]:
        data: dict[str, Any] = {
            "id": self.id,
            "type": self.kind,
            "source": self.source,
            "start_time": round(self.start_time, 3),
            "end_time": round(self.end_time, 3),
            "duration": round(max(0.0, self.end_time - self.start_time), 3),
            "bbox": self.bbox.to_dict(),
            "expanded_bbox": expanded_bbox.to_dict(),
            "confidence": round(self.confidence, 4),
            "occurrences": self.occurrences,
            "content_preview": self.content_preview,
            "content_hash": self.content_hash,
        }
        if include_raw_text:
            data["raw_text"] = self.raw_text
        return data


@dataclass(frozen=True)
class SensitivePattern:
    kind: str
    regex: re.Pattern[str]


SENSITIVE_PATTERNS: list[SensitivePattern] = [
    SensitivePattern(
        "api_key_or_token",
        re.compile(
            r"(?i)\b(?:sk-[a-z0-9_-]{20,}|"
            r"gh[pousr]_[a-z0-9_]{20,}|"
            r"github_pat_[a-z0-9_]{20,}|"
            r"xox[baprs]-[a-z0-9-]{20,}|"
            r"AIza[0-9A-Za-z_-]{20,}|"
            r"AKIA[0-9A-Z]{16}|"
            r"eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b"
        ),
    ),
    SensitivePattern(
        "api_key_or_token",
        re.compile(
            r"(?i)\b(?:api[_\s-]*key|access[_\s-]*token|secret|token|bearer)"
            r"\s*[:=]\s*['\"]?[A-Za-z0-9._\-]{12,}"
        ),
    ),
    SensitivePattern(
        "wallet_address",
        re.compile(r"(?i)\b0x[a-f0-9]{40}\b"),
    ),
    SensitivePattern(
        "wallet_address",
        re.compile(r"\bbc1[ac-hj-np-z02-9]{20,80}\b", re.IGNORECASE),
    ),
    SensitivePattern(
        "wallet_address",
        re.compile(r"\b[13][a-km-zA-HJ-NP-Z1-9]{25,34}\b"),
    ),
    SensitivePattern(
        "wallet_address",
        re.compile(r"\bT[1-9A-HJ-NP-Za-km-z]{33}\b"),
    ),
    SensitivePattern(
        "email",
        re.compile(r"(?i)\b[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}\b"),
    ),
    SensitivePattern(
        "url",
        re.compile(r"(?i)\b(?:https?://|www\.)[^\s<>\"'`]{3,}"),
    ),
    SensitivePattern(
        "qq_group",
        re.compile(r"(?i)(?:QQ\s*群|QQ群|群号|qq\s*group)\s*[:：#]?\s*\d{5,12}"),
    ),
    SensitivePattern(
        "wechat_id",
        re.compile(
            r"(?i)(?:微信(?:号|ID)?|wechat|weixin|vx)\s*[:：#]?\s*"
            r"[A-Za-z][-_A-Za-z0-9]{5,19}"
        ),
    ),
    SensitivePattern(
        "telegram",
        re.compile(r"(?i)\b(?:https?://)?(?:t\.me|telegram\.me)/[A-Za-z0-9_]{4,64}\b"),
    ),
    SensitivePattern(
        "telegram",
        re.compile(r"(?i)(?:telegram|tg|电报)\s*[:：@]?\s*[A-Za-z0-9_]{4,64}"),
    ),
    SensitivePattern(
        "x_twitter",
        re.compile(r"(?i)\b(?:https?://)?(?:x\.com|twitter\.com)/[A-Za-z0-9_]{1,32}\b"),
    ),
    SensitivePattern(
        "x_twitter",
        re.compile(r"(?i)(?:twitter|x)\s*[:：@]\s*[A-Za-z0-9_]{1,32}"),
    ),
    SensitivePattern(
        "github",
        re.compile(r"(?i)\b(?:https?://)?github\.com/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)?\b"),
    ),
    SensitivePattern(
        "github",
        re.compile(r"(?i)\bgithub\s*[:：@]\s*[A-Za-z0-9_.-]{2,64}\b"),
    ),
    SensitivePattern(
        "phone",
        re.compile(r"(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d(?:[-\s]?\d){8}(?!\d)"),
    ),
    SensitivePattern(
        "phone",
        re.compile(r"(?<![\d-])\+\d{1,3}[-\s]?(?:\d[-\s]?){7,14}\d(?!\d)"),
    ),
    SensitivePattern(
        "phone",
        re.compile(r"(?i)(?:phone|tel|mobile|手机|电话|联系)\s*[:：]?\s*\+?\d[\d\-\s()]{7,20}\d"),
    ),
]


SUSPICIOUS_TEXT_RE = re.compile(
    r"(?i)(qq\s*群|QQ群|群号|微信|wechat|weixin|vx|telegram|t\.me|twitter|x\.com|"
    r"github|api\s*key|token|secret|bearer|钱包|wallet|收款|付款|支付|支付宝|alipay|"
    r"@|https?://|www\.)"
)


def log(message: str) -> None:
    print(message, flush=True)


def parse_ratio(value: Optional[str]) -> Optional[float]:
    if not value or value in {"0/0", "N/A"}:
        return None
    if "/" in value:
        numerator, denominator = value.split("/", 1)
        try:
            den = float(denominator)
            if den == 0:
                return None
            return float(numerator) / den
        except ValueError:
            return None
    try:
        return float(value)
    except ValueError:
        return None


def run_capture(command: str, args: Sequence[str], timeout: int = 60) -> str:
    completed = subprocess.run(
        [command, *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=timeout,
        check=False,
    )
    if completed.returncode != 0:
        stderr = completed.stderr.strip()
        stdout = completed.stdout.strip()
        raise RuntimeError(stderr or stdout or f"{command} exited with {completed.returncode}")
    return completed.stdout or completed.stderr


def platform_key() -> tuple[str, str, str]:
    system = sys.platform
    if system.startswith("darwin"):
        os_key = "darwin"
    elif system.startswith("linux"):
        os_key = "linux"
    elif system.startswith("win"):
        os_key = "win32"
    else:
        os_key = system

    machine = platform.machine().lower()
    if machine in {"x86_64", "amd64"}:
        arch = "x64"
    elif machine in {"aarch64", "arm64"}:
        arch = "arm64"
    elif machine in {"i386", "i686", "x86"}:
        arch = "ia32"
    else:
        arch = machine

    suffix = ".exe" if os_key == "win32" else ""
    return os_key, arch, suffix


def resolve_binary(name: str, explicit: Optional[str], env_var: str, script_dir: Path) -> str:
    candidates: list[Path | str] = []
    if explicit:
        candidates.append(explicit)
    env_value = os.environ.get(env_var)
    if env_value:
        candidates.append(env_value)

    which_value = shutil.which(name)
    if which_value:
        candidates.append(which_value)

    os_key, arch, suffix = platform_key()
    if name == "ffmpeg":
        candidates.append(script_dir / "node_modules" / "ffmpeg-static" / f"ffmpeg{suffix}")
    elif name == "ffprobe":
        candidates.append(
            script_dir
            / "node_modules"
            / "ffprobe-static"
            / "bin"
            / os_key
            / arch
            / f"ffprobe{suffix}"
        )

    for candidate in candidates:
        candidate_str = str(candidate)
        if candidate_str and Path(candidate_str).exists():
            return candidate_str
        if candidate_str and shutil.which(candidate_str):
            return candidate_str

    searched = ", ".join(str(item) for item in candidates) or "PATH"
    raise RuntimeError(f"Cannot find {name}. Set --{name} or {env_var}. Searched: {searched}")


def ffprobe_video(ffprobe: str, input_path: Path) -> VideoInfo:
    output = run_capture(
        ffprobe,
        [
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_streams",
            "-show_format",
            str(input_path),
        ],
        timeout=120,
    )
    data = json.loads(output)
    streams = data.get("streams") or []
    video = next((stream for stream in streams if stream.get("codec_type") == "video"), None)
    audio = next((stream for stream in streams if stream.get("codec_type") == "audio"), None)
    if not video:
        raise RuntimeError("Input does not contain a video stream")

    fps = parse_ratio(video.get("avg_frame_rate")) or parse_ratio(video.get("r_frame_rate")) or 25.0
    duration = float((data.get("format") or {}).get("duration") or video.get("duration") or 0.0)
    frame_count = int(float(video.get("nb_frames") or 0))
    if not frame_count and duration > 0 and fps > 0:
        frame_count = int(duration * fps)

    rotation = None
    tags = video.get("tags") or {}
    if "rotate" in tags:
        try:
            rotation = int(float(tags["rotate"]))
        except (TypeError, ValueError):
            rotation = None
    for side_data in video.get("side_data_list") or []:
        display_matrix = side_data.get("rotation")
        if display_matrix is not None:
            try:
                rotation = int(float(display_matrix))
            except (TypeError, ValueError):
                pass

    bit_rate = None
    for value in (video.get("bit_rate"), (data.get("format") or {}).get("bit_rate")):
        if value:
            try:
                bit_rate = int(float(value))
                break
            except (TypeError, ValueError):
                pass

    return VideoInfo(
        width=int(video.get("width") or 0),
        height=int(video.get("height") or 0),
        fps=float(fps),
        duration=float(duration),
        frame_count=frame_count,
        video_codec=str(video.get("codec_name") or "unknown"),
        audio_codec=str((audio or {}).get("codec_name") or "none"),
        bit_rate=bit_rate,
        pix_fmt=video.get("pix_fmt"),
        rotation=rotation,
    )


def clamp_bbox(box: BBox, width: int, height: int) -> BBox:
    x1 = max(0, min(width, int(round(box.x))))
    y1 = max(0, min(height, int(round(box.y))))
    x2 = max(0, min(width, int(round(box.x2))))
    y2 = max(0, min(height, int(round(box.y2))))
    if x2 <= x1:
        x2 = min(width, x1 + 1)
    if y2 <= y1:
        y2 = min(height, y1 + 1)
    return BBox(x1, y1, x2 - x1, y2 - y1)


def expand_bbox(box: BBox, ratio: float, width: int, height: int) -> BBox:
    pad_x = max(2, int(round(box.width * ratio)))
    pad_y = max(2, int(round(box.height * ratio)))
    return clamp_bbox(
        BBox(box.x - pad_x, box.y - pad_y, box.width + 2 * pad_x, box.height + 2 * pad_y),
        width,
        height,
    )


def union_bbox(a: BBox, b: BBox, width: int, height: int) -> BBox:
    x1 = min(a.x, b.x)
    y1 = min(a.y, b.y)
    x2 = max(a.x2, b.x2)
    y2 = max(a.y2, b.y2)
    return clamp_bbox(BBox(x1, y1, x2 - x1, y2 - y1), width, height)


def bbox_iou(a: BBox, b: BBox) -> float:
    x1 = max(a.x, b.x)
    y1 = max(a.y, b.y)
    x2 = min(a.x2, b.x2)
    y2 = min(a.y2, b.y2)
    inter = max(0, x2 - x1) * max(0, y2 - y1)
    if inter == 0:
        return 0.0
    return inter / float(a.area + b.area - inter)


def center_distance_ratio(a: BBox, b: BBox) -> float:
    ax = a.x + a.width / 2
    ay = a.y + a.height / 2
    bx = b.x + b.width / 2
    by = b.y + b.height / 2
    distance = math.hypot(ax - bx, ay - by)
    scale = max(a.width, a.height, b.width, b.height, 1)
    return distance / scale


def points_to_bbox(points: Any, width: int, height: int) -> Optional[BBox]:
    try:
        import numpy as np  # type: ignore
    except ImportError:
        return None
    array = np.asarray(points, dtype=float).reshape(-1, 2)
    if array.size == 0:
        return None
    x1 = float(np.min(array[:, 0]))
    y1 = float(np.min(array[:, 1]))
    x2 = float(np.max(array[:, 0]))
    y2 = float(np.max(array[:, 1]))
    if x2 <= x1 or y2 <= y1:
        return None
    return clamp_bbox(BBox(int(x1), int(y1), int(math.ceil(x2 - x1)), int(math.ceil(y2 - y1))), width, height)


def normalize_text(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def hash_text(text: Optional[str]) -> Optional[str]:
    if not text:
        return None
    normalized = normalize_text(text).lower()
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:16]


def preview_text(text: Optional[str]) -> Optional[str]:
    if not text:
        return None
    value = normalize_text(text)
    if not value:
        return None

    parsed = urlparse(value if "://" in value else f"https://{value}" if value.startswith("www.") else "")
    if parsed.netloc:
        return f"{parsed.scheme or 'https'}://{parsed.netloc}/***"

    if "@" in value and re.search(r"\.[A-Za-z]{2,}$", value):
        local, _, domain = value.partition("@")
        return f"{local[:2]}***@{domain}"

    if len(value) <= 6:
        return "*" * len(value)
    return f"{value[:3]}***{value[-3:]}"


def classify_qr(data: Optional[str]) -> str:
    if not data:
        return "qr_code"
    value = data.lower()
    if any(token in value for token in ("qr.alipay", "alipay", "alipayqr", "wxp://", "payapp.weixin", "tenpay")):
        return "payment_qr"
    if any(token in value for token in ("qm.qq.com", "qun.qq.com", "jq.qq.com", "qq.com/cgi-bin")):
        return "qq_group_qr"
    if any(token in value for token in ("weixin.qq.com", "u.wechat.com", "wechat", "weixin://")):
        return "wechat_qr"
    if any(token in value for token in ("t.me/", "telegram.me/")):
        return "telegram_qr"
    if "github.com/" in value:
        return "github_qr"
    if any(token in value for token in ("twitter.com/", "x.com/")):
        return "x_twitter_qr"
    if re.search(r"(?i)\b(?:https?://|www\.)", data):
        return "url_qr"
    return "qr_code"


def detect_sensitive_text(text: str) -> list[str]:
    if not text:
        return []
    variants = [text, re.sub(r"\s+", "", text)]
    kinds: list[str] = []
    for pattern in SENSITIVE_PATTERNS:
        if any(pattern.regex.search(variant) for variant in variants):
            if pattern.kind not in kinds:
                kinds.append(pattern.kind)
    if "url" in kinds and any(kind in kinds for kind in ("github", "telegram", "x_twitter")):
        kinds.remove("url")
    return kinds


def is_suspicious_text(text: str) -> bool:
    if not text:
        return False
    return bool(SUSPICIOUS_TEXT_RE.search(text) or SUSPICIOUS_TEXT_RE.search(re.sub(r"\s+", "", text)))


def load_cv_modules() -> tuple[Any, Any]:
    missing: list[str] = []
    try:
        import cv2  # type: ignore
    except ImportError:
        cv2 = None
        missing.append("opencv-python")
    try:
        import numpy as np  # type: ignore
    except ImportError:
        np = None
        missing.append("numpy")
    if missing:
        raise RuntimeError(
            "Missing Python runtime dependencies: "
            + ", ".join(missing)
            + ". Install with: python3 -m pip install -r requirements.txt"
        )
    return cv2, np


class QrScanner:
    def __init__(self, backend: str, cv2_module: Any) -> None:
        self.backend = backend
        self.cv2 = cv2_module
        self.detector = cv2_module.QRCodeDetector()
        self.pyzbar_decode = None
        if backend in {"auto", "pyzbar"}:
            try:
                from pyzbar.pyzbar import decode as pyzbar_decode  # type: ignore

                self.pyzbar_decode = pyzbar_decode
            except Exception as exc:  # pyzbar can fail if zbar is missing.
                if backend == "pyzbar":
                    raise RuntimeError(f"pyzbar is unavailable: {exc}") from exc

    def scan(self, frame: Any, width: int, height: int) -> list[tuple[BBox, Optional[str], float]]:
        if self.backend == "none":
            return []
        detections: list[tuple[BBox, Optional[str], float]] = []

        if self.pyzbar_decode is not None and self.backend in {"auto", "pyzbar"}:
            try:
                for symbol in self.pyzbar_decode(frame):
                    polygon = getattr(symbol, "polygon", None)
                    if polygon:
                        points = [(point.x, point.y) for point in polygon]
                        box = points_to_bbox(points, width, height)
                    else:
                        rect = symbol.rect
                        box = clamp_bbox(BBox(rect.left, rect.top, rect.width, rect.height), width, height)
                    if box:
                        raw = symbol.data.decode("utf-8", errors="replace") if symbol.data else None
                        detections.append((box, raw, 0.98))
            except Exception:
                if self.backend == "pyzbar":
                    raise

        if self.backend in {"auto", "opencv"}:
            gray = self.cv2.cvtColor(frame, self.cv2.COLOR_BGR2GRAY)
            try:
                retval, decoded_info, points, _straight = self.detector.detectAndDecodeMulti(gray)
                if retval and points is not None:
                    for index, point_set in enumerate(points):
                        box = points_to_bbox(point_set, width, height)
                        if box:
                            raw = decoded_info[index] if decoded_info and index < len(decoded_info) else None
                            detections.append((box, raw or None, 0.9 if raw else 0.75))
            except Exception:
                pass

            try:
                retval, points = self.detector.detectMulti(gray)
                if retval and points is not None:
                    for point_set in points:
                        box = points_to_bbox(point_set, width, height)
                        if box:
                            detections.append((box, None, 0.7))
            except Exception:
                pass

            if not detections:
                try:
                    raw, points, _straight = self.detector.detectAndDecode(gray)
                    box = points_to_bbox(points, width, height) if points is not None else None
                    if box:
                        detections.append((box, raw or None, 0.85 if raw else 0.7))
                except Exception:
                    pass

        return dedupe_qr_boxes(detections)


def dedupe_qr_boxes(items: list[tuple[BBox, Optional[str], float]]) -> list[tuple[BBox, Optional[str], float]]:
    kept: list[tuple[BBox, Optional[str], float]] = []
    for box, raw, confidence in sorted(items, key=lambda item: item[2], reverse=True):
        duplicate_index = None
        for index, (existing_box, existing_raw, existing_confidence) in enumerate(kept):
            if bbox_iou(box, existing_box) > 0.55:
                duplicate_index = index
                if raw and not existing_raw:
                    kept[index] = (existing_box, raw, max(confidence, existing_confidence))
                break
        if duplicate_index is None:
            kept.append((box, raw, confidence))
    return kept


class OcrEngine:
    name = "none"

    def read(self, frame: Any, width: int, height: int) -> list[tuple[BBox, str, float]]:
        return []


class EasyOcrEngine(OcrEngine):
    name = "easyocr"

    def __init__(self, langs: Sequence[str], gpu: bool) -> None:
        if "SSL_CERT_FILE" not in os.environ:
            try:
                import certifi  # type: ignore

                os.environ["SSL_CERT_FILE"] = certifi.where()
            except Exception:
                pass

        import easyocr  # type: ignore

        model_dir = os.environ.get("EASYOCR_MODEL_DIR") or str(Path(__file__).resolve().parent / ".easyocr-models")
        kwargs: dict[str, Any] = {"gpu": gpu}
        if model_dir:
            Path(model_dir).mkdir(parents=True, exist_ok=True)
            kwargs["model_storage_directory"] = model_dir
            kwargs["user_network_directory"] = model_dir
        self.reader = easyocr.Reader(list(langs), **kwargs)

    def read(self, frame: Any, width: int, height: int) -> list[tuple[BBox, str, float]]:
        results = self.reader.readtext(frame, detail=1, paragraph=False)
        parsed: list[tuple[BBox, str, float]] = []
        for item in results:
            if len(item) < 3:
                continue
            points, text, confidence = item[0], str(item[1]), float(item[2] or 0.0)
            box = points_to_bbox(points, width, height)
            if box and text.strip():
                parsed.append((box, text, confidence))
        return parsed


class PaddleOcrEngine(OcrEngine):
    name = "paddleocr"

    def __init__(self, langs: Sequence[str]) -> None:
        from paddleocr import PaddleOCR  # type: ignore

        lang = "ch" if any(lang.lower().startswith(("ch", "zh")) for lang in langs) else "en"
        try:
            self.reader = PaddleOCR(use_angle_cls=True, lang=lang, show_log=False)
        except TypeError:
            self.reader = PaddleOCR(use_textline_orientation=True, lang=lang)

    def read(self, frame: Any, width: int, height: int) -> list[tuple[BBox, str, float]]:
        try:
            result = self.reader.ocr(frame, cls=True)
        except TypeError:
            result = self.reader.ocr(frame)
        return parse_paddle_result(result, width, height)


def is_point_array(value: Any) -> bool:
    try:
        points = list(value)
    except TypeError:
        return False
    if len(points) < 4:
        return False
    for point in points[:4]:
        try:
            point_values = list(point)
        except TypeError:
            return False
        if len(point_values) < 2:
            return False
    return True


def parse_paddle_result(result: Any, width: int, height: int) -> list[tuple[BBox, str, float]]:
    parsed: list[tuple[BBox, str, float]] = []

    def visit(value: Any) -> None:
        if value is None:
            return
        if isinstance(value, dict):
            texts = value.get("rec_texts") or value.get("texts")
            scores = value.get("rec_scores") or value.get("scores") or []
            polys = value.get("rec_polys") or value.get("dt_polys") or value.get("polys") or []
            if texts and polys:
                for index, text in enumerate(texts):
                    score = float(scores[index]) if index < len(scores) else 0.0
                    box = points_to_bbox(polys[index], width, height) if index < len(polys) else None
                    if box and str(text).strip():
                        parsed.append((box, str(text), score))
                return
            for nested in value.values():
                visit(nested)
            return

        if isinstance(value, (list, tuple)):
            if len(value) >= 2 and is_point_array(value[0]):
                text = ""
                score = 0.0
                second = value[1]
                if isinstance(second, (list, tuple)) and second:
                    text = str(second[0])
                    if len(second) > 1:
                        try:
                            score = float(second[1])
                        except (TypeError, ValueError):
                            score = 0.0
                elif isinstance(second, str):
                    text = second
                box = points_to_bbox(value[0], width, height)
                if box and text.strip():
                    parsed.append((box, text, score))
                return
            for nested in value:
                visit(nested)

    visit(result)
    return parsed


def create_ocr_engine(backend: str, langs: Sequence[str], gpu: bool) -> OcrEngine:
    if backend == "none":
        return OcrEngine()

    errors: list[str] = []
    if backend in {"auto", "paddle"}:
        try:
            return PaddleOcrEngine(langs)
        except Exception as exc:
            errors.append(f"PaddleOCR: {exc}")
            if backend == "paddle":
                raise RuntimeError(
                    "PaddleOCR is unavailable. Install paddleocr/paddlepaddle or use --ocr-backend easyocr."
                ) from exc

    if backend in {"auto", "easyocr"}:
        try:
            return EasyOcrEngine(langs, gpu)
        except Exception as exc:
            errors.append(f"EasyOCR: {exc}")
            if backend == "easyocr":
                raise RuntimeError("EasyOCR is unavailable. Install easyocr or use --ocr-backend paddle.") from exc

    if backend == "auto":
        raise RuntimeError(
            "No OCR backend is available. Install PaddleOCR or EasyOCR, or run with --ocr-backend none. "
            + " | ".join(errors)
        )
    return OcrEngine()


def build_detection(
    time_value: float,
    scan_interval: float,
    time_padding: float,
    duration: float,
    kind: str,
    source: str,
    bbox: BBox,
    confidence: float,
    text: Optional[str],
    include_raw_text: bool,
) -> Detection:
    start = max(0.0, time_value - max(scan_interval / 2, time_padding))
    end = min(duration, time_value + max(scan_interval / 2, time_padding))
    return Detection(
        time=time_value,
        start_time=start,
        end_time=end,
        kind=kind,
        source=source,
        bbox=bbox,
        confidence=float(confidence),
        text=text if include_raw_text else None,
        content_hash=hash_text(text),
        content_preview=preview_text(text),
    )


def merge_detections(
    detections: Sequence[Detection],
    width: int,
    height: int,
    merge_gap: float,
) -> list[Segment]:
    segments: list[Segment] = []

    for detection in sorted(detections, key=lambda item: item.time):
        best_index: Optional[int] = None
        best_score = -1.0
        for index in range(len(segments) - 1, -1, -1):
            segment = segments[index]
            if detection.start_time - segment.end_time > merge_gap:
                continue
            if segment.kind != detection.kind:
                continue
            same_hash = bool(
                segment.content_hash and detection.content_hash and segment.content_hash == detection.content_hash
            )
            overlap = bbox_iou(segment.bbox, detection.bbox)
            close = center_distance_ratio(segment.bbox, detection.bbox) < 1.5
            if same_hash or overlap > 0.08 or close:
                score = overlap + (1.0 if same_hash else 0.0) + (0.2 if close else 0.0)
                if score > best_score:
                    best_score = score
                    best_index = index

        if best_index is None:
            segment = Segment(
                id="",
                kind=detection.kind,
                source=detection.source,
                start_time=detection.start_time,
                end_time=detection.end_time,
                bbox=detection.bbox,
                confidence=detection.confidence,
                occurrences=1,
                content_hash=detection.content_hash,
                content_preview=detection.content_preview,
                raw_text=detection.text,
                last_seen=detection.time,
            )
            segments.append(segment)
            continue

        segment = segments[best_index]
        segment.start_time = min(segment.start_time, detection.start_time)
        segment.end_time = max(segment.end_time, detection.end_time)
        segment.bbox = union_bbox(segment.bbox, detection.bbox, width, height)
        segment.confidence = max(segment.confidence, detection.confidence)
        segment.occurrences += 1
        segment.last_seen = max(segment.last_seen, detection.time)
        if not segment.content_hash and detection.content_hash:
            segment.content_hash = detection.content_hash
        if detection.confidence >= segment.confidence:
            segment.content_preview = detection.content_preview or segment.content_preview
            segment.raw_text = detection.text or segment.raw_text
        if segment.source != detection.source:
            segment.source = "mixed"

    for index, segment in enumerate(sorted(segments, key=lambda item: (item.start_time, item.kind)), start=1):
        segment.id = f"seg_{index:04d}"
    return sorted(segments, key=lambda item: item.start_time)


def apply_redaction(cv2: Any, frame: Any, box: BBox, mode: str, mosaic_block: int) -> None:
    roi = frame[box.y : box.y2, box.x : box.x2]
    if roi.size == 0:
        return
    if mode == "black":
        roi[:] = 0
        return
    if mode == "blur":
        kernel = max(15, (min(box.width, box.height) // 3) | 1)
        kernel = kernel if kernel % 2 == 1 else kernel + 1
        frame[box.y : box.y2, box.x : box.x2] = cv2.GaussianBlur(roi, (kernel, kernel), 0)
        return

    block = max(4, mosaic_block)
    small_w = max(1, box.width // block)
    small_h = max(1, box.height // block)
    small = cv2.resize(roi, (small_w, small_h), interpolation=cv2.INTER_LINEAR)
    frame[box.y : box.y2, box.x : box.x2] = cv2.resize(
        small,
        (box.width, box.height),
        interpolation=cv2.INTER_NEAREST,
    )


def video_writer_fourcc(cv2: Any) -> int:
    for code in ("mp4v", "avc1", "H264"):
        try:
            return cv2.VideoWriter_fourcc(*code)
        except Exception:
            continue
    return cv2.VideoWriter_fourcc(*"mp4v")


def encode_with_audio(
    ffmpeg: str,
    input_path: Path,
    temp_video_path: Path,
    output_path: Path,
    crf: int,
    preset: str,
) -> None:
    args = [
        "-hide_banner",
        "-y",
        "-i",
        str(temp_video_path),
        "-i",
        str(input_path),
        "-map",
        "0:v:0",
        "-map",
        "1:a?",
        "-c:v",
        "libx264",
        "-preset",
        preset,
        "-crf",
        str(crf),
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-ar",
        "48000",
        "-shortest",
        "-movflags",
        "+faststart",
        str(output_path),
    ]
    process = subprocess.run([ffmpeg, *args], text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if process.returncode != 0:
        raise RuntimeError(process.stderr.strip() or "FFmpeg export failed")


def write_reports(
    report_dir: Path,
    input_path: Path,
    output_path: Path,
    args: argparse.Namespace,
    video_info: VideoInfo,
    detections: Sequence[Detection],
    segments: Sequence[Segment],
    expanded_by_id: dict[str, BBox],
) -> tuple[Path, Path]:
    report_dir.mkdir(parents=True, exist_ok=True)
    report_path = report_dir / "report.json"
    timeline_path = report_dir / "timeline.csv"

    type_counts: dict[str, int] = {}
    for segment in segments:
        type_counts[segment.kind] = type_counts.get(segment.kind, 0) + 1

    report = {
        "version": VERSION,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "input": str(input_path),
        "output": str(output_path),
        "platform": args.platform,
        "mode": args.mode,
        "video": {
            "width": video_info.width,
            "height": video_info.height,
            "fps": round(video_info.fps, 4),
            "duration": round(video_info.duration, 3),
            "frame_count": video_info.frame_count,
            "video_codec": video_info.video_codec,
            "audio_codec": video_info.audio_codec,
            "bit_rate": video_info.bit_rate,
            "pix_fmt": video_info.pix_fmt,
            "rotation": video_info.rotation,
        },
        "scan": {
            "scan_interval": args.scan_interval,
            "time_padding": args.time_padding,
            "expand_ratio": args.expand_ratio,
            "ocr_backend": args.ocr_backend,
            "qr_backend": args.qr_backend,
            "ocr_min_confidence": args.ocr_min_confidence,
            "mask_suspicious_text": args.mask_suspicious_text,
        },
        "summary": {
            "raw_detection_count": len(detections),
            "timeline_segment_count": len(segments),
            "types": type_counts,
        },
        "timeline": [
            segment.to_report_dict(expanded_by_id[segment.id], include_raw_text=args.report_raw_text)
            for segment in segments
        ],
    }

    with report_path.open("w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)

    with timeline_path.open("w", encoding="utf-8", newline="") as handle:
        fieldnames = [
            "id",
            "type",
            "source",
            "start_time",
            "end_time",
            "duration",
            "x",
            "y",
            "width",
            "height",
            "expanded_x",
            "expanded_y",
            "expanded_width",
            "expanded_height",
            "confidence",
            "occurrences",
            "content_preview",
            "content_hash",
        ]
        if args.report_raw_text:
            fieldnames.append("raw_text")
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        for segment in segments:
            expanded = expanded_by_id[segment.id]
            row: dict[str, Any] = {
                "id": segment.id,
                "type": segment.kind,
                "source": segment.source,
                "start_time": f"{segment.start_time:.3f}",
                "end_time": f"{segment.end_time:.3f}",
                "duration": f"{max(0.0, segment.end_time - segment.start_time):.3f}",
                "x": segment.bbox.x,
                "y": segment.bbox.y,
                "width": segment.bbox.width,
                "height": segment.bbox.height,
                "expanded_x": expanded.x,
                "expanded_y": expanded.y,
                "expanded_width": expanded.width,
                "expanded_height": expanded.height,
                "confidence": f"{segment.confidence:.4f}",
                "occurrences": segment.occurrences,
                "content_preview": segment.content_preview or "",
                "content_hash": segment.content_hash or "",
            }
            if args.report_raw_text:
                row["raw_text"] = segment.raw_text or ""
            writer.writerow(row)

    return report_path, timeline_path


def bbox_from_mapping(value: dict[str, Any]) -> BBox:
    return BBox(
        int(value.get("x") or 0),
        int(value.get("y") or 0),
        int(value.get("width") or 1),
        int(value.get("height") or 1),
    )


def load_segments_from_report(report_path: Path, width: int, height: int) -> tuple[list[Segment], dict[str, BBox]]:
    with report_path.open("r", encoding="utf-8") as handle:
        report = json.load(handle)

    segments: list[Segment] = []
    expanded_by_id: dict[str, BBox] = {}
    for index, item in enumerate(report.get("timeline") or [], start=1):
        segment_id = str(item.get("id") or f"seg_{index:04d}")
        bbox = clamp_bbox(bbox_from_mapping(item.get("bbox") or {}), width, height)
        expanded = item.get("expanded_bbox")
        expanded_box = (
            clamp_bbox(bbox_from_mapping(expanded), width, height)
            if isinstance(expanded, dict)
            else expand_bbox(bbox, DEFAULT_EXPAND_RATIO, width, height)
        )
        segments.append(
            Segment(
                id=segment_id,
                kind=str(item.get("type") or "unknown"),
                source=str(item.get("source") or "report"),
                start_time=float(item.get("start_time") or 0.0),
                end_time=float(item.get("end_time") or 0.0),
                bbox=bbox,
                confidence=float(item.get("confidence") or 0.0),
                occurrences=int(item.get("occurrences") or 1),
                content_hash=item.get("content_hash"),
                content_preview=item.get("content_preview"),
                raw_text=item.get("raw_text"),
                last_seen=float(item.get("end_time") or 0.0),
            )
        )
        expanded_by_id[segment_id] = expanded_box

    return sorted(segments, key=lambda item: item.start_time), expanded_by_id


class VideoPrivacyGuard:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.input_path = Path(args.input).expanduser().resolve()
        self.script_dir = Path(__file__).resolve().parent
        self.output_path = (
            Path(args.output).expanduser().resolve()
            if args.output
            else self.input_path.with_name(f"{self.input_path.stem}_{args.platform}_safe.mp4")
        )
        self.report_dir = Path(args.report_dir).expanduser().resolve() if args.report_dir else self.output_path.parent
        self.ffmpeg = resolve_binary("ffmpeg", args.ffmpeg, "FFMPEG_PATH", self.script_dir)
        self.ffprobe = resolve_binary("ffprobe", args.ffprobe, "FFPROBE_PATH", self.script_dir)

    def validate(self) -> None:
        if not self.input_path.exists():
            raise RuntimeError(f"Input file does not exist: {self.input_path}")
        if self.input_path.suffix.lower() not in SUPPORTED_INPUT_SUFFIXES:
            raise RuntimeError("Input must be an MP4 or MKV file")
        if self.args.use_report and not Path(self.args.use_report).expanduser().exists():
            raise RuntimeError(f"Report file does not exist: {self.args.use_report}")
        if self.output_path.suffix.lower() != ".mp4":
            raise RuntimeError("Output must be an .mp4 file")
        if self.output_path.exists() and not self.args.overwrite and not self.args.scan_only:
            raise RuntimeError(f"Output already exists: {self.output_path}. Use --overwrite to replace it.")

    def scan(self, cv2: Any) -> tuple[VideoInfo, list[Detection], list[Segment], dict[str, BBox]]:
        video_info = ffprobe_video(self.ffprobe, self.input_path)
        width = video_info.width
        height = video_info.height
        if width <= 0 or height <= 0:
            raise RuntimeError("Could not determine video dimensions")

        log(
            f"Video: {width}x{height}, {video_info.fps:.3f} fps, "
            f"{video_info.duration:.2f}s, video={video_info.video_codec}, audio={video_info.audio_codec}"
        )

        qr_scanner = QrScanner(self.args.qr_backend, cv2)
        ocr_engine = create_ocr_engine(
            self.args.ocr_backend,
            [item.strip() for item in self.args.ocr_langs.split(",") if item.strip()],
            self.args.ocr_gpu,
        )
        log(f"QR backend: {self.args.qr_backend}; OCR backend: {ocr_engine.name}")

        capture = cv2.VideoCapture(str(self.input_path))
        if not capture.isOpened():
            raise RuntimeError("OpenCV cannot open input video")

        duration = video_info.duration
        if duration <= 0:
            frame_count = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
            fps = float(capture.get(cv2.CAP_PROP_FPS) or video_info.fps or 25.0)
            duration = frame_count / fps if fps else 0
            video_info.duration = duration

        detections: list[Detection] = []
        sample_count = max(1, int(math.ceil(duration / self.args.scan_interval)) + 1)
        started = time.time()

        for sample_index in range(sample_count):
            timestamp = min(duration, sample_index * self.args.scan_interval)
            capture.set(cv2.CAP_PROP_POS_MSEC, timestamp * 1000.0)
            ok, frame = capture.read()
            if not ok or frame is None:
                continue

            for bbox, raw, confidence in qr_scanner.scan(frame, width, height):
                kind = classify_qr(raw)
                detections.append(
                    build_detection(
                        timestamp,
                        self.args.scan_interval,
                        self.args.time_padding,
                        duration,
                        kind,
                        "qr",
                        bbox,
                        confidence,
                        raw,
                        self.args.report_raw_text,
                    )
                )

            if self.args.ocr_backend != "none":
                for bbox, text, confidence in ocr_engine.read(frame, width, height):
                    kinds = detect_sensitive_text(text)
                    if not kinds and self.args.mask_suspicious_text and is_suspicious_text(text):
                        kinds = ["suspicious_text"]
                    if not kinds:
                        continue
                    if confidence < self.args.ocr_min_confidence and not is_suspicious_text(text):
                        continue
                    for kind in kinds:
                        detections.append(
                            build_detection(
                                timestamp,
                                self.args.scan_interval,
                                self.args.time_padding,
                                duration,
                                kind,
                                "ocr",
                                bbox,
                                confidence,
                                text,
                                self.args.report_raw_text,
                            )
                        )

            if sample_index % max(1, int(5 / self.args.scan_interval)) == 0 or sample_index == sample_count - 1:
                percent = (sample_index + 1) / sample_count * 100
                elapsed = time.time() - started
                log(f"Scan {percent:5.1f}% | t={timestamp:8.2f}s | detections={len(detections)} | {elapsed:.1f}s")

        capture.release()

        segments = merge_detections(
            detections,
            width,
            height,
            merge_gap=max(self.args.scan_interval * 1.5, self.args.time_padding * 2),
        )
        expanded_by_id = {
            segment.id: expand_bbox(segment.bbox, self.args.expand_ratio, width, height) for segment in segments
        }
        log(f"Merged {len(detections)} raw detections into {len(segments)} timeline segments")
        return video_info, detections, segments, expanded_by_id

    def redact(self, cv2: Any, video_info: VideoInfo, segments: Sequence[Segment], expanded_by_id: dict[str, BBox]) -> None:
        self.output_path.parent.mkdir(parents=True, exist_ok=True)
        if not segments:
            log("No sensitive regions were found. Exporting H.264/AAC MP4 without redaction.")

        capture = cv2.VideoCapture(str(self.input_path))
        if not capture.isOpened():
            raise RuntimeError("OpenCV cannot reopen input video")

        fps = float(capture.get(cv2.CAP_PROP_FPS) or video_info.fps or 25.0)
        width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH) or video_info.width)
        height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT) or video_info.height)
        frame_count = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or video_info.frame_count or 0)

        temp_dir = tempfile.mkdtemp(prefix="privacy_guard_", dir=str(self.output_path.parent))
        temp_video_path = Path(temp_dir) / "redacted_video.mp4"

        writer = cv2.VideoWriter(str(temp_video_path), video_writer_fourcc(cv2), fps, (width, height))
        if not writer.isOpened():
            capture.release()
            raise RuntimeError("OpenCV cannot create temporary video writer")

        sorted_segments = sorted(segments, key=lambda segment: segment.start_time)
        active: list[Segment] = []
        next_segment_index = 0
        frame_index = 0
        started = time.time()

        try:
            while True:
                ok, frame = capture.read()
                if not ok or frame is None:
                    break

                timestamp = frame_index / fps if fps > 0 else 0.0
                while (
                    next_segment_index < len(sorted_segments)
                    and sorted_segments[next_segment_index].start_time <= timestamp
                ):
                    active.append(sorted_segments[next_segment_index])
                    next_segment_index += 1
                active = [segment for segment in active if segment.end_time >= timestamp]

                for segment in active:
                    apply_redaction(
                        cv2,
                        frame,
                        expanded_by_id[segment.id],
                        self.args.mode,
                        self.args.mosaic_block,
                    )

                writer.write(frame)
                frame_index += 1

                if frame_count and frame_index % max(1, int(fps * 5)) == 0:
                    percent = frame_index / frame_count * 100
                    elapsed = time.time() - started
                    log(f"Render {percent:5.1f}% | frame={frame_index}/{frame_count} | {elapsed:.1f}s")
        finally:
            writer.release()
            capture.release()

        log("Encoding final MP4 with H.264 video and AAC audio...")
        encode_with_audio(
            self.ffmpeg,
            self.input_path,
            temp_video_path,
            self.output_path,
            self.args.crf,
            self.args.preset,
        )

        if self.args.keep_temp:
            log(f"Kept temporary files: {temp_dir}")
        else:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def run(self) -> None:
        self.validate()
        cv2, _np = load_cv_modules()
        log(f"Input:  {self.input_path}")
        log(f"Output: {self.output_path}")
        log(f"Report: {Path(self.args.use_report).expanduser().resolve() if self.args.use_report else self.report_dir / 'report.json'}")
        log(f"FFmpeg: {self.ffmpeg}")
        log(f"FFprobe: {self.ffprobe}")

        if self.args.use_report:
            video_info = ffprobe_video(self.ffprobe, self.input_path)
            report_path = Path(self.args.use_report).expanduser().resolve()
            timeline_path = report_path.with_name("timeline.csv")
            segments, expanded_by_id = load_segments_from_report(report_path, video_info.width, video_info.height)
            log(f"Loaded report: {report_path}")
            log(f"Loaded {len(segments)} timeline segments")
        else:
            video_info, detections, segments, expanded_by_id = self.scan(cv2)
            report_path, timeline_path = write_reports(
                self.report_dir,
                self.input_path,
                self.output_path,
                self.args,
                video_info,
                detections,
                segments,
                expanded_by_id,
            )
            log(f"Wrote report: {report_path}")
            log(f"Wrote timeline: {timeline_path}")

        if self.args.scan_only:
            log("Scan-only mode finished; no output video was rendered.")
            return

        self.redact(cv2, video_info, segments, expanded_by_id)
        log(f"Done: {self.output_path}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Automatically redact QR codes, URLs, contacts, tokens, wallets, and other sensitive regions in local videos.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("input", help="Input MP4/MKV video path")
    parser.add_argument("--platform", default="douyin", choices=["douyin", "wechat", "xiaohongshu", "generic"])
    parser.add_argument("--mode", default="mosaic", choices=["mosaic", "blur", "black"])
    parser.add_argument("--output", help="Output MP4 path. Defaults to <input>_<platform>_safe.mp4")
    parser.add_argument("--report-dir", help="Directory for report.json and timeline.csv. Defaults to the output directory")
    parser.add_argument("--use-report", help="Use an existing report.json timeline and skip OCR/QR scanning")
    parser.add_argument("--overwrite", action="store_true", help="Replace an existing output file")
    parser.add_argument("--scan-only", action="store_true", help="Only scan and write reports; do not render output video")
    parser.add_argument("--scan-interval", type=float, default=DEFAULT_SCAN_INTERVAL_SECONDS, help="Seconds between sampled scan frames")
    parser.add_argument("--time-padding", type=float, default=DEFAULT_TIME_PADDING_SECONDS, help="Extra time around each detection")
    parser.add_argument("--expand-ratio", type=float, default=DEFAULT_EXPAND_RATIO, help="Bounding-box expansion ratio before redaction")
    parser.add_argument("--mosaic-block", type=int, default=18, help="Mosaic block size in pixels")
    parser.add_argument("--ocr-backend", default="auto", choices=["auto", "paddle", "easyocr", "none"])
    parser.add_argument("--ocr-langs", default="ch_sim,en", help="OCR language list, comma-separated")
    parser.add_argument("--ocr-gpu", action="store_true", help="Allow EasyOCR to use GPU")
    parser.add_argument("--ocr-min-confidence", type=float, default=0.25)
    parser.add_argument("--no-mask-suspicious-text", dest="mask_suspicious_text", action="store_false")
    parser.set_defaults(mask_suspicious_text=True)
    parser.add_argument("--qr-backend", default="auto", choices=["auto", "opencv", "pyzbar", "none"])
    parser.add_argument("--ffmpeg", help="Path to ffmpeg binary")
    parser.add_argument("--ffprobe", help="Path to ffprobe binary")
    parser.add_argument("--crf", type=int, default=18, help="Final H.264 quality. Lower is higher quality")
    parser.add_argument("--preset", default="medium", help="libx264 preset for final MP4")
    parser.add_argument("--keep-temp", action="store_true", help="Keep temporary muted video files")
    parser.add_argument(
        "--report-raw-text",
        action="store_true",
        help="Include exact OCR/QR contents in report.json and timeline.csv. Off by default to avoid leaking secrets.",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {VERSION}")
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.scan_interval <= 0:
        parser.error("--scan-interval must be greater than 0")
    if args.time_padding < 0:
        parser.error("--time-padding cannot be negative")
    if args.expand_ratio < 0:
        parser.error("--expand-ratio cannot be negative")
    if args.crf < 0 or args.crf > 51:
        parser.error("--crf must be between 0 and 51")

    try:
        VideoPrivacyGuard(args).run()
        return 0
    except KeyboardInterrupt:
        print("Interrupted", file=sys.stderr)
        return 130
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
