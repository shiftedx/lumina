"""Small, fingerprint-bound waveform records for private music tracks."""
from __future__ import annotations

import base64
from typing import Any

WAVEFORM_VERSION = 1
PEAK_COUNT = 256
# The endpoint continues to return v1's 256-byte payload. This version only
# invalidates the stored analysis when its rendering algorithm changes.
ANALYSIS_REVISION = 2


def encode(peaks: bytes) -> str:
    if len(peaks) != PEAK_COUNT:
        raise ValueError("Waveform must contain exactly 256 peaks")
    return base64.b64encode(peaks).decode("ascii")


def record(fingerprint: str | None, peaks: bytes | None, *, error: str | None = None) -> dict[str, Any]:
    result: dict[str, Any] = {
        "version": WAVEFORM_VERSION, "analysis_revision": ANALYSIS_REVISION, "fingerprint": fingerprint,
    }
    if peaks is not None:
        result["peaks"] = encode(peaks)
    elif error:
        result["error"] = error
    return result


def peaks_from_probe(probe: object) -> str | None:
    """Return only an exact, current waveform. Invalid or stale cache data is absent."""
    if not isinstance(probe, dict):
        return None
    fingerprint = probe.get("fingerprint")
    waveform = probe.get("waveform")
    if not isinstance(fingerprint, str) or not isinstance(waveform, dict):
        return None
    if waveform.get("version") != WAVEFORM_VERSION or waveform.get("analysis_revision") != ANALYSIS_REVISION \
            or waveform.get("fingerprint") != fingerprint:
        return None
    encoded = waveform.get("peaks")
    if not isinstance(encoded, str) or len(encoded) != 344:
        return None
    try:
        decoded = base64.b64decode(encoded, validate=True)
    except (ValueError, TypeError):
        return None
    return encoded if len(decoded) == PEAK_COUNT else None


def current_or_terminal(probe: object) -> bool:
    """A successful or terminal waveform record for this exact media fingerprint."""
    if peaks_from_probe(probe) is not None:
        return True
    if not isinstance(probe, dict):
        return False
    waveform = probe.get("waveform")
    return isinstance(waveform, dict) and waveform.get("version") == WAVEFORM_VERSION \
        and waveform.get("analysis_revision") == ANALYSIS_REVISION \
        and waveform.get("fingerprint") == probe.get("fingerprint") and isinstance(waveform.get("error"), str)
