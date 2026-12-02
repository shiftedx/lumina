"""Simultaneous signs and dialogue, with plain subtitle alternatives."""
from __future__ import annotations

import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

ASS = Path(__file__).resolve().parents[2] / "backend/tests/fixtures/positioned-subtitles.ass"


def add_subtitles(movie: Path) -> None:
    with TemporaryDirectory(dir=movie.parent) as staging:
        folder = Path(staging)
        srt = folder / "plain.srt"
        srt.write_text("1\n00:00:00,500 --> 00:00:01,500\nPlain dialogue only.\n\n")
        output = folder / movie.name
        subprocess.run([
            "ffmpeg", "-v", "error", "-y", "-i", str(movie), "-i", str(ASS), "-i", str(srt),
            "-map", "0", "-map", "1", "-map", "2", "-c", "copy",
            "-metadata:s:s:0", "title=Signs and Dialogue", "-metadata:s:s:1", "title=Plain Dialogue",
            str(output),
        ], check=True, timeout=60)
        output.replace(movie)
    movie.with_suffix(".fre.vtt").write_text("WEBVTT\n\n00:00.500 --> 00:01.500\nWebVTT sidecar only.\n")
