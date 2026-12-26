#!/usr/bin/env python3
"""Rebuild the bundled HarmonyOS Sans SC files as UI-sized subsets.

The vendor woff2 files carry every glyph HarmonyOS ships (~4.2 MB each). Farink
only renders its own chrome with them, so GB2312 level 1+2 plus the Latin and
symbol ranges the interface uses is enough; anything rarer falls back to the
system font. WOFF is used because fontTools needs an extra encoder for woff2 and
the difference is a few hundred kilobytes.

Run from the repository root: `python tools/subset_fonts.py`. It consumes the
vendor woff2 files (they stay recoverable in git history), so run it once.
"""

import pathlib
import subprocess
import sys
import tempfile
import unicodedata

import fontTools  # fails fast when fontTools is missing

FRONTEND_DIR = pathlib.Path(__file__).resolve().parents[1] / "frontend"
FONT_DIR = FRONTEND_DIR / "src/assets/fonts"
FONTS = ["HarmonyOS_Sans_SC_Regular", "HarmonyOS_Sans_SC_Medium", "HarmonyOS_Sans_SC_Bold"]
# CJK punctuation, currency, arrows, math, box/block/shapes, half- and
# full-width forms, Latin-1 — everything the interface can draw itself.
SYMBOL_RANGES = [
    (0x0020, 0x007E),
    (0x00A0, 0x00FF),
    (0x2000, 0x206F),
    (0x2100, 0x214F),
    (0x2190, 0x21FF),
    (0x2200, 0x22FF),
    (0x2500, 0x257F),
    (0x2580, 0x259F),
    (0x25A0, 0x25FF),
    (0x20A0, 0x20CF),
    (0x3000, 0x303F),
    (0xFE30, 0xFE4F),
    (0xFF00, 0xFFEF),
]


def interface_characters() -> set[str]:
    """Every character written in the frontend source, plus a common-Chinese set."""
    found: set[str] = set()
    for path in list((FRONTEND_DIR / "src").rglob("*")) + [FRONTEND_DIR / "index.html"]:
        if path.is_file() and path.suffix in {".ts", ".tsx", ".css", ".html"}:
            found.update(path.read_text(encoding="utf-8", errors="ignore"))
    for high in range(0xB0, 0xF8):
        for low in range(0xA1, 0xFF):
            try:
                found.add(bytes([high, low]).decode("gb2312"))
            except UnicodeDecodeError:
                pass
    for start, end in SYMBOL_RANGES:
        found.update(chr(code) for code in range(start, end + 1))
    return {
        char
        for char in found
        if not unicodedata.category(char).startswith("C") or char == " "
    }


def main() -> int:
    chars = interface_characters()
    listing = pathlib.Path(tempfile.gettempdir()) / "farink-font-coverage.txt"
    listing.write_text("\n".join(sorted(chars)), encoding="utf-8")
    print(f"coverage: {len(chars)} characters")

    for stem in FONTS:
        source = FONT_DIR / f"{stem}.woff2"
        if not source.exists():
            print(f"missing {source}", file=sys.stderr)
            return 1
        target = FONT_DIR / f"{stem}.woff"
        subprocess.run(
            [
                sys.executable,
                "-m",
                "fontTools.subset",
                str(source),
                f"--text-file={listing}",
                "--flavor=woff",
                "--ignore-missing-unicodes",
                f"--output-file={target}",
            ],
            check=True,
        )
        source.unlink()
        print(f"{target.name}: {target.stat().st_size / 1024:.0f} KB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
