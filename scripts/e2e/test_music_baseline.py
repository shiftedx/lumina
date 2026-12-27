"""Offline checks for the shared C0 proof fixture and recording kit."""
import csv
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/e2e/music_fixture.py"


class MusicBaselineTests(unittest.TestCase):
    def test_four_unverified_scorecards_never_replace_evidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            destination = Path(tmp) / "run"
            command = [sys.executable, str(SCRIPT), str(destination),
                       "--parent", "a" * 40, "--candidate", "b" * 40]
            subprocess.run(command, check=True)
            for platform in ("iPhone", "iPad", "Web", "tvOS"):
                with (destination / f"{platform}.csv").open() as source:
                    rows = list(csv.DictReader(source))
                self.assertEqual(len({row["Gate"] for row in rows}), 14 if platform == "Web" else 13)
                self.assertEqual(any(row["Gate"] == "JS" for row in rows), platform == "Web")
                for row in rows:
                    self.assertEqual(row["Surface"], platform)
                    self.assertEqual(row["Decision"], "Unverified")
                    self.assertEqual(row["Rollback"], "")
                    self.assertFalse(row["CandidateP95"] or row["RawEvidence"])
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)

    def test_decoded_album_starts_immediately_and_identifies_each_second(self):
        with patch.object(sys, "path", [str(ROOT / "scripts"), str(ROOT / "apple/scripts"), *sys.path]):
            import proof_server_fixtures as proof

            with tempfile.TemporaryDirectory() as tmp, patch.dict("os.environ", {"LUMINA_PROOF_MUSIC_TIMECODE": "1"}):
                proof.make_music(Path(tmp))
                tracks = sorted(Path(tmp).rglob("*.m4a"))
                self.assertEqual(len(tracks), 2)
                for path, base in zip(tracks, (440, 880), strict=True):
                    pcm = subprocess.check_output([
                        "ffmpeg", "-v", "error", "-i", str(path), "-t", "2", "-f", "s16le", "-",
                    ])
                    samples = struct.unpack("<88200h", pcm)
                    self.assertGreater(abs(samples[0]), 500)
                    for second in range(2):
                        block = samples[44100 * second:44100 * (second + 1)]
                        cycles = sum(a < 0 <= b for a, b in zip(block, block[1:]))
                        self.assertAlmostEqual(cycles, base + 4 * second, delta=1)
