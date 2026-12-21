import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  probeTexAdapterEncoder,
  resolveAdapterPython,
  runTexAdapterBatch,
  type TexAdapterJob,
} from "../../src/artwork/adapter.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ADAPTER_DIR = path.join(REPO_ROOT, "tools", "tex-adapter");
const ADAPTER_PYTHON = resolveAdapterPython();
const runAdapterTests = process.env.EFDP_RUN_TEX_ADAPTER_TESTS === "1";

let tempRoot = "";

beforeAll(async () => {
  if (!runAdapterTests) return;
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "efdp-adapter-test-"));
});

afterAll(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

async function runPythonSnippet(
  code: string,
  extraEnv?: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([ADAPTER_PYTHON, "-c", code], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
      PYTHONPATH: ADAPTER_DIR,
      ...extraEnv,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("resolveAdapterPython", () => {
  test("honors explicit override, env var, and platform-specific default venv path", () => {
    const prev = process.env.EFDP_TEX_ADAPTER_PYTHON;
    try {
      delete process.env.EFDP_TEX_ADAPTER_PYTHON;
      expect(resolveAdapterPython(undefined, "linux")).toBe(
        path.join(ADAPTER_DIR, ".venv", "bin", "python"),
      );
      expect(resolveAdapterPython(undefined, "win32")).toBe(
        path.join(ADAPTER_DIR, ".venv", "Scripts", "python.exe"),
      );
      expect(resolveAdapterPython("/custom/bin/python")).toBe("/custom/bin/python");
      process.env.EFDP_TEX_ADAPTER_PYTHON = "/env/bin/python";
      expect(resolveAdapterPython()).toBe("/env/bin/python");
      expect(resolveAdapterPython("/override/bin/python")).toBe("/override/bin/python");
    } finally {
      if (prev === undefined) delete process.env.EFDP_TEX_ADAPTER_PYTHON;
      else process.env.EFDP_TEX_ADAPTER_PYTHON = prev;
    }
  });
});

describe.skipIf(!runAdapterTests)("probeTexAdapterEncoder", () => {
  test("verifies controlled versions and encoder metadata via real --info", async () => {
    const encoder = await probeTexAdapterEncoder();
    expect(encoder.adapter).toBe("efdp-tex-adapter/1");
    expect(encoder.unitypy).toBe("1.25.3");
    expect(encoder.texture2ddecoder).toBe("1.0.6");
    expect(encoder.pillow).toBe("12.3.0");
    expect(encoder.libwebp.length).toBeGreaterThan(0);
    expect(encoder.colorSpace).toBe("sRGB");
    expect(encoder.stripMetadata).toBe(true);
    expect(encoder.resample).toBe("lanczos");
    expect(encoder.rounding).toBe("round-half-to-even");
    expect(encoder.variants).toEqual({
      preview: { maxEdge: 256, format: "webp", quality: 85, method: 4, alphaQuality: 100 },
      large: { maxEdge: 1024, format: "webp", quality: 85, method: 4, alphaQuality: 100 },
      original: { maxEdge: null, format: "png", compressLevel: 6, optimize: false },
    });
  });
});

describe.skipIf(!runAdapterTests)("decode_and_encode.py unit checks", () => {
  test("scrubs env vars and blocks sockets pre-import, and enforces MAX_IMAGE_PIXELS", async () => {
    const res = await runPythonSnippet(
      `
import json, os, socket
import decode_and_encode as mod
from PIL import Image

# Pre-import hardening must already be active BEFORE calling mod.harden_process()
blocked = {}
for label, fn in (
    ("create_connection", lambda: socket.create_connection(("127.0.0.1", 80), timeout=1)),
    ("getaddrinfo", lambda: socket.getaddrinfo("example.com", 80)),
):
    try:
        fn()
        blocked[label] = "allowed"
    except RuntimeError as exc:
        blocked[label] = str(exc)

sock = socket.socket()
try:
    for label, fn in (
        ("socket_connect", lambda: sock.connect(("127.0.0.1", 80))),
        ("socket_sendto", lambda: sock.sendto(b"x", ("127.0.0.1", 80))),
    ):
        try:
            fn()
            blocked[label] = "allowed"
        except RuntimeError as exc:
            blocked[label] = str(exc)
finally:
    sock.close()

mod.harden_process()
print(json.dumps({
    "has_secret": "GITHUB_TOKEN" in os.environ or "EFDP_VFS_KEY" in os.environ,
    "has_path": "PATH" in os.environ,
    "extra_keys": [k for k in os.environ if k not in mod.SAFE_ENV_KEYS],
    "blocked": blocked,
    "max_pixels": Image.MAX_IMAGE_PIXELS,
}))
`,
      { GITHUB_TOKEN: "ghp_should_be_scrubbed", EFDP_VFS_KEY: "secret_vfs_key" },
    );

    expect(res.exitCode).toBe(0);
    const out = JSON.parse(res.stdout) as {
      has_secret: boolean;
      has_path: boolean;
      extra_keys: string[];
      blocked: Record<string, string>;
      max_pixels: number;
    };
    expect(out.has_secret).toBe(false);
    expect(out.has_path).toBe(true);
    expect(out.extra_keys).toEqual([]);
    for (const key of ["create_connection", "getaddrinfo", "socket_connect", "socket_sendto"]) {
      expect(out.blocked[key]).toBe("network disabled in tex-adapter");
    }
    expect(out.max_pixels).toBe(67_108_864);
  });

  test("enforces scoped lookup, strict container ownership, m_StreamData, tight m_Rect, and split_alpha", async () => {
    const outDir = path.join(tempRoot, "py-selection");
    const res = await runPythonSnippet(`
import json
from types import SimpleNamespace
from PIL import Image
import decode_and_encode as mod

pptr = lambda pid=0, fid=0: SimpleNamespace(path_id=pid, m_PathID=pid, file_id=fid, m_FileID=fid)
reader = lambda t, pid, data, af=None: SimpleNamespace(
    type=SimpleNamespace(name=t), path_id=pid, assets_file=af, read=lambda: data
)
make_tex = lambda n, c, w=64, h=64, fmt=25, sd=None: SimpleNamespace(
    m_Name=n, m_Width=w, m_Height=h, m_TextureFormat=fmt, m_StreamData=sd,
    image=Image.new("RGBA", (w, h), c)
)
make_sprite = lambda n, tpid, r=(0, 0, 64, 64), tr=None, apid=0, alpid=0: SimpleNamespace(
    m_Name=n, m_SpriteAtlas=pptr(apid),
    m_Rect=None if r is None else SimpleNamespace(x=r[0], y=r[1], width=r[2], height=r[3]),
    m_RD=None if tpid is None else SimpleNamespace(
        texture=pptr(tpid), alphaTexture=pptr(alpid),
        textureRect=SimpleNamespace(
            x=(tr or r)[0], y=(tr or r)[1], width=(tr or r)[2], height=(tr or r)[3]
        )
    )
)

out_dir = ${JSON.stringify(outDir)}
tex_a = make_tex("char_a", (255, 0, 0, 255))
tex_b = make_tex("char_b", (0, 255, 0, 128))
bundle_obj = SimpleNamespace(m_Container=[
    ("Assets/Art/Char_A.png", SimpleNamespace(asset=pptr(10))),
    ("Assets/Art/Char_B.png", SimpleNamespace(asset=pptr(20))),
])
multi_env = SimpleNamespace(
    files={"cab": SimpleNamespace(externals=[])},
    objects=[reader("AssetBundle", 1, bundle_obj), reader("Texture2D", 10, tex_a), reader("Texture2D", 20, tex_b)],
)
# Multi-CAB colliding path_id=10 across two serialized files (S3)
cab1, cab2 = SimpleNamespace(name="CAB-1", externals=[]), SimpleNamespace(name="CAB-2", externals=[])
cab_env = SimpleNamespace(
    files={"bundle.unityfs": SimpleNamespace(files={"CAB-1": cab1, "CAB-2": cab2})},
    objects=[
        reader("AssetBundle", 1, SimpleNamespace(m_Container=[("Assets/Art/Char_A.png", SimpleNamespace(asset=pptr(10)))]), cab1),
        reader("Texture2D", 10, tex_a, cab1),
        reader("AssetBundle", 1, SimpleNamespace(m_Container=[("Assets/Art/Char_B.png", SimpleNamespace(asset=pptr(10)))]), cab2),
        reader("Texture2D", 10, tex_b, cab2),
    ],
)
ext_env = SimpleNamespace(
    files={"b": SimpleNamespace(files={"cab": SimpleNamespace(externals=[SimpleNamespace(path="archive:/CAB-ext/CAB-ext")])})},
    objects=[reader("Texture2D", 10, tex_a)],
)
sd_ext = make_tex("char_a", (255, 0, 0, 255), sd=SimpleNamespace(path="archive:/CAB-miss/CAB-miss.resS", offset=0, size=16))
sd_ok = make_tex("char_a", (255, 0, 0, 255), sd=SimpleNamespace(path="archive:/CAB-1/CAB-1.resS", offset=0, size=16))
sd_ext_env = SimpleNamespace(files={"b": SimpleNamespace(files={"CAB-1": cab1})}, objects=[reader("Texture2D", 10, sd_ext, cab1)])
sd_ok_env = SimpleNamespace(
    files={"b": SimpleNamespace(files={"CAB-1": cab1, "CAB-1.resS": SimpleNamespace(Length=64)})},
    objects=[reader("Texture2D", 10, sd_ok, cab1)],
)
atlas_env = SimpleNamespace(files={"cab": SimpleNamespace(externals=[])}, objects=[reader("Texture2D", 10, tex_a), reader("Sprite", 11, make_sprite("char_a", 10, apid=999))])
crop_62_env = SimpleNamespace(files={"cab": SimpleNamespace(externals=[])}, objects=[reader("Texture2D", 10, tex_a), reader("Sprite", 11, make_sprite("char_a", 10, r=(0, 0, 62, 62)))])
no_rd_env = SimpleNamespace(files={"cab": SimpleNamespace(externals=[])}, objects=[reader("Texture2D", 10, tex_a), reader("Sprite", 11, make_sprite("char_a", None))])
no_rect_env = SimpleNamespace(files={"cab": SimpleNamespace(externals=[])}, objects=[reader("Texture2D", 10, tex_a), reader("Sprite", 11, make_sprite("char_a", 10, r=None, tr=(0, 0, 64, 64)))])
tight_mesh_env = SimpleNamespace(files={"cab": SimpleNamespace(externals=[])}, objects=[reader("Texture2D", 10, tex_b), reader("Sprite", 11, make_sprite("char_b", 10, r=(0, 0, 64, 64), tr=(8, 6, 48, 52)))])
shared_sheet_env = SimpleNamespace(files={"cab": SimpleNamespace(externals=[])}, objects=[reader("Texture2D", 10, tex_a), reader("Sprite", 11, make_sprite("char_a", 10)), reader("Sprite", 12, make_sprite("char_a_2", 10))])
split_env = SimpleNamespace(files={"cab": SimpleNamespace(externals=[])}, objects=[reader("Texture2D", 10, tex_a), reader("Sprite", 11, make_sprite("char_a", 10, alpid=55))])
# S5: exact container Sprite pointing to a Texture2D owned by a DIFFERENT container path
foreign_spr_tex_env = SimpleNamespace(
    files={"cab": SimpleNamespace(externals=[])},
    objects=[
        reader("AssetBundle", 1, SimpleNamespace(m_Container=[
            ("Assets/Art/Char_A.png", SimpleNamespace(asset=pptr(11))),
            ("Assets/Art/Char_B.png", SimpleNamespace(asset=pptr(20))),
        ])),
        reader("Sprite", 11, make_sprite("char_a", 20)),
        reader("Texture2D", 20, tex_b),
    ],
)
# S5: exact container path exists but points to non-Texture2D/Sprite (must NOT fall through)
non_tex_container_env = SimpleNamespace(
    files={"cab": SimpleNamespace(externals=[])},
    objects=[
        reader("AssetBundle", 1, SimpleNamespace(m_Container=[
            ("Assets/Art/Char_A.png", SimpleNamespace(asset=pptr(99))),
        ])),
        reader("Texture2D", 10, tex_a),
    ],
)
# Nit 3: non-finite NaN/Inf in m_Rect must be rejected
nan_rect_env = SimpleNamespace(
    files={"cab": SimpleNamespace(externals=[])},
    objects=[reader("Texture2D", 10, tex_a), reader("Sprite", 11, make_sprite("char_a", 10, r=(float("nan"), 0, 64, 64)))],
)

print(json.dumps({
    "pick_b": mod.process_loaded_env(multi_env, "job:multi-hit", "Assets/Art/char_b.png", out_dir),
    "pick_miss": mod.process_loaded_env(multi_env, "job:multi-miss", "Assets/Art/char_c.png", out_dir),
    "foreign_owner": mod.process_loaded_env(multi_env, "job:foreign", "Assets/Other/char_a.png", out_dir),
    "cab_a": mod.process_loaded_env(cab_env, "job:cab-a", "Assets/Art/Char_A.png", out_dir),
    "cab_b": mod.process_loaded_env(cab_env, "job:cab-b", "Assets/Art/Char_B.png", out_dir),
    "ext_res": mod.process_loaded_env(ext_env, "job:ext", "Assets/Art/char_a.png", out_dir),
    "sd_ext": mod.process_loaded_env(sd_ext_env, "job:sd-ext", "Assets/Art/char_a.png", out_dir),
    "sd_ok": mod.process_loaded_env(sd_ok_env, "job:sd-ok", "Assets/Art/char_a.png", out_dir),
    "atlas_res": mod.process_loaded_env(atlas_env, "job:atlas", "Assets/Art/char_a.png", out_dir),
    "crop_62": mod.process_loaded_env(crop_62_env, "job:crop62", "Assets/Art/char_a.png", out_dir),
    "no_rd": mod.process_loaded_env(no_rd_env, "job:nord", "Assets/Art/char_a.png", out_dir),
    "no_rect": mod.process_loaded_env(no_rect_env, "job:norect", "Assets/Art/char_a.png", out_dir),
    "tight_res": mod.process_loaded_env(tight_mesh_env, "job:tight", "Assets/Art/char_b.png", out_dir),
    "sheet_res": mod.process_loaded_env(shared_sheet_env, "job:sheet", "Assets/Art/char_a.png", out_dir),
    "split_res": mod.process_loaded_env(split_env, "job:split", "Assets/Art/char_a.png", out_dir),
    "foreign_spr_tex": mod.process_loaded_env(foreign_spr_tex_env, "job:fspr", "Assets/Art/char_a.png", out_dir),
    "non_tex_cont": mod.process_loaded_env(non_tex_container_env, "job:nontex", "Assets/Art/char_a.png", out_dir),
    "nan_rect": mod.process_loaded_env(nan_rect_env, "job:nanrect", "Assets/Art/char_a.png", out_dir),
}))
`);

    expect(res.exitCode).toBe(0);
    const out = JSON.parse(res.stdout) as Record<
      string,
      { ok: boolean; errorCode?: string; source?: { hasAlpha: boolean; textureFormat: string } }
    >;
    expect(out.pick_b?.ok).toBe(true);
    expect(out.pick_b?.source?.hasAlpha).toBe(true);
    expect(out.pick_b?.source?.textureFormat).toBe("BC7");
    expect(out.pick_miss?.errorCode).toBe("asset_not_found");
    expect(out.foreign_owner?.errorCode).toBe("asset_not_found");
    expect(out.cab_a?.ok).toBe(true);
    expect(out.cab_a?.source?.hasAlpha).toBe(false);
    expect(out.cab_b?.ok).toBe(true);
    expect(out.cab_b?.source?.hasAlpha).toBe(true);
    expect(out.ext_res?.errorCode).toBe("external_dependency");
    expect(out.sd_ext?.errorCode).toBe("external_dependency");
    expect(out.sd_ok?.ok).toBe(true);
    expect(out.atlas_res?.errorCode).toBe("sprite_atlas");
    expect(out.crop_62?.errorCode).toBe("sprite_atlas");
    expect(out.no_rd?.errorCode).toBe("sprite_atlas");
    expect(out.no_rect?.errorCode).toBe("sprite_atlas");
    expect(out.tight_res?.ok).toBe(true);
    expect(out.sheet_res?.errorCode).toBe("sprite_atlas");
    expect(out.split_res?.errorCode).toBe("split_alpha");
    expect(out.foreign_spr_tex?.errorCode).toBe("asset_not_found");
    expect(out.non_tex_cont?.errorCode).toBe("asset_not_found");
    expect(out.nan_rect?.errorCode).toBe("sprite_atlas");
  });

  test("encodes 3 tiers deterministically with 64-hex dirs and per-variant hasAlpha", async () => {
    const outDir1 = path.join(tempRoot, "encode-run1");
    const outDir2 = path.join(tempRoot, "encode-run2");
    const trickyId = "art:character:portrait:../../escape:char_001";
    const expectedDir = createHash("sha256").update(trickyId).digest("hex");

    const res = await runPythonSnippet(`
import json
from pathlib import Path
from PIL import Image
import decode_and_encode as mod

opaque = Image.new("RGBA", (2048, 1024), (120, 80, 40, 255))
v1, a1 = mod.encode_image_to_variants(opaque, ${JSON.stringify(trickyId)}, ${JSON.stringify(outDir1)})
v2, a2 = mod.encode_image_to_variants(opaque, ${JSON.stringify(trickyId)}, ${JSON.stringify(outDir2)})
# 2048x2048 with one pixel alpha=254: original retains alpha, 256px preview averages to fully opaque RGB
near_opaque = Image.new("RGBA", (2048, 2048), (10, 20, 30, 255))
near_opaque.putpixel((0, 0), (10, 20, 30, 254))
vn, an = mod.encode_image_to_variants(near_opaque, "art:sns:near_opaque", ${JSON.stringify(outDir1)})

print(json.dumps({
    "v1": v1, "v2": v2, "a1": a1, "a2": a2,
    "orig_opaque_mode": Image.open(v1["original"]["filePath"]).mode,
    "vn": vn, "an": an,
    "orig_near_mode": Image.open(vn["original"]["filePath"]).mode,
    "parent_name": Path(v1["original"]["filePath"]).parent.name,
    "resolved_parent": str(Path(v1["original"]["filePath"]).parent.parent),
}))
`);

    expect(res.exitCode).toBe(0);
    const out = JSON.parse(res.stdout) as {
      v1: Record<"preview" | "large" | "original", { width: number; height: number; sha256: string; hasAlpha: boolean; mime: string }>;
      v2: Record<"preview" | "large" | "original", { sha256: string }>;
      a1: boolean;
      a2: boolean;
      orig_opaque_mode: string;
      vn: Record<"preview" | "large" | "original", { width: number; height: number; hasAlpha: boolean }>;
      an: boolean;
      orig_near_mode: string;
      parent_name: string;
      resolved_parent: string;
    };

    expect(out.a1).toBe(false);
    expect(out.a2).toBe(false);
    expect(out.orig_opaque_mode).toBe("RGB");
    expect([out.v1.preview.width, out.v1.preview.height]).toEqual([256, 128]);
    expect([out.v1.large.width, out.v1.large.height]).toEqual([1024, 512]);
    expect([out.v1.original.width, out.v1.original.height]).toEqual([2048, 1024]);
    expect(out.v1.preview.hasAlpha).toBe(false);
    expect(out.v1.preview.sha256).toBe(out.v2.preview.sha256);
    expect(out.v1.large.sha256).toBe(out.v2.large.sha256);
    expect(out.v1.original.sha256).toBe(out.v2.original.sha256);
    expect(out.parent_name).toBe(expectedDir);
    expect(out.parent_name).toHaveLength(64);
    expect(out.resolved_parent).toBe(path.resolve(outDir1));

    expect(out.an).toBe(true);
    expect(out.orig_near_mode).toBe("RGBA");
    expect(out.vn.original.hasAlpha).toBe(true);
    expect(out.vn.preview.hasAlpha).toBe(false);
  });
});

describe.skipIf(!runAdapterTests)("runTexAdapterBatch security, chunking, and timeouts", () => {
  test("never forwards secret env vars and preserves job order across parallel chunks", async () => {
    const fakeScript = path.join(tempRoot, "fake_env_check.py");
    await writeFile(
      fakeScript,
      `import json, os, sys
from pathlib import Path

for forbidden in ("EFDP_VFS_KEY", "GITHUB_TOKEN", "EF_BUNDLE_FILE"):
    assert forbidden not in os.environ, f"{forbidden} leaked!"

req_path = sys.argv[sys.argv.index("--batch") + 1]
jobs = json.loads(Path(req_path).read_text(encoding="utf-8"))["jobs"]
encoder = {
    "adapter": "efdp-tex-adapter/1", "runtime": "linux-x64",
    "unitypy": "1.25.3", "texture2ddecoder": "1.0.6", "pillow": "12.3.0", "libwebp": "1.6.0",
    "colorSpace": "sRGB", "stripMetadata": True, "resample": "lanczos", "rounding": "round-half-to-even",
    "variants": {
        "preview": {"maxEdge": 256, "format": "webp", "quality": 85, "method": 4, "alphaQuality": 100},
        "large": {"maxEdge": 1024, "format": "webp", "quality": 85, "method": 4, "alphaQuality": 100},
        "original": {"maxEdge": None, "format": "png", "compressLevel": 6, "optimize": False},
    },
}
results = [{
    "id": j["id"], "ok": True,
    "source": {"width": 64, "height": 64, "hasAlpha": False, "textureFormat": "BC7"},
    "variants": {
        "preview": {"mime": "image/webp", "width": 64, "height": 64, "bytes": 10, "sha256": "a" * 64, "hasAlpha": False, "filePath": "/tmp/p.webp"},
        "large": {"mime": "image/webp", "width": 64, "height": 64, "bytes": 10, "sha256": "b" * 64, "hasAlpha": False, "filePath": "/tmp/l.webp"},
        "original": {"mime": "image/png", "width": 64, "height": 64, "bytes": 10, "sha256": "c" * 64, "hasAlpha": False, "filePath": "/tmp/o.png"},
    },
} for j in reversed(jobs)]
print(json.dumps({"encoder": encoder, "results": results}))
`,
      "utf8",
    );

    const saved = {
      EFDP_VFS_KEY: process.env.EFDP_VFS_KEY,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      EF_BUNDLE_FILE: process.env.EF_BUNDLE_FILE,
    };
    process.env.EFDP_VFS_KEY = "super-secret-vfs-key";
    process.env.GITHUB_TOKEN = "ghp_super_secret_token";
    process.env.EF_BUNDLE_FILE = "/secret/bundle.bin";

    const jobs: TexAdapterJob[] = Array.from({ length: 5 }, (_, idx) => ({
      id: `art:character:portrait:char_${idx}`,
      unityfsPath: `/fake/${idx}.unityfs`,
      assetPath: `Assets/Art/char_${idx}.png`,
    }));

    try {
      const out = await runTexAdapterBatch(jobs, path.join(tempRoot, "batch-ok"), {
        scriptPath: fakeScript,
        batchSize: 2,
        concurrency: 2,
      });
      expect(out.encoder?.unitypy).toBe("1.25.3");
      expect(out.results.map((r) => r.id)).toEqual(jobs.map((j) => j.id));
      expect(out.results.every((r) => r.ok)).toBe(true);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("kills hung Python workers on timeoutMs and returns null encoder + timeout errorCode", async () => {
    const sleepScript = path.join(tempRoot, "fake_sleep.py");
    await writeFile(sleepScript, "import time\ntime.sleep(30)\n", "utf8");

    const jobs: TexAdapterJob[] = [
      { id: "art:hang:1", unityfsPath: "/fake/1.unityfs", assetPath: "Assets/a.png" },
      { id: "art:hang:2", unityfsPath: "/fake/2.unityfs", assetPath: "Assets/b.png" },
    ];
    const startedAt = Date.now();
    const out = await runTexAdapterBatch(jobs, path.join(tempRoot, "batch-timeout"), {
      scriptPath: sleepScript,
      timeoutMs: 250,
      batchSize: 2,
      concurrency: 1,
    });
    expect(Date.now() - startedAt).toBeLessThan(4000);
    expect(out.encoder).toBeNull();
    expect(out.results).toHaveLength(2);
    for (let i = 0; i < jobs.length; i += 1) {
      const r = out.results[i];
      const expectedId = jobs[i]?.id ?? "";
      expect(r?.ok).toBe(false);
      if (r && !r.ok) {
        expect(r.id).toBe(expectedId);
        expect(r.errorCode).toBe("timeout");
      }
    }
  });

  test("maps non-zero Python exit to adapter_crash with null encoder (no fake unknown metadata)", async () => {
    const crashScript = path.join(tempRoot, "fake_crash.py");
    await writeFile(crashScript, 'import sys\nsys.stderr.write("boom\\n")\nraise SystemExit(2)\n', "utf8");

    const out = await runTexAdapterBatch(
      [{ id: "art:crash:1", unityfsPath: "/fake/x.unityfs", assetPath: "Assets/x.png" }],
      path.join(tempRoot, "batch-crash"),
      { scriptPath: crashScript, timeoutMs: 5000 },
    );
    expect(out.encoder).toBeNull();
    const first = out.results[0];
    expect(first?.ok).toBe(false);
    if (first && !first.ok) {
      expect(first.errorCode).toBe("adapter_crash");
      expect(first.error).toContain("boom");
    }
  });
});
