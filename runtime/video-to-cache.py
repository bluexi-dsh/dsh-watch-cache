#!/usr/bin/env python
r"""Convert one movie into watch-cache frames + a time/subtitle axis (v0).

Run with the watch-along Python environment, which already has OpenCV + NumPy:
  D:\蓝汐的小窝\dsh-watch-along-0.1.0-main\venv\Scripts\python.exe video-to-cache.py ...

The output is a stream directory accepted by watch-cache.mjs batch/status:
  manifest.jsonl   one sampled frame per line, with filmMs and wall-clock alias
  subtitles.jsonl  optional SRT / JSONL captions on the same axis
  info.json        movie facts and sampling settings

The converter does NOT send any images to the model.  It only builds the cache.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from datetime import datetime
from pathlib import Path

try:
    import cv2
    import numpy as np
except Exception as exc:  # pragma: no cover - depends on the chosen interpreter
    raise SystemExit("video-to-cache needs OpenCV and numpy (use the watch-along venv Python): %s" % exc)


def parse_args() -> argparse.Namespace:
    here = Path(__file__).resolve()
    parser = argparse.ArgumentParser(description="Convert a movie into watch-cache frames and time axis")
    parser.add_argument("--video", required=True, help="input movie file")
    parser.add_argument("--stream", required=True, help="new stream name under watch-cache/")
    parser.add_argument("--cache-root", default=str(here.parents[2] / "watch-cache"), help="watch-cache root")
    parser.add_argument("--fps", type=float, default=1.0, help="sampled frames per second (default 1)")
    parser.add_argument("--width", type=int, default=640, help="maximum stored frame width (default 640)")
    parser.add_argument("--quality", type=int, default=72, help="JPEG quality 30..95 (default 72)")
    parser.add_argument("--start", type=float, default=0.0, help="film-time start in seconds")
    parser.add_argument("--end", type=float, default=0.0, help="film-time end in seconds; 0 = to the end")
    parser.add_argument("--subtitles", default="", help="optional .srt or .jsonl captions (startMs/endMs/text)")
    parser.add_argument("--scene-cut", type=float, default=40.0, help="mean-gray-difference threshold for sceneCut flag")
    return parser.parse_args()


def clock(ms: int) -> str:
    ms = max(0, int(round(ms)))
    return "%02d:%02d:%02d.%03d" % (ms // 3600000, ms // 60000 % 60, ms // 1000 % 60, ms % 1000)


def read_text_auto(path: Path) -> str:
    raw = path.read_bytes()
    for enc in ("utf-8-sig", "utf-16", "gb18030", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeError:
            pass
    return raw.decode("utf-8", "replace")


def srt_time(value: str) -> int:
    m = re.match(r"\s*(\d+):(\d+):(\d+)[,.](\d+)\s*$", value)
    if not m:
        raise ValueError("bad SRT time: " + value)
    h, mi, s, frac = m.groups()
    return ((int(h) * 60 + int(mi)) * 60 + int(s)) * 1000 + int(frac[:3].ljust(3, "0"))


def load_subtitles(path: Path) -> list[dict]:
    if not path:
        return []
    suffix = path.suffix.lower()
    if suffix == ".jsonl":
        out = []
        for line in read_text_auto(path).splitlines():
            if not line.strip():
                continue
            obj = json.loads(line)
            if "startMs" in obj and "endMs" in obj and "text" in obj:
                out.append({"startMs": int(obj["startMs"]), "endMs": int(obj["endMs"]), "text": str(obj["text"]).strip()})
        return sorted(out, key=lambda x: x["startMs"])
    if suffix != ".srt":
        raise ValueError("captions must be .srt or .jsonl: " + str(path))
    blocks = re.split(r"\r?\n\r?\n+", read_text_auto(path).strip())
    out = []
    for block in blocks:
        lines = [x.strip() for x in block.splitlines() if x.strip()]
        timing_idx = next((i for i, x in enumerate(lines) if "-->" in x), -1)
        if timing_idx < 0:
            continue
        left, right = [x.strip().split(" ")[0] for x in lines[timing_idx].split("-->", 1)]
        text = " ".join(lines[timing_idx + 1:]).strip()
        if text:
            out.append({"startMs": srt_time(left), "endMs": srt_time(right), "text": text})
    return sorted(out, key=lambda x: x["startMs"])


def main() -> int:
    args = parse_args()
    video = Path(args.video).resolve()
    if not video.is_file():
        raise SystemExit("video not found: " + str(video))
    if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", args.stream):
        raise SystemExit("--stream must be letters, digits, dot, dash, underscore (max 64)")
    if not (0 < args.fps <= 30):
        raise SystemExit("--fps must be in (0, 30]")
    if not (1 <= args.width <= 3840):
        raise SystemExit("--width must be in [1, 3840]")
    if not (30 <= args.quality <= 95):
        raise SystemExit("--quality must be in [30, 95]")
    root = Path(args.cache_root).resolve()
    stream = root / args.stream
    if stream.exists() and any(stream.iterdir()):
        raise SystemExit("stream directory already exists and is not empty: " + str(stream))
    frames_dir = stream / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)

    capture = cv2.VideoCapture(str(video))
    if not capture.isOpened():
        raise SystemExit("OpenCV could not open the video: " + str(video))
    src_fps = capture.get(cv2.CAP_PROP_FPS)
    frame_count = int(capture.get(cv2.CAP_PROP_FRAME_COUNT))
    if not (src_fps and src_fps > 0):
        src_fps = 25.0
    duration_ms = int(round(frame_count / src_fps * 1000)) if frame_count > 0 else 0
    start_ms = max(0, int(round(args.start * 1000)))
    end_ms = int(round(args.end * 1000)) if args.end > 0 else (duration_ms if duration_ms > 0 else 10 ** 12)
    interval_ms = 1000.0 / args.fps
    next_ms = float(start_ms)

    # Clip times read naturally as time-of-day on the axis; base is local midnight today.
    now = datetime.now().astimezone()
    base_ms = int(round(now.replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000))
    captions = load_subtitles(Path(args.subtitles).resolve()) if args.subtitles else []

    manifest_path = stream / "manifest.jsonl"
    subtitles_path = stream / "subtitles.jsonl"
    with subtitles_path.open("w", encoding="utf-8", newline="\n") as fh:
        for cap in captions:
            ts = base_ms + cap["startMs"]
            fh.write(json.dumps({"ts": ts, "local": datetime.fromtimestamp(ts / 1000).astimezone().isoformat(timespec="milliseconds"),
                                 "text": cap["text"], "filmStartMs": cap["startMs"], "filmEndMs": cap["endMs"]}, ensure_ascii=False) + "\n")

    written = 0
    prev_gray = None
    prev_hist = None
    frame_i = 0
    seeked = False
    if start_ms > 0:
        # OpenCV can seek H.264/MP4 directly to the requested point in well
        # under a second; previously we decoded from the beginning just to
        # skip to a later clip, which made sampling far into a film expensive.
        seeked = bool(capture.set(cv2.CAP_PROP_POS_MSEC, start_ms))
    max_width = args.width
    with manifest_path.open("w", encoding="utf-8", newline="\n") as mf:
        while True:
            ok, frame = capture.read()
            if not ok:
                break
            if seeked:
                pos_ms = float(capture.get(cv2.CAP_PROP_POS_MSEC))
            else:
                pos_ms = frame_i / src_fps * 1000.0
                frame_i += 1
            if pos_ms + 0.5 < start_ms:
                continue
            if pos_ms >= end_ms:
                break
            if pos_ms + 0.5 < next_ms:
                continue
            # Sample the frame nearest the requested instant; then advance by exactly one sampling interval.
            movie_ms = int(round(pos_ms))
            h, w = frame.shape[:2]
            if w > max_width:
                out = cv2.resize(frame, (max_width, max(1, int(round(h * max_width / w)))), interpolation=cv2.INTER_AREA)
            else:
                out = frame
            gray = cv2.cvtColor(cv2.resize(out, (64, 36), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
            change = None if prev_gray is None else float(np.mean(np.abs(gray.astype(np.int16) - prev_gray.astype(np.int16))))
            prev_gray = gray
            rgb_small = cv2.cvtColor(cv2.resize(out, (64, 36), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2RGB)
            q = (rgb_small.astype(np.int32) // 32)
            hist = np.bincount((q[:, :, 0] * 64 + q[:, :, 1] * 8 + q[:, :, 2]).ravel(), minlength=512).astype(np.float64)
            hist /= max(1.0, hist.sum())
            hist_change = None if prev_hist is None else float(0.5 * np.abs(hist - prev_hist).sum())
            prev_hist = hist
            okjpg, encoded = cv2.imencode(".jpg", out, [cv2.IMWRITE_JPEG_QUALITY, int(args.quality)])
            if not okjpg:
                raise SystemExit("JPEG encode failed at frame %d" % frame_i)
            data = encoded.tobytes()
            seq = written + 1
            fid = "f%06d" % seq
            rel = "frames/%s.jpg" % fid
            (stream / rel).write_bytes(data)
            ts = base_ms + movie_ms
            entry = {
                "id": fid, "seq": seq, "ts": ts,
                "local": datetime.fromtimestamp(ts / 1000).astimezone().isoformat(timespec="milliseconds"),
                "file": rel, "source": video.name, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
                "filmMs": movie_ms, "filmClock": clock(movie_ms), "width": int(out.shape[1]), "height": int(out.shape[0]),
                "change": None if change is None else round(change, 3),
                "histChange": None if hist_change is None else round(hist_change, 4),
                "sceneCut": bool(change is not None and change >= args.scene_cut),
            }
            mf.write(json.dumps(entry, ensure_ascii=False) + "\n")
            written += 1
            next_ms += interval_ms
    capture.release()
    info = {
        "schema": "watch-cache.movie/v0", "video": str(video), "stream": args.stream,
        "durationMs": duration_ms, "sourceFps": round(src_fps, 3), "sampleFps": args.fps,
        "rangeStartMs": start_ms, "rangeEndMs": None if end_ms == 10 ** 12 else end_ms,
        "seeked": seeked,
        "frames": written, "storedWidthMax": args.width, "jpegQuality": args.quality,
        "axisBaseLocal": datetime.fromtimestamp(base_ms / 1000).astimezone().isoformat(),
        "subtitles": len(captions), "subtitleSource": str(Path(args.subtitles).resolve()) if args.subtitles else None,
    }
    (stream / "info.json").write_text(json.dumps(info, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(info, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
