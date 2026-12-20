#!/usr/bin/env python3
"""Restricted stateless UnityFS Texture2D/Sprite decode + 3-tier artwork encoder."""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import io
import json
import os
from pathlib import Path
import platform
import socket
import sys
from typing import Any, MutableMapping

from PIL import Image, features
import UnityPy
from UnityPy.enums import TextureFormat

SAFE_ENV_KEYS: frozenset[str] = frozenset(
    {
        "PATH",
        "HOME",
        "TMPDIR",
        "TEMP",
        "TMP",
        "LANG",
        "LC_ALL",
        "SYSTEMROOT",
    }
)

MAX_IMAGE_PIXELS: int = 67_108_864  # 8192 x 8192 hard cap

EXPECTED_VERSIONS: dict[str, str] = {
    "unitypy": "1.25.3",
    "texture2ddecoder": "1.0.6",
    "pillow": "12.3.0",
}

PREVIEW_MAX_EDGE = 256
LARGE_MAX_EDGE = 1024


class AdapterJobError(Exception):
    """Structured per-job failure with a contract-defined errorCode."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _blocked_network(*_args: Any, **_kwargs: Any) -> Any:
    raise RuntimeError("network disabled in tex-adapter")


def scrub_environment(env: MutableMapping[str, str] | None = None) -> None:
    """Remove all environment variables outside the safe allowlist."""
    target = os.environ if env is None else env
    for key in list(target.keys()):
        if key not in SAFE_ENV_KEYS:
            del target[key]


def disable_networking() -> None:
    """Disable outbound TCP/socket connections inside the adapter process."""
    socket.create_connection = _blocked_network  # type: ignore[assignment]
    socket.socket.connect = _blocked_network  # type: ignore[method-assign]
    socket.socket.connect_ex = _blocked_network  # type: ignore[method-assign]


def harden_process() -> None:
    """Apply startup sandboxing: scrub env, block sockets, cap decoded pixels."""
    scrub_environment()
    disable_networking()
    Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS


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


def collect_and_verify_encoder_info() -> dict[str, Any]:
    """Collect ArtworkEncoderMeta and verify all controlled library versions."""
    libwebp_ver = features.version_module("webp")
    if not libwebp_ver:
        raise RuntimeError("Pillow built without WebP support")

    info: dict[str, Any] = {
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
                "maxEdge": PREVIEW_MAX_EDGE,
                "format": "webp",
                "quality": 85,
                "method": 4,
                "alphaQuality": 100,
            },
            "large": {
                "maxEdge": LARGE_MAX_EDGE,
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

    mismatches = [
        f"{k}: got {info[k]!r}, expected {expected!r}"
        for k, expected in EXPECTED_VERSIONS.items()
        if info[k] != expected
    ]
    if mismatches:
        raise RuntimeError("Controlled version mismatch: " + "; ".join(mismatches))

    return info


def _pptr_path_id(pptr: Any) -> int:
    if pptr is None:
        return 0
    pid = getattr(pptr, "path_id", None)
    if pid is None:
        pid = getattr(pptr, "m_PathID", 0)
    try:
        return int(pid)
    except (TypeError, ValueError):
        return 0


def _pptr_file_id(pptr: Any) -> int:
    if pptr is None:
        return 0
    fid = getattr(pptr, "file_id", None)
    if fid is None:
        fid = getattr(pptr, "m_FileID", 0)
    try:
        return int(fid)
    except (TypeError, ValueError):
        return 0


def _object_type_name(obj: Any) -> str:
    obj_type = getattr(obj, "type", None)
    if obj_type is None:
        return ""
    name = getattr(obj_type, "name", None)
    return str(name) if name is not None else str(obj_type)


def _normalize_asset_path(raw: str) -> str:
    return raw.replace("\\", "/").strip().lower()


def _safe_name_lower(obj: Any) -> str:
    val = getattr(obj, "m_Name", None)
    return str(val).strip().lower() if val else ""


def _format_texture_format(raw_fmt: Any) -> str:
    if isinstance(raw_fmt, TextureFormat):
        return raw_fmt.name
    if isinstance(raw_fmt, int):
        try:
            return TextureFormat(raw_fmt).name
        except ValueError:
            return f"Format_{raw_fmt}"
    if isinstance(raw_fmt, str) and raw_fmt:
        return raw_fmt
    return "Unknown"


def collect_externals(env: Any) -> list[str]:
    """Recursively collect any external file references across env.files."""
    found: list[str] = []
    visited: set[int] = set()

    def walk(item: Any) -> None:
        if item is None or id(item) in visited:
            return
        visited.add(id(item))

        exts = getattr(item, "externals", None)
        if exts:
            for ext in exts:
                path_val = getattr(ext, "path", None)
                found.append(str(path_val) if path_val else str(ext))

        nested = getattr(item, "files", None)
        if isinstance(nested, dict):
            for child in nested.values():
                walk(child)

    files = getattr(env, "files", None)
    if isinstance(files, dict):
        for entry in files.values():
            walk(entry)
    return found


def _iter_container_entries(bundle: Any) -> list[tuple[str, Any]]:
    raw = getattr(bundle, "m_Container", None)
    if not raw:
        return []
    if isinstance(raw, dict):
        return [(str(k), v) for k, v in raw.items()]
    entries: list[tuple[str, Any]] = []
    for item in raw:
        if isinstance(item, (tuple, list)) and len(item) == 2:
            entries.append((str(item[0]), item[1]))
    return entries


def _validate_sprite_flags(sprite: Any) -> None:
    """Reject sprite atlases and split-alpha sprites before texture dereference."""
    atlas_pptr = getattr(sprite, "m_SpriteAtlas", None)
    if _pptr_path_id(atlas_pptr) != 0 or _pptr_file_id(atlas_pptr) != 0:
        raise AdapterJobError("sprite_atlas", "Sprite references a non-null m_SpriteAtlas")

    rd = getattr(sprite, "m_RD", None)
    if rd is None:
        return

    alpha_pptr = getattr(rd, "alphaTexture", None)
    if _pptr_path_id(alpha_pptr) != 0 or _pptr_file_id(alpha_pptr) != 0:
        raise AdapterJobError("split_alpha", "Sprite uses split m_RD.alphaTexture")


def _validate_sprite_against_texture(sprite: Any, texture: Any) -> None:
    """Reject sprite atlases, split-alpha sprites, and logical m_Rect sub-crops.

    Note: Unity tight-mesh standalone sprites (m_SpriteAtlas == 0, exclusive 1:1
    Texture2D, full-canvas m_Rect == Texture2D dimensions) legitimately have a
    smaller m_RD.textureRect representing the non-transparent pixel bounding box.
    We therefore validate m_Rect (the sprite canvas) rather than tight-mesh
    m_RD.textureRect, and separately reject any Texture2D shared by >= 2 Sprites.
    """
    _validate_sprite_flags(sprite)

    rect = getattr(sprite, "m_Rect", None)
    if rect is not None:
        tex_w = float(getattr(texture, "m_Width", 0))
        tex_h = float(getattr(texture, "m_Height", 0))
        rx = float(getattr(rect, "x", 0.0))
        ry = float(getattr(rect, "y", 0.0))
        rw = float(getattr(rect, "width", 0.0))
        rh = float(getattr(rect, "height", 0.0))
        if (
            abs(rx) > 1.0
            or abs(ry) > 1.0
            or abs(rw - tex_w) > 2.0
            or abs(rh - tex_h) > 2.0
        ):
            raise AdapterJobError(
                "sprite_atlas",
                f"Sprite m_Rect ({rx}, {ry}, {rw}x{rh}) is sub-cropped relative to Texture2D ({tex_w}x{tex_h})",
            )


def _resolve_texture_from_sprite(
    sprite: Any,
    textures_by_id: dict[int, Any],
    fallback_textures: list[tuple[int, Any]],
) -> tuple[int, Any]:
    _validate_sprite_flags(sprite)
    rd = getattr(sprite, "m_RD", None)
    tex_pptr = getattr(rd, "texture", None) if rd is not None else None
    tex_fid = _pptr_file_id(tex_pptr)
    if tex_fid != 0:
        raise AdapterJobError("external_dependency", "Sprite m_RD.texture references an external file")

    tex_pid = _pptr_path_id(tex_pptr)
    if tex_pid != 0:
        if tex_pid in textures_by_id:
            return tex_pid, textures_by_id[tex_pid]
        raise AdapterJobError("asset_not_found", f"Sprite texture path_id {tex_pid} not found in bundle")

    if len(fallback_textures) == 1:
        return fallback_textures[0]
    raise AdapterJobError("asset_not_found", "Sprite does not resolve to a unique Texture2D")


def select_target_assets(env: Any, asset_path: str) -> tuple[Any, Any | None]:
    """Strictly select the target (Texture2D, optional Sprite) from a loaded UnityPy env."""
    externals = collect_externals(env)
    if externals:
        sample = ", ".join(externals[:5])
        raise AdapterJobError("external_dependency", f"Bundle declares external dependencies: {sample}")

    container_map: dict[str, list[int]] = {}
    pid_to_containers: dict[int, set[str]] = {}
    textures_by_id: dict[int, Any] = {}
    sprites_by_id: dict[int, Any] = {}

    for obj in getattr(env, "objects", []):
        tname = _object_type_name(obj)
        if tname not in ("AssetBundle", "Texture2D", "Sprite"):
            continue
        parsed = obj.read()
        pid = int(getattr(obj, "path_id", 0))
        if tname == "AssetBundle":
            for raw_path, asset_info in _iter_container_entries(parsed):
                norm_path = _normalize_asset_path(raw_path)
                asset_pptr = getattr(asset_info, "asset", asset_info)
                if _pptr_file_id(asset_pptr) != 0:
                    raise AdapterJobError(
                        "external_dependency",
                        f"AssetBundle container entry {raw_path!r} references external file",
                    )
                asset_pid = _pptr_path_id(asset_pptr)
                if asset_pid != 0:
                    container_map.setdefault(norm_path, []).append(asset_pid)
                    pid_to_containers.setdefault(asset_pid, set()).add(norm_path)
        elif tname == "Texture2D":
            textures_by_id[pid] = parsed
        elif tname == "Sprite":
            sprites_by_id[pid] = parsed

    if not textures_by_id:
        raise AdapterJobError("asset_not_found", "Bundle contains no Texture2D objects")

    target_path = _normalize_asset_path(asset_path)
    target_stem = Path(target_path).stem.lower()

    selected_texture: Any | None = None
    selected_tex_pid: int | None = None
    selected_sprite: Any | None = None

    # 1. Exact container path match
    matched_pids = container_map.get(target_path, [])
    if matched_pids:
        matched_sprites = [(pid, sprites_by_id[pid]) for pid in matched_pids if pid in sprites_by_id]
        matched_textures = [(pid, textures_by_id[pid]) for pid in matched_pids if pid in textures_by_id]

        if len(matched_sprites) > 1:
            raise AdapterJobError(
                "sprite_atlas",
                f"Container path {asset_path!r} resolves to {len(matched_sprites)} sprites",
            )
        if len(matched_sprites) == 1:
            selected_sprite = matched_sprites[0][1]
            selected_tex_pid, selected_texture = _resolve_texture_from_sprite(
                selected_sprite, textures_by_id, matched_textures
            )
        elif len(matched_textures) == 1:
            selected_tex_pid, selected_texture = matched_textures[0]
        elif len(matched_textures) > 1:
            raise AdapterJobError(
                "asset_not_found",
                f"Container path {asset_path!r} ambiguously matches {len(matched_textures)} textures",
            )

    # 2. Exact Sprite.m_Name or Texture2D.m_Name stem match
    if selected_texture is None:
        name_sprites = [
            (pid, spr) for pid, spr in sprites_by_id.items() if _safe_name_lower(spr) == target_stem
        ]
        name_textures = [
            (pid, tex) for pid, tex in textures_by_id.items() if _safe_name_lower(tex) == target_stem
        ]

        if len(name_sprites) > 1:
            raise AdapterJobError(
                "asset_not_found",
                f"Multiple Sprite objects match stem {target_stem!r}",
            )
        if len(name_sprites) == 1:
            selected_sprite = name_sprites[0][1]
            selected_tex_pid, selected_texture = _resolve_texture_from_sprite(
                selected_sprite, textures_by_id, name_textures
            )
        elif len(name_textures) == 1:
            selected_tex_pid, selected_texture = name_textures[0]
        elif len(name_textures) > 1:
            raise AdapterJobError(
                "asset_not_found",
                f"Multiple Texture2D objects match stem {target_stem!r}",
            )

    # 3. Single-texture non-conflicting fallback ONLY when len(textures) == 1
    if selected_texture is None:
        if len(textures_by_id) > 1:
            raise AdapterJobError(
                "asset_not_found",
                f"No exact container or name match for {asset_path!r} among {len(textures_by_id)} textures",
            )
        sole_pid, sole_tex = next(iter(textures_by_id.items()))
        sole_name = _safe_name_lower(sole_tex)
        tex_containers = pid_to_containers.get(sole_pid, set())
        if tex_containers and target_path not in tex_containers:
            raise AdapterJobError(
                "asset_not_found",
                f"Sole Texture2D container path conflicts with {asset_path!r}",
            )
        if sole_name and sole_name != target_stem:
            raise AdapterJobError(
                "asset_not_found",
                f"Sole Texture2D name {sole_name!r} conflicts with expected stem {target_stem!r}",
            )
        selected_tex_pid, selected_texture = sole_pid, sole_tex

    # Reject multi-sprite sheets sharing the same Texture2D, and attach the sole referencing sprite
    if selected_tex_pid is not None:
        ref_sprites = [
            spr
            for spr in sprites_by_id.values()
            if _pptr_path_id(getattr(getattr(spr, "m_RD", None), "texture", None)) == selected_tex_pid
        ]
        if len(ref_sprites) > 1:
            raise AdapterJobError(
                "sprite_atlas",
                f"Texture2D is referenced by {len(ref_sprites)} sprites (multi-sprite sheet)",
            )
        if selected_sprite is None and len(ref_sprites) == 1:
            selected_sprite = ref_sprites[0]

    if selected_sprite is not None:
        _validate_sprite_against_texture(selected_sprite, selected_texture)

    return selected_texture, selected_sprite


def _safe_job_dir_name(job_id: str) -> str:
    return hashlib.sha256(job_id.encode("utf-8")).hexdigest()[:16]


def _resize_for_max_edge(img: Image.Image, max_edge: int) -> Image.Image:
    w, h = img.size
    longest = max(w, h)
    if longest > max_edge:
        scale = max_edge / longest
        target_w = max(1, round(w * scale))
        target_h = max(1, round(h * scale))
        out = img.resize((target_w, target_h), Image.Resampling.LANCZOS)
    else:
        out = img.copy()
    out.info.clear()
    return out


def encode_image_to_variants(
    raw_img: Image.Image,
    job_id: str,
    out_dir: str | Path,
) -> tuple[dict[str, Any], bool]:
    """Convert RGBA->RGB if opaque, encode 3 deterministic tiers, and write to out_dir."""
    w, h = raw_img.size
    if w <= 0 or h <= 0 or (w * h) > MAX_IMAGE_PIXELS:
        raise AdapterJobError("decode_error", f"Image dimensions exceed hard cap: {w}x{h}")

    rgba = raw_img.convert("RGBA")
    min_a, _max_a = rgba.getchannel("A").getextrema()
    has_alpha = bool(min_a < 255)
    work_img = rgba if has_alpha else rgba.convert("RGB")
    work_img.info.clear()

    base_dir = Path(out_dir).resolve()
    job_dir = base_dir / _safe_job_dir_name(job_id)
    if job_dir.parent != base_dir:
        raise AdapterJobError("decode_error", "Resolved job output path escaped outDir")
    job_dir.mkdir(parents=True, exist_ok=True)

    variants: dict[str, Any] = {}
    for variant_name, max_edge in (("preview", PREVIEW_MAX_EDGE), ("large", LARGE_MAX_EDGE)):
        resized = _resize_for_max_edge(work_img, max_edge)
        buf = io.BytesIO()
        resized.save(
            buf,
            format="WEBP",
            quality=85,
            method=4,
            alpha_quality=100,
            exact=False,
        )
        data = buf.getvalue()
        file_path = job_dir / f"{variant_name}.webp"
        file_path.write_bytes(data)
        variants[variant_name] = {
            "mime": "image/webp",
            "width": resized.width,
            "height": resized.height,
            "bytes": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
            "hasAlpha": has_alpha,
            "filePath": str(file_path),
        }

    orig_img = work_img.copy()
    orig_img.info.clear()
    png_buf = io.BytesIO()
    orig_img.save(png_buf, format="PNG", compress_level=6, optimize=False)
    png_data = png_buf.getvalue()
    orig_path = job_dir / "original.png"
    orig_path.write_bytes(png_data)
    variants["original"] = {
        "mime": "image/png",
        "width": orig_img.width,
        "height": orig_img.height,
        "bytes": len(png_data),
        "sha256": hashlib.sha256(png_data).hexdigest(),
        "hasAlpha": has_alpha,
        "filePath": str(orig_path),
    }

    return variants, has_alpha


def process_loaded_env(
    env: Any,
    job_id: str,
    asset_path: str,
    out_dir: str | Path,
) -> dict[str, Any]:
    """Run strict selection, decode, and 3-tier encoding on an already-loaded UnityPy env."""
    try:
        texture, _sprite = select_target_assets(env, asset_path)
        tex_w = int(getattr(texture, "m_Width", 0))
        tex_h = int(getattr(texture, "m_Height", 0))
        if tex_w <= 0 or tex_h <= 0 or (tex_w * tex_h) > MAX_IMAGE_PIXELS:
            raise AdapterJobError(
                "decode_error",
                f"Texture2D dimensions out of bounds: {tex_w}x{tex_h}",
            )

        decoded = texture.image
        if decoded is None:
            raise AdapterJobError("decode_error", "Texture2D.image returned None")

        variants, has_alpha = encode_image_to_variants(decoded, job_id, out_dir)
        tex_format = _format_texture_format(getattr(texture, "m_TextureFormat", None))

        return {
            "id": job_id,
            "ok": True,
            "source": {
                "width": decoded.width,
                "height": decoded.height,
                "hasAlpha": has_alpha,
                "textureFormat": tex_format,
            },
            "variants": variants,
        }
    except AdapterJobError as err:
        return {
            "id": job_id,
            "ok": False,
            "errorCode": err.code,
            "error": err.message,
        }
    except Exception as exc:  # noqa: BLE001
        return {
            "id": job_id,
            "ok": False,
            "errorCode": "decode_error",
            "error": f"{type(exc).__name__}: {exc}",
        }


def run_job(job: dict[str, Any], out_dir: str | Path) -> dict[str, Any]:
    """Load a UnityFS file and execute one artwork decode/encode job."""
    job_id = str(job["id"])
    unityfs_path = str(job["unityfsPath"])
    asset_path = str(job["assetPath"])

    if not os.path.isfile(unityfs_path):
        return {
            "id": job_id,
            "ok": False,
            "errorCode": "decode_error",
            "error": f"UnityFS file not found: {unityfs_path}",
        }

    try:
        env = UnityPy.load(unityfs_path)
    except Exception as exc:  # noqa: BLE001
        return {
            "id": job_id,
            "ok": False,
            "errorCode": "decode_error",
            "error": f"Failed to load UnityFS: {type(exc).__name__}: {exc}",
        }

    return process_loaded_env(env, job_id, asset_path, out_dir)


def run_batch(jobs: list[dict[str, Any]], out_dir: str | Path) -> dict[str, Any]:
    """Validate controlled encoder versions and process all jobs in order."""
    encoder = collect_and_verify_encoder_info()
    Path(out_dir).mkdir(parents=True, exist_ok=True)
    results = [run_job(job, out_dir) for job in jobs]
    return {"encoder": encoder, "results": results}


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Restricted UnityFS Texture2D decoder and 3-tier artwork encoder"
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--info", action="store_true", help="Print controlled encoder metadata")
    mode.add_argument("--batch", metavar="REQUEST_JSON", help="Run a batch JSON request")
    mode.add_argument("--single", action="store_true", help="Run a single decode/encode job")

    parser.add_argument("--unityfs", help="Path to UnityFS file (with --single)")
    parser.add_argument("--asset-path", dest="asset_path", help="Target Unity assetPath (with --single)")
    parser.add_argument("--out-dir", dest="out_dir", help="Output directory (with --single)")
    parser.add_argument("--id", dest="job_id", help="Artwork job ID (with --single)")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    harden_process()
    args = _parse_args(argv)

    try:
        if args.info:
            encoder = collect_and_verify_encoder_info()
            sys.stdout.write(json.dumps({"encoder": encoder}) + "\n")
            return 0

        if args.batch:
            payload = json.loads(Path(args.batch).read_text(encoding="utf-8"))
            out_dir = payload["outDir"]
            jobs = payload["jobs"]
            if not isinstance(out_dir, str) or not isinstance(jobs, list):
                raise ValueError("Batch request requires string outDir and list jobs")
            response = run_batch(jobs, out_dir)
            sys.stdout.write(json.dumps(response) + "\n")
            return 0

        if args.single:
            missing = [
                flag
                for flag, val in (
                    ("--unityfs", args.unityfs),
                    ("--asset-path", args.asset_path),
                    ("--out-dir", args.out_dir),
                    ("--id", args.job_id),
                )
                if not val
            ]
            if missing:
                raise ValueError(f"--single requires: {', '.join(missing)}")
            response = run_batch(
                [
                    {
                        "id": args.job_id,
                        "unityfsPath": args.unityfs,
                        "assetPath": args.asset_path,
                    }
                ],
                args.out_dir,
            )
            sys.stdout.write(json.dumps(response) + "\n")
            return 0
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f"tex-adapter error: {exc}\n")
        return 1

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
