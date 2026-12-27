#!/usr/bin/env python
r"""Screen-capture worker for watch-cache (Windows, Pillow + NumPy).

Adapted from the capture/JPEG-compression idea in dsh-fish-buddy's frames.py,
but this worker writes timestamped frames straight into watch-cache instead of
posting images into a conversation.  Stop it by creating <stream>/stop.flag,
by passing --duration, or with Ctrl+C.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import re
import time
from datetime import datetime
from pathlib import Path

try:
    import numpy as np
    from PIL import Image, ImageGrab
except Exception as exc:  # pragma: no cover
    raise SystemExit("screen_capture needs Pillow and numpy: %s" % exc)


def atomic_text(path: Path, value: str) -> None:
    tmp = path.with_name(path.name + ".tmp-%d" % os.getpid())
    tmp.write_text(value, encoding="utf-8")
    os.replace(tmp, path)


def local_iso(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000).astimezone().isoformat(timespec="milliseconds")


def parse_args() -> argparse.Namespace:
    here = Path(__file__).resolve()
    p = argparse.ArgumentParser(description="Timestamped live screen capture into watch-cache")
    p.add_argument("--stream", required=True)
    p.add_argument("--cache-root", default=str(here.parents[2] / "watch-cache"))
    p.add_argument("--fps", type=float, default=2.0)
    p.add_argument("--width", type=int, default=640)
    p.add_argument("--quality", type=int, default=72)
    p.add_argument("--region", default="", help="optional x,y,width,height screen region; default whole screen")
    p.add_argument("--duration", type=float, default=0.0, help="stop after N seconds; 0 = until stopped")
    return p.parse_args()


def main() -> int:
    args = parse_args()
    if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", args.stream):
        raise SystemExit("--stream must be letters, digits, dot, dash, underscore (max 64)")
    if not (0 < args.fps <= 6):
        raise SystemExit("--fps must be in (0, 6] for screen capture")
    if not (160 <= args.width <= 1920):
        raise SystemExit("--width must be in [160, 1920]")
    if not (30 <= args.quality <= 95):
        raise SystemExit("--quality must be in [30, 95]")
    region = None
    if args.region.strip():
        vals = [int(x.strip()) for x in args.region.split(",")]
        if len(vals) != 4 or vals[2] < 8 or vals[3] < 8:
            raise SystemExit("--region must be x,y,width,height (width/height >= 8)")
        region = vals
    root = Path(args.cache_root).resolve()
    stream = root / args.stream
    frames_dir = stream / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)
    status_path = stream / "status.json"
    stop_path = stream / "stop.flag"
    if stop_path.exists():
        try:
            stop_path.unlink()
        except OSError:
            pass
    manifest_path = stream / "manifest.jsonl"
    existing = []
    if manifest_path.exists():
        for line in manifest_path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                try:
                    existing.append(json.loads(line))
                except json.JSONDecodeError:
                    pass
    next_seq = max([int(x.get("seq", 0) or 0) for x in existing] + [0]) + 1
    total_before = len(existing)
    captured = 0
    prev_gray = None
    prev_hist = None
    started = time.time()
    status = {
        "schema": "watch-cache.capture/v0", "pid": os.getpid(), "stream": args.stream,
        "phase": "starting", "fps": args.fps, "width": args.width, "quality": args.quality,
        "region": region, "duration": args.duration or None,
        "startedAt": datetime.fromtimestamp(started).astimezone().isoformat(timespec="seconds"),
        "captured": 0, "totalFrames": total_before, "lastTs": None, "lastFile": None,
        "lastChange": None, "stopRequested": False, "stoppedAt": None, "error": None,
    }
    atomic_text(status_path, json.dumps(status, ensure_ascii=False, indent=2) + "\n")
    interval = 1.0 / args.fps
    next_target = time.monotonic()
    reason = "duration" if args.duration > 0 else "stopped"
    try:
        with manifest_path.open("a", encoding="utf-8", newline="\n") as mf:
            while True:
                now = time.monotonic()
                if stop_path.exists():
                    reason = "stop.flag"
                    break
                if args.duration > 0 and time.time() - started >= args.duration:
                    reason = "duration"
                    break
                wait = next_target - now
                if wait > 0:
                    time.sleep(min(wait, 0.05))
                    continue
                try:
                    if region:
                        x, y, w, h = region
                        image = ImageGrab.grab(bbox=(x, y, x + w, y + h), all_screens=True).convert("RGB")
                    else:
                        # Primary monitor only.  Pass --region x,y,w,h to capture a
                        # selected monitor/window area (negative x works for a
                        # secondary monitor placed to the left).
                        image = ImageGrab.grab(all_screens=False).convert("RGB")
                except Exception as exc:
                    status["lastCaptureError"] = str(exc)[:300]
                    next_target = time.monotonic() + interval
                    continue
                w0, h0 = image.size
                if w0 <= 0 or h0 <= 0:
                    next_target = time.monotonic() + interval
                    continue
                if w0 > args.width:
                    out = image.resize((args.width, max(1, int(round(h0 * args.width / w0)))), Image.Resampling.LANCZOS)
                else:
                    out = image
                buf = io.BytesIO()
                out.save(buf, "JPEG", quality=args.quality, optimize=False, subsampling=2)
                data = buf.getvalue()
                gray = np.asarray(out.convert("L").resize((64, 36), Image.Resampling.BILINEAR), dtype=np.int16)
                change = None if prev_gray is None else round(float(np.mean(np.abs(gray - prev_gray))), 3)
                prev_gray = gray
                rgb_small = np.asarray(out.resize((64, 36), Image.Resampling.BILINEAR), dtype=np.uint8)
                q = (rgb_small.astype(np.int32) // 32)
                hist = np.bincount((q[:, :, 0] * 64 + q[:, :, 1] * 8 + q[:, :, 2]).ravel(), minlength=512).astype(np.float64)
                hist /= max(1.0, hist.sum())
                hist_change = None if prev_hist is None else round(float(0.5 * np.abs(hist - prev_hist).sum()), 4)
                prev_hist = hist
                ts = int(time.time() * 1000)
                seq = next_seq; next_seq += 1
                fid = "f%06d" % seq
                rel = "frames/%s.jpg" % fid
                (stream / rel).write_bytes(data)
                entry = {
                    "id": fid, "seq": seq, "ts": ts, "local": local_iso(ts),
                    "file": rel, "source": "live-screen", "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
                    "width": int(out.width), "height": int(out.height),
                    "change": change, "sceneCut": bool(change is not None and change >= 40.0),
                    "histChange": hist_change,
                }
                mf.write(json.dumps(entry, ensure_ascii=False) + "\n"); mf.flush()
                captured += 1
                status.update({"phase": "running", "captured": captured, "totalFrames": total_before + captured,
                               "lastTs": ts, "lastFile": rel, "lastChange": change, "lastHistChange": hist_change})
                atomic_text(status_path, json.dumps(status, ensure_ascii=False, indent=2) + "\n")
                next_target += interval
                if time.monotonic() > next_target + interval:
                    next_target = time.monotonic() + interval
    except KeyboardInterrupt:
        reason = "keyboard"
    except Exception as exc:
        reason = "error"
        status["error"] = str(exc)[:500]
    finally:
        status["phase"] = "error" if reason == "error" else "stopped"
        status["reason"] = reason
        status["stopRequested"] = stop_path.exists()
        status["stoppedAt"] = datetime.now().astimezone().isoformat(timespec="seconds")
        atomic_text(status_path, json.dumps(status, ensure_ascii=False, indent=2) + "\n")
        if stop_path.exists():
            try:
                stop_path.unlink()
            except OSError:
                pass
    return 1 if reason == "error" else 0


if __name__ == "__main__":
    raise SystemExit(main())
