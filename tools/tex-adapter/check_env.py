#!/usr/bin/env python3
"""Emit controlled encoder environment metadata and verify deterministic encoding."""

from __future__ import annotations

import hashlib
import importlib.metadata
import io
import json
import platform
import sys
from PIL import Image, features

EXPECTED = {
    "unitypy": "1.25.3",
    "texture2ddecoder": "1.0.6",
    "pillow": "12.3.0",
}


def runtime_tag() -> str:
    sys_name = platform.system().lower()
    machine = platform.machine().lower()
    if machine in ("x86_64", "amd64"):
        arch = "x64"
    elif machine in ("aarch64", "arm64"):
        arch = "arm64"
    else:
        arch = machine
    return f"{sys_name}-{arch}"


def collect_encoder_info() -> dict[str, object]:
    libwebp_ver = features.version_module("webp")
    if not libwebp_ver:
        raise RuntimeError("Pillow built without WebP support")

    return {
        "adapter": "efdp-tex-adapter/1",
        "runtime": runtime_tag(),
        "unitypy": importlib.metadata.version("UnityPy"),
        "texture2ddecoder": importlib.metadata.version("texture2ddecoder"),
        "pillow": importlib.metadata.version("Pillow"),
        "libwebp": str(libwebp_ver),
        "colorSpace": "sRGB",
        "stripMetadata": True,
        "resample": "lanczos",
        "rounding": "round-half-to-even",
        "variants": {
            "preview": {
                "maxEdge": 256,
                "format": "webp",
                "quality": 85,
                "method": 4,
                "alphaQuality": 100,
            },
            "large": {
                "maxEdge": 1024,
                "format": "webp",
                "quality": 85,
                "method": 4,
                "alphaQuality": 100,
            },
            "original": {
                "maxEdge": None,
                "format": "png",
                "compressLevel": 6,
                "optimize": False,
            },
        },
    }


def make_synthetic_rgba(width: int = 320, height: int = 240) -> Image.Image:
    img = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    px = img.load()
    for y in range(height):
        for x in range(width):
            r = (x * 255) // (width - 1)
            g = (y * 255) // (height - 1)
            b = ((x + y) * 127) // (width + height - 2)
            a = 255 if (x - width // 2) ** 2 + (y - height // 2) ** 2 <= 90**2 else 128
            px[x, y] = (r, g, b, a)
    return img


def encode_variants(img: Image.Image) -> dict[str, bytes]:
    out: dict[str, bytes] = {}
    for name, max_edge in (("preview", 256), ("large", 1024)):
        w, h = img.size
        if max(w, h) > max_edge:
            scale = max_edge / max(w, h)
            resized = img.resize(
                (max(1, round(w * scale)), max(1, round(h * scale))),
                Image.Resampling.LANCZOS,
            )
        else:
            resized = img.copy()
        buf = io.BytesIO()
        resized.save(
            buf,
            format="WEBP",
            quality=85,
            method=4,
            alpha_quality=100,
            exact=False,
        )
        out[name] = buf.getvalue()

    png_buf = io.BytesIO()
    img.save(png_buf, format="PNG", compress_level=6, optimize=False)
    out["original"] = png_buf.getvalue()
    return out


def main() -> int:
    info = collect_encoder_info()
    mismatches = [
        f"{k}: got {info[k]!r}, expected {v!r}"
        for k, v in EXPECTED.items()
        if info[k] != v
    ]
    if mismatches:
        sys.stderr.write("Controlled version mismatch:\n  " + "\n  ".join(mismatches) + "\n")
        return 1

    img = make_synthetic_rgba()
    first = encode_variants(img)
    second = encode_variants(img)
    hashes: dict[str, str] = {}
    for k in ("preview", "large", "original"):
        if first[k] != second[k]:
            sys.stderr.write(f"Non-deterministic encode detected for variant {k}\n")
            return 2
        hashes[k] = hashlib.sha256(first[k]).hexdigest()

    sys.stdout.write(json.dumps({"encoder": info, "determinismCheck": hashes}, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
