"""Carry static ASS/SSA cue placement into FFmpeg's text-only WebVTT output."""
from __future__ import annotations

import re
from collections.abc import Iterable
from pathlib import Path

_ASS_BLOCK = re.compile(r"\{([^{}]*)\}")
_ASS_ALIGN = re.compile(r"\\an([1-9])(?!\d)|\\a(\d{1,2})(?!\d)")
_NUMBER = r"[+-]?(?:\d{1,8}(?:\.\d{0,8})?|\.\d{1,8})"
_ASS_POS = re.compile(rf"\\pos\(\s*({_NUMBER})\s*,\s*({_NUMBER})\s*\)")
_SSA_ALIGN = {"1": 1, "2": 2, "3": 3, "5": 7, "6": 8, "7": 9, "9": 4, "10": 5, "11": 6}
_VTT_TIME = r"(?:\d{2,6}:)?\d{2}:\d{2}\.\d{3}"
_VTT_TIMING = re.compile(rf"({_VTT_TIME}) --> ({_VTT_TIME})")
_VTT_MARKUP = re.compile(rf"</?[biu]>|<{_VTT_TIME}>")
_ASS_TIME = re.compile(r"\d:\d{2}:\d{2}\.\d{2}")


def _milliseconds(timestamp: str) -> int:
    *hours, minutes, seconds = timestamp.split(":")
    whole, fraction = seconds.split(".")
    return (int(hours[0] if hours else 0) * 3600 + int(minutes) * 60 + int(whole)) * 1000 + int(fraction.ljust(3, "0"))


def _cue_key(start: int, duration: int, text: str) -> tuple[int, int, str]:
    # The ASS muxer uses a 1/100 s packet timebase. Keep VTT's original millisecond timing.
    return ((start + 5) // 10, (duration + 5) // 10, " ".join(text.replace(r"\h", " ").split()))


def _integer(value: str, default: int = 0) -> int:
    return int(value) if re.fullmatch(r"[0-9]{1,8}", value) else default


def _settings(text: str, style: dict[str, str], margins: list[str], resolution: tuple[int, int], *, ssa: bool) -> str:
    width, height = resolution
    tags = "".join(_ASS_BLOCK.findall(text))
    if not width or not height or "\\move(" in tags:
        return ""
    alignment = style.get("alignment", "2")
    anchor = _SSA_ALIGN.get(alignment, 2) if ssa else _integer(alignment, 2)
    override = _ASS_ALIGN.search(tags)
    if override:
        anchor = int(override[1]) if override[1] else _SSA_ALIGN.get(override[2], anchor)
    if not 1 <= anchor <= 9:
        anchor = 2
    row, column = divmod(anchor - 1, 3)
    position = _ASS_POS.search(tags)
    if position:
        x, y = float(position[1]), float(position[2])
    elif anchor != 2:
        left, right, vertical = [
            _integer(margin) or _integer(style.get(field, ""))
            for margin, field in zip(margins, ("marginl", "marginr", "marginv"), strict=True)
        ]
        x = (left, (width + left - right) / 2, width - right)[column]
        y = (height - vertical, height / 2, vertical)[row]
    else:
        return ""  # Regular bottom dialogue retains the browser's automatic stacking.
    if not 0 <= x <= width or not 0 <= y <= height:
        return ""
    line_anchor = ("end", "center", "start")[row]
    align = ("left", "center", "right")[column]
    return f" line:{100 * y / height:.4f}%,{line_anchor} position:{100 * x / width:.4f}% align:{align}"


def _placements(lines: Iterable[str]) -> dict[tuple[int, int, str], list[str]]:
    section, fields = "", []
    resolution: dict[str, int] = {}
    styles: dict[str, dict[str, str]] = {}
    placements: dict[tuple[int, int, str], list[str]] = {}
    ssa = False
    for line in lines:
        if line.startswith("["):
            section = line.strip().lower()
            if section == "[v4 styles]":
                ssa = True
        key, _, value = line.partition(":")
        key, value = key.lower(), value.strip()
        if section == "[script info]" and key in ("playresx", "playresy"):
            resolution[key] = _integer(value)
        elif section in ("[v4+ styles]", "[v4 styles]"):
            values = [part.strip() for part in value.split(",")]
            if key == "format":
                fields = [field.lower() for field in values]
            elif key == "style" and len(values) == len(fields):
                style = dict(zip(fields, values, strict=True))
                styles[style.get("name", "").lower()] = style
        elif section == "[events]" and key == "dialogue":
            event = value.split(",", 9)
            if len(event) != 10 or not all(_ASS_TIME.fullmatch(time) for time in event[1:3]):
                continue
            _, start, end, style_name, _, *margins, _, text = event
            plain = re.sub(r"\\[Nn]", " ", _ASS_BLOCK.sub("", text))
            key = _cue_key(_milliseconds(start), _milliseconds(end) - _milliseconds(start), plain)
            res = (resolution.get("playresx", 0), resolution.get("playresy", 0))
            settings = _settings(text, styles.get(style_name.strip().lower(), {}), margins, res, ssa=ssa)
            placements.setdefault(key, []).append(settings)
    return {key: settings for key, settings in placements.items() if any(settings)}


def preserve_positions(vtt_path: Path, ass_path: Path, *, max_bytes: int) -> None:
    with ass_path.open(encoding="utf-8-sig", errors="replace") as script:
        placements = _placements(script)
    if not placements:
        return
    available_bytes = max_bytes - vtt_path.stat().st_size
    blocks = vtt_path.read_text(encoding="utf-8", errors="replace").split("\n\n")
    matches: dict[tuple[int, int, str], list[int]] = {}
    for i, block in enumerate(blocks):
        timing, _, text = block.partition("\n")
        if match := _VTT_TIMING.fullmatch(timing):
            start, end = map(_milliseconds, match.groups())
            key = _cue_key(start, end - start, _VTT_MARKUP.sub("", text))
            if key in placements:
                matches.setdefault(key, []).append(i)
    added_bytes = 0
    for key, indices in matches.items():
        settings = placements[key]
        if len(indices) != len(settings):
            continue
        timing = blocks[indices[0]].partition("\n")[0]
        # Both outputs follow packet order for simultaneous cues. Distinct millisecond
        # timings can collapse to the same ASS time, making those occurrences ambiguous.
        timing_line = timing + "\n"
        if any(not blocks[i].startswith(timing_line) for i in indices):
            continue
        added_bytes += sum(map(len, settings))  # Settings are ASCII.
        if added_bytes > available_bytes:
            return
        for i, placement in zip(indices, settings, strict=True):
            blocks[i] = f"{timing}{placement}{blocks[i][len(timing):]}"
    if not added_bytes:
        return
    positioned = "\n\n".join(blocks).encode("utf-8")
    if len(positioned) <= max_bytes:
        vtt_path.write_bytes(positioned)
