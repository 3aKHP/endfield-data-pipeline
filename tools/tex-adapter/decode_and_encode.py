#!/usr/bin/env python3
"""Restricted stateless UnityFS Texture2D/Sprite decode + 3-tier artwork encoder."""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import io
import json
import math
import os
from pathlib import Path
import platform
import re
import socket
import sys
from typing import Any, MutableMapping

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


def _blocked_network(*_args: Any, **_kwargs: Any) -> Any:
    raise RuntimeError("network disabled in tex-adapter")


def scrub_environment(env: MutableMapping[str, str] | None = None) -> None:
    """Remove all environment variables outside the safe allowlist."""
    target = os.environ if env is None else env
    for key in list(target.keys()):
        if key not in SAFE_ENV_KEYS:
            del target[key]


def disable_networking() -> None:
    """Disable outbound TCP/UDP/DNS socket operations inside the adapter process."""
    socket.create_connection = _blocked_network  # type: ignore[assignment]
    socket.getaddrinfo = _blocked_network  # type: ignore[assignment]
    socket.socket.connect = _blocked_network  # type: ignore[method-assign]
    socket.socket.connect_ex = _blocked_network  # type: ignore[method-assign]
    socket.socket.sendto = _blocked_network  # type: ignore[method-assign]
    if hasattr(socket.socket, "sendmsg"):
        socket.socket.sendmsg = _blocked_network  # type: ignore[method-assign]


# Apply env scrubbing and socket blocking BEFORE importing third-party native modules.
scrub_environment()
disable_networking()

from PIL import Image, features  # noqa: E402
import UnityPy  # noqa: E402
from UnityPy.enums import TextureFormat  # noqa: E402

Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS

EXPECTED_VERSIONS: dict[str, str] = {
    "unitypy": "1.25.3",
    "texture2ddecoder": "1.0.6",
    "pillow": "12.3.0",
}

PREVIEW_MAX_EDGE = 256
LARGE_MAX_EDGE = 1024
M_RECT_TOLERANCE_PX = 0.5

ObjKey = tuple[int, int]
_DRIVE_PREFIX_RE = re.compile(r"^[a-zA-Z]:")


