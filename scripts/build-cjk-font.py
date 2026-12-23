#!/usr/bin/env python3
"""Build media/cjk.ttf: an OFL Noto Sans SC subset for the WASM preview.

Covers GB2312, ASCII, CJK/fullwidth punctuation, symbols used in samples and
any extra characters supplied in media/cjk-extra.txt (or --extra).
The full font is cached under the build directory, never inside media/.
"""

import argparse
import glob
import os
import sys
import urllib.request
from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

FONT_URLS = [
    "https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/notosanssc/NotoSansSC%5Bwght%5D.ttf",
    "https://fastly.jsdelivr.net/gh/google/fonts@main/ofl/notosanssc/NotoSansSC%5Bwght%5D.ttf",
    "https://raw.githubusercontent.com/google/fonts/main/ofl/notosanssc/NotoSansSC%5Bwght%5D.ttf",
]
HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)


def collect_chars(extra_files):
    chars = set(chr(c) for c in range(0x20, 0x7F))
    for b1 in range(0xA1, 0xF8):
        for b2 in range(0xA1, 0xFF):
            try:
                chars.add(bytes([b1, b2]).decode("gb2312"))
            except UnicodeDecodeError:
                pass
    for c in range(0x3000, 0x3040):
        chars.add(chr(c))
    for c in range(0xFF00, 0xFFF0):
        chars.add(chr(c))
    chars.update("↑↓←→✓✗★☆•·—–…℃€¥©®™→⇒⇔")

    patterns = glob.glob(os.path.join(REPO, "samples", "*.cui.json"))
    patterns.append(os.path.join(REPO, "..", "cui-designer-demo", "demo.cui.json"))
    patterns.extend(extra_files)
    for path in patterns:
        if os.path.isfile(path):
            with open(path, encoding="utf-8") as f:
                chars.update(f.read())
    return chars


def ensure_source(source, cache):
    if source:
        if not os.path.isfile(source):
            raise FileNotFoundError(f"font source not found: {source}")
        return source
    cached = os.path.join(cache, "NotoSansSC-full.ttf")
    if os.path.isfile(cached) and os.path.getsize(cached) > 1_000_000:
        return cached
    os.makedirs(cache, exist_ok=True)
    tmp = cached + ".part"
    for url in FONT_URLS:
        for attempt in range(2):
            try:
                print(f"downloading {url}", flush=True)
                req = urllib.request.Request(url, headers={"User-Agent": "cui-visual-designer-font-builder"})
                with urllib.request.urlopen(req, timeout=180) as r, open(tmp, "wb") as f:
                    while True:
                        chunk = r.read(256 * 1024)
                        if not chunk:
                            break
                        f.write(chunk)
                if os.path.getsize(tmp) > 1_000_000:
                    os.replace(tmp, cached)
                    return cached
            except Exception as e:
                print(f"  attempt {attempt + 1} failed: {e}", flush=True)
    if os.path.exists(tmp):
        os.remove(tmp)
    raise RuntimeError("could not download the Noto Sans SC font from any mirror; use --source with a local OFL font")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--source", help="local TTF/OTF/TTC to subset (defaults to cached Noto Sans SC)")
    ap.add_argument("--extra", action="append", default=[], help="extra UTF-8 text file whose characters must be included")
    ap.add_argument("--out", default=os.path.join(REPO, "media", "cjk.ttf"))
    ap.add_argument("--cache", help="directory for the downloaded full font")
    args = ap.parse_args()

    cache = args.cache or os.path.join(os.environ.get("BUILD_DIR", os.path.join(REPO, "build")), "fonts")
    src = ensure_source(args.source, cache)
    extra = args.extra
    default_extra = os.path.join(REPO, "media", "cjk-extra.txt")
    if os.path.isfile(default_extra):
        extra.append(default_extra)

    chars = collect_chars(extra)
    font = TTFont(src, fontNumber=0)
    if "fvar" in font:
        font = instantiateVariableFont(font, {"wght": 400}, inplace=True)

    opts = subset.Options()
    opts.desubroutinize = True
    opts.layout_features = ["*"]
    opts.name_IDs = ["*"]
    opts.name_legacy = True
    opts.notdef_outline = True
    sub = subset.Subsetter(options=opts)
    sub.populate(unicodes=[ord(c) for c in chars])
    sub.subset(font)
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    font.save(args.out)
    print(f"cjk.ttf: {len(chars)} characters, {os.path.getsize(args.out)} bytes -> {args.out}")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"FAIL {e}", file=sys.stderr)
        sys.exit(1)