class AdapterJobError(Exception):
    """Structured per-job failure with a contract-defined errorCode."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def harden_process() -> None:
    """Apply idempotent sandboxing: scrub env, block sockets, cap decoded pixels."""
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


def _object_file_scope(obj: Any) -> int:
    af = getattr(obj, "assets_file", None)
    return id(af) if af is not None else 0


def _collect_container_nodes(env: Any) -> dict[str, Any]:
    """Collect validated leaf resource nodes inside the current UnityFS container."""
    nodes: dict[str, Any] = {}
    visited: set[int] = set()

    def walk(name: str, item: Any, is_root: bool) -> None:
        if item is None or id(item) in visited:
            return
        visited.add(id(item))
        nested = getattr(item, "files", None)
        if isinstance(nested, dict) and nested:
            for child_name, child in nested.items():
                walk(str(child_name), child, False)
            return
        if not is_root or not isinstance(nested, dict):
            base = name.replace("\\", "/").rsplit("/", 1)[-1].strip().lower()
            if base:
                nodes[base] = item

    files = getattr(env, "files", None)
    if isinstance(files, dict):
        for name, entry in files.items():
            walk(str(name), entry, True)
    return nodes


def _validate_stream_data(env: Any, texture: Any) -> None:
    """Reject Texture2D m_StreamData referencing external or missing sidecar resources."""
    stream_data = getattr(texture, "m_StreamData", None)
    if stream_data is None:
        return
    raw_path = getattr(stream_data, "path", None)
    if raw_path is None:
        return
    path_str = str(raw_path).strip()
    if not path_str:
        return

    norm = path_str.replace("\\", "/")
    if norm.startswith("/") or _DRIVE_PREFIX_RE.match(norm):
        raise AdapterJobError(
            "external_dependency",
            f"Texture2D m_StreamData path is an absolute host path: {path_str!r}",
        )
    segments = [seg for seg in norm.split("/") if seg]
    if any(seg == ".." for seg in segments):
        raise AdapterJobError(
            "external_dependency",
            f"Texture2D m_StreamData path contains traversal: {path_str!r}",
        )
    basename = segments[-1].lower() if segments else ""
    container_nodes = _collect_container_nodes(env)
    if not basename or basename not in container_nodes:
        raise AdapterJobError(
            "external_dependency",
            f"Texture2D m_StreamData references resource outside UnityFS container: {path_str!r}",
        )

    try:
        offset = int(getattr(stream_data, "offset", 0) or 0)
        size = int(getattr(stream_data, "size", 0) or 0)
    except (TypeError, ValueError) as exc:
        raise AdapterJobError("decode_error", f"Invalid m_StreamData offset/size: {exc}") from exc
    if offset < 0 or size < 0:
        raise AdapterJobError("decode_error", f"Negative m_StreamData range: offset={offset}, size={size}")

    node = container_nodes[basename]
    node_len = getattr(node, "Length", None)
    if isinstance(node_len, int) and offset + size > node_len:
        raise AdapterJobError(
            "decode_error",
            f"Texture2D m_StreamData range [{offset}, {offset + size}) exceeds node length {node_len}",
        )


def _validate_sprite_flags(sprite: Any) -> None:
    """Reject sprite atlases, missing m_RD, and split-alpha sprites before texture dereference."""
    atlas_pptr = getattr(sprite, "m_SpriteAtlas", None)
    if _pptr_path_id(atlas_pptr) != 0 or _pptr_file_id(atlas_pptr) != 0:
        raise AdapterJobError("sprite_atlas", "Sprite references a non-null m_SpriteAtlas")

    rd = getattr(sprite, "m_RD", None)
    if rd is None:
        raise AdapterJobError("sprite_atlas", "Sprite is missing m_RD render data")

    alpha_pptr = getattr(rd, "alphaTexture", None)
    if _pptr_path_id(alpha_pptr) != 0 or _pptr_file_id(alpha_pptr) != 0:
        raise AdapterJobError("split_alpha", "Sprite uses split m_RD.alphaTexture")


def _validate_sprite_against_texture(sprite: Any, texture: Any) -> None:
    """Reject sprite atlases, split-alpha sprites, missing m_Rect, and logical m_Rect sub-crops.

    Note: Unity tight-mesh standalone sprites (m_SpriteAtlas == 0, exclusive 1:1
    Texture2D, full-canvas m_Rect == Texture2D dimensions) legitimately have a
    smaller m_RD.textureRect representing the non-transparent pixel bounding box.
    We therefore validate m_Rect (the sprite canvas) with <= 0.5px tolerance rather
    than tight-mesh m_RD.textureRect, and separately reject any Texture2D shared
    by >= 2 Sprites.
    """
    _validate_sprite_flags(sprite)

    rect = getattr(sprite, "m_Rect", None)
    if rect is None:
        raise AdapterJobError("sprite_atlas", "Sprite is missing m_Rect")

    try:
        tex_w = float(getattr(texture, "m_Width", 0))
        tex_h = float(getattr(texture, "m_Height", 0))
        rx = float(getattr(rect, "x", 0.0))
        ry = float(getattr(rect, "y", 0.0))
        rw = float(getattr(rect, "width", 0.0))
        rh = float(getattr(rect, "height", 0.0))
    except (TypeError, ValueError) as exc:
        raise AdapterJobError("sprite_atlas", f"Sprite m_Rect has non-numeric values: {exc}") from exc
    if not all(math.isfinite(v) for v in (tex_w, tex_h, rx, ry, rw, rh)):
        raise AdapterJobError(
            "sprite_atlas",
            f"Sprite m_Rect ({rx}, {ry}, {rw}x{rh}) or Texture2D ({tex_w}x{tex_h}) contains non-finite values",
        )
    if (
        abs(rx) > M_RECT_TOLERANCE_PX
        or abs(ry) > M_RECT_TOLERANCE_PX
        or abs(rw - tex_w) > M_RECT_TOLERANCE_PX
        or abs(rh - tex_h) > M_RECT_TOLERANCE_PX
    ):
        raise AdapterJobError(
            "sprite_atlas",
            f"Sprite m_Rect ({rx}, {ry}, {rw}x{rh}) is sub-cropped relative to Texture2D ({tex_w}x{tex_h})",
        )


def _owned_by_other_container(
    key: ObjKey,
    target_path: str,
    key_to_containers: dict[ObjKey, set[str]],
) -> bool:
    owners = key_to_containers.get(key, set())
    return bool(owners) and target_path not in owners


def _resolve_texture_from_sprite(
    sprite_scope: int,
    sprite: Any,
    textures_by_key: dict[ObjKey, Any],
    fallback_textures: list[tuple[ObjKey, Any]],
) -> tuple[ObjKey, Any]:
    _validate_sprite_flags(sprite)
    rd = getattr(sprite, "m_RD", None)
    tex_pptr = getattr(rd, "texture", None) if rd is not None else None
    tex_fid = _pptr_file_id(tex_pptr)
    if tex_fid != 0:
        raise AdapterJobError("external_dependency", "Sprite m_RD.texture references an external file")

    tex_pid = _pptr_path_id(tex_pptr)
    if tex_pid != 0:
        tex_key = (sprite_scope, tex_pid)
        if tex_key in textures_by_key:
            return tex_key, textures_by_key[tex_key]
        raise AdapterJobError("asset_not_found", f"Sprite texture path_id {tex_pid} not found in serialized file")

    same_file_fallbacks = [(k, t) for k, t in fallback_textures if k[0] == sprite_scope]
    if len(same_file_fallbacks) == 1:
        return same_file_fallbacks[0]
    raise AdapterJobError("asset_not_found", "Sprite does not resolve to a unique Texture2D")


def select_target_assets(env: Any, asset_path: str) -> tuple[Any, Any | None]:
    """Strictly select the target (Texture2D, optional Sprite) from a loaded UnityPy env."""
    externals = collect_externals(env)
    if externals:
        sample = ", ".join(externals[:5])
        raise AdapterJobError("external_dependency", f"Bundle declares external dependencies: {sample}")

    container_paths: set[str] = set()
    container_map: dict[str, list[ObjKey]] = {}
    key_to_containers: dict[ObjKey, set[str]] = {}
    textures_by_key: dict[ObjKey, Any] = {}
    sprites_by_key: dict[ObjKey, Any] = {}

    for obj in getattr(env, "objects", []):
        tname = _object_type_name(obj)
        if tname not in ("AssetBundle", "Texture2D", "Sprite"):
            continue
        parsed = obj.read()
        scope = _object_file_scope(obj)
        pid = int(getattr(obj, "path_id", 0))
        obj_key: ObjKey = (scope, pid)
        if tname == "AssetBundle":
            for raw_path, asset_info in _iter_container_entries(parsed):
                norm_path = _normalize_asset_path(raw_path)
                container_paths.add(norm_path)
                asset_pptr = getattr(asset_info, "asset", asset_info)
                if _pptr_file_id(asset_pptr) != 0:
                    raise AdapterJobError(
                        "external_dependency",
                        f"AssetBundle container entry {raw_path!r} references external file",
                    )
                asset_pid = _pptr_path_id(asset_pptr)
                if asset_pid != 0:
                    target_key: ObjKey = (scope, asset_pid)
                    container_map.setdefault(norm_path, []).append(target_key)
                    key_to_containers.setdefault(target_key, set()).add(norm_path)
        elif tname == "Texture2D":
            textures_by_key[obj_key] = parsed
        elif tname == "Sprite":
            sprites_by_key[obj_key] = parsed

    if not textures_by_key:
        raise AdapterJobError("asset_not_found", "Bundle contains no Texture2D objects")

    target_path = _normalize_asset_path(asset_path)
    target_stem = Path(target_path).stem.lower()

    selected_texture: Any | None = None
    selected_tex_key: ObjKey | None = None
    selected_sprite: Any | None = None
    selected_sprite_key: ObjKey | None = None

    # 1. Exact container path match (if registered in m_Container, never fall through on mismatch)
    if target_path in container_paths:
        matched_keys = container_map.get(target_path, [])
        matched_sprites = [(k, sprites_by_key[k]) for k in matched_keys if k in sprites_by_key]
        matched_textures = [(k, textures_by_key[k]) for k in matched_keys if k in textures_by_key]

        if len(matched_sprites) > 1:
            raise AdapterJobError(
                "sprite_atlas",
                f"Container path {asset_path!r} resolves to {len(matched_sprites)} sprites",
            )
        if len(matched_sprites) == 1:
            selected_sprite_key, selected_sprite = matched_sprites[0]
            selected_tex_key, selected_texture = _resolve_texture_from_sprite(
                selected_sprite_key[0], selected_sprite, textures_by_key, matched_textures
            )
        elif len(matched_textures) == 1:
            selected_tex_key, selected_texture = matched_textures[0]
        elif len(matched_textures) > 1:
            raise AdapterJobError(
                "asset_not_found",
                f"Container path {asset_path!r} ambiguously matches {len(matched_textures)} textures",
            )
        else:
            raise AdapterJobError(
                "asset_not_found",
                f"Container path {asset_path!r} does not resolve to a Texture2D or Sprite",
            )

    # 2. Exact Sprite.m_Name or Texture2D.m_Name stem match (rejecting foreign-owned or ambiguous matches)
    if selected_texture is None:
        name_sprites = [
            (k, spr) for k, spr in sprites_by_key.items() if _safe_name_lower(spr) == target_stem
        ]
        name_textures = [
            (k, tex) for k, tex in textures_by_key.items() if _safe_name_lower(tex) == target_stem
        ]

        if len(name_sprites) > 1:
            raise AdapterJobError(
                "asset_not_found",
                f"Multiple Sprite objects match stem {target_stem!r}",
            )
        if len(name_sprites) == 1:
            cand_spr_key, cand_spr = name_sprites[0]
            if _owned_by_other_container(cand_spr_key, target_path, key_to_containers):
                raise AdapterJobError(
                    "asset_not_found",
                    f"Sprite {target_stem!r} is registered under a different container path",
                )
            cand_tex_key, cand_tex = _resolve_texture_from_sprite(
                cand_spr_key[0], cand_spr, textures_by_key, name_textures
            )
            if _owned_by_other_container(cand_tex_key, target_path, key_to_containers):
                raise AdapterJobError(
                    "asset_not_found",
                    f"Texture2D for Sprite {target_stem!r} is registered under a different container path",
                )
            selected_sprite_key, selected_sprite = cand_spr_key, cand_spr
            selected_tex_key, selected_texture = cand_tex_key, cand_tex
        elif len(name_textures) == 1:
            cand_tex_key, cand_tex = name_textures[0]
            if _owned_by_other_container(cand_tex_key, target_path, key_to_containers):
                raise AdapterJobError(
                    "asset_not_found",
                    f"Texture2D {target_stem!r} is registered under a different container path",
                )
            selected_tex_key, selected_texture = cand_tex_key, cand_tex
        elif len(name_textures) > 1:
            raise AdapterJobError(
                "asset_not_found",
                f"Multiple Texture2D objects match stem {target_stem!r}",
            )

    # 3. Single-texture non-conflicting fallback ONLY when len(textures) == 1
    if selected_texture is None:
        if len(textures_by_key) > 1:
            raise AdapterJobError(
                "asset_not_found",
                f"No exact container or name match for {asset_path!r} among {len(textures_by_key)} textures",
            )
        sole_key, sole_tex = next(iter(textures_by_key.items()))
        sole_name = _safe_name_lower(sole_tex)
        if _owned_by_other_container(sole_key, target_path, key_to_containers):
            raise AdapterJobError(
                "asset_not_found",
                f"Sole Texture2D container path conflicts with {asset_path!r}",
            )
        if sole_name and sole_name != target_stem:
            raise AdapterJobError(
                "asset_not_found",
                f"Sole Texture2D name {sole_name!r} conflicts with expected stem {target_stem!r}",
            )
        selected_tex_key, selected_texture = sole_key, sole_tex

    # Consistent foreign-ownership check after EVERY resolution branch
    if selected_sprite_key is not None and _owned_by_other_container(
        selected_sprite_key, target_path, key_to_containers
    ):
        raise AdapterJobError(
            "asset_not_found",
            f"Selected Sprite belongs to a different container path than {asset_path!r}",
        )
    if selected_tex_key is not None and _owned_by_other_container(
        selected_tex_key, target_path, key_to_containers
    ):
        raise AdapterJobError(
            "asset_not_found",
            f"Selected Texture2D belongs to a different container path than {asset_path!r}",
        )

    # Reject multi-sprite sheets sharing the same Texture2D, and attach the sole referencing sprite
    if selected_tex_key is not None:
        ref_sprites = [
            (spr_key, spr)
            for spr_key, spr in sprites_by_key.items()
            if spr_key[0] == selected_tex_key[0]
            and _pptr_file_id(getattr(getattr(spr, "m_RD", None), "texture", None)) == 0
            and _pptr_path_id(getattr(getattr(spr, "m_RD", None), "texture", None)) == selected_tex_key[1]
        ]
        if len(ref_sprites) > 1:
            raise AdapterJobError(
                "sprite_atlas",
                f"Texture2D is referenced by {len(ref_sprites)} sprites (multi-sprite sheet)",
            )
        if selected_sprite is None and len(ref_sprites) == 1:
            selected_sprite_key, selected_sprite = ref_sprites[0]
            if _owned_by_other_container(selected_sprite_key, target_path, key_to_containers):
                raise AdapterJobError(
                    "asset_not_found",
                    f"Referencing Sprite belongs to a different container path than {asset_path!r}",
                )

    if selected_sprite is not None:
        _validate_sprite_against_texture(selected_sprite, selected_texture)

    _validate_stream_data(env, selected_texture)
    return selected_texture, selected_sprite


def _safe_job_dir_name(job_id: str) -> str:
    return hashlib.sha256(job_id.encode("utf-8")).hexdigest()


def _normalize_image_alpha(img: Image.Image) -> tuple[Image.Image, bool]:
    """Strip metadata and normalize opaque RGBA to RGB, returning (image, has_alpha)."""
    if img.mode == "RGB":
        out = img.copy()
        out.info.clear()
        return out, False
    rgba = img.convert("RGBA")
    min_a, _max_a = rgba.getchannel("A").getextrema()
    if min_a < 255:
        rgba.info.clear()
        return rgba, True
    rgb = rgba.convert("RGB")
    rgb.info.clear()
    return rgb, False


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
    """Encode 3 deterministic tiers with per-variant RGBA->RGB opaque normalization."""
    w, h = raw_img.size
    if w <= 0 or h <= 0 or (w * h) > MAX_IMAGE_PIXELS:
        raise AdapterJobError("decode_error", f"Image dimensions exceed hard cap: {w}x{h}")

    work_img, source_has_alpha = _normalize_image_alpha(raw_img)

    base_dir = Path(out_dir).resolve()
    job_dir = base_dir / _safe_job_dir_name(job_id)
    if job_dir.parent != base_dir:
        raise AdapterJobError("decode_error", "Resolved job output path escaped outDir")
    job_dir.mkdir(parents=True, exist_ok=True)

    variants: dict[str, Any] = {}
    for variant_name, max_edge in (("preview", PREVIEW_MAX_EDGE), ("large", LARGE_MAX_EDGE)):
        resized_raw = _resize_for_max_edge(work_img, max_edge)
        resized, variant_has_alpha = _normalize_image_alpha(resized_raw)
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
            "hasAlpha": variant_has_alpha,
            "filePath": str(file_path),
        }

    orig_img, orig_has_alpha = _normalize_image_alpha(work_img)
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
        "hasAlpha": orig_has_alpha,
        "filePath": str(orig_path),
    }

    return variants, source_has_alpha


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
