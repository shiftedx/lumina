"""Offline G0 evidence check. Run with --template > review.json, then
--identity trusted.json review.json. Supply a trusted independent checkout
verification record from outside the submission: candidate, immediate_parent,
pinned_baseline (full SHAs), clean (true), verifier and command. The verifier
must check the clean build checkout, first parent and pre-work baseline pin.
This offline tool cannot authenticate reviewers, execute their commands, or
prove that measurements ran in the submitted order.

Each non-PM artifact is a JSON manifest: scope (platform or shared), claim
(group/key, zero-based for timings), candidate, command, fixture, seed, build,
os, device, network, power_mode, provenance, failures ([]), release (true for
platforms), physical (true for platforms), refresh_hz. Timing manifests also
record route, receiver, metric, state, cpu_slowdown (4 for Web) and pair_order (parent and baseline
arrays of candidate-first or reference-first, one per pair). Derive pair_order
from the recorded seed with this checker's Random("{seed}:{scope}:{claim}:{reference}")
sequence. Every manifest
includes parent and baseline SHAs. Timing and costs/<name> manifests include
observations matching candidate, parent and baseline arrays and pair_order.
Supply 30–1000 aligned observations (100 minimum for search), including
repeated count measurements. Report paired_bootstrap_95_pct per reference
as percent change in nearest-rank p95, nearest-rank endpoints at 2.5 and
97.5 percent of 1000 paired resamples (Random(42).choices, reset per row).
Every shared and platform check except pm_record includes observations with its
submitted result. A result has status "pass", a nonempty summary, a relative
retained command-output artifact and its SHA-256. checks/comparison observations include
measurements and incidents, plus grid and entries for Web. Task and focus observations mirror non-artifact fields. Unsupported entries contain device, route,
receiver and capability (position, gapless or sample_rate).

Keep the bundle private. Use synthetic identifiers and relative paths to nonempty
local artifacts. Fill each check with {"decision":"Pass","artifact":"..."} after
review. Record the PM decision separately. Attach route commands, seed, settings,
device/OS/build, randomized pair order, failures and uncertainty in the captures.
For each timing row supply aligned candidate, parent and baseline arrays in ms.
Per platform allow up to 32 endpoints, 4096 timing rows and 100000 timing pairs.
Register additional device/route/receiver triples in routes and duplicate their
timing rows (all metrics per route).
Use distinct capture content per claim. pm_record is a separate JSON approval
with platform, candidate, reviewer, pm, decision, review_sha256 (SHA256 of the entire
review file as submitted), and captures (relative artifact name to SHA256
for every shared and platform capture and command output except pm_record).
Finalize paths before approval. Reviewers must independently verify contents,
provenance, and actual execution order. A timeout must remain in the row
as null. Set issues to a list of descriptions.
Set blocking_issues to [] only after triage clears all release blockers.
Count distinct listeners per task. Record focus attempts free of reversals,
decorative stops and traps under clean. Attach independent review under comparison.
For GRID record three runs per direction/state at 1536x960, 30 pages,
20 viewports, CPU 4x. Count tasks over 50 ms and peak cards/elements.
A clean report verifies submitted evidence structure and selected limits only.
"""
import argparse
import hashlib
import json
from decimal import Decimal
from fractions import Fraction
import math
import random
import re
from pathlib import Path
from statistics import median

JOURNEYS = {
    "iPhone": "one_hand lock_screen queue_one_tap move_undo call bluetooth_loss saved_launch",
    "iPad": "rotate_reorder narrow switch_input credit_return keyboard_reorder pointer draft_mix",
    "Web": "keyboard_editions queue_three inspect_output return_row disconnected_launch",
    "tvOS": "play_focus track_menu back_path disabled_requests rapid_input hdmi_change eviction",
}
EXTRA = {
    "iPhone": "physical_playback interruption_recovery voiceover large_text no_signal low_storage",
    "iPad": "physical_multitasking voiceover large_text missing_art split_width",
    "Web": "route_graph offline_verification zoom denied_storage safari chromium cpu_4x small_viewport GRID JS",
    "tvOS": "voiceover physical_remote hardware_play_pause retained_offline purge_recovery",
}
COMMON = """
device release_build accessibility high_contrast reduce_motion sound privacy
member_switch route_loss no_speaker_restart no_duplicate_sessions gapless gain
loopback unsupported_inventory pm_record study_protocol rollback_rehearsal soak_30 soak_60 comparison
UI FIRST PLAY DSP ROUTE QUEUE API NET MEM OFF BG POWER
"""
ZERO = """
inserted_samples dropped_samples underruns clipping speaker_restarts duplicate_sessions
callback_allocations callback_locks callback_network callback_database callback_decoding
screen_off_animations screen_off_art_refreshes extra_polls inactive_polls abandoned_requests
uncapped_retries range_failures full_file_previews play_path_jobs pressure_pause_failures
unchanged_reprocessing restart_failures rising_memory_trends warm_refetches lost_selections
ui_thread_writes audio_thread_writes progress_reencodes offline_dependencies
lost_picks duplicate_picks stale_results duplicate_fetches gaps stalls freezes leaks unbounded_growth
"""
WEB_LIMITS = dict(main_gzip_bytes=347456, offline_gzip_bytes=80137, main_assets=5, offline_assets=4)
SHARED = "A1 A2 A3 make_check iOS tvOS server_contract browser_journeys"
FOCUS = [f"{hero}_{route}" for hero in ("movie", "music") for route in ("library", "search", "requests")]
# Median (when specified), nearest-rank p95, minimum matched pairs.
LIMITS = {
    "input": (None, 100, 30),
    "first_lan_cold": (900, 1500, 30),
    "first_lan_warm": (700, 900, 30),
    "first_slow_cold": (1300, 2000, 30),
    "route_intent": (None, 100, 30),
    "inventory": (None, 1000, 30),
}
for network, cap in (("saved", 500), ("lan", 1000), ("remote", 2000)):
    for mode in ("direct", "buffered", "fallback"):
        LIMITS[f"audible_{network}_{mode}"] = (None, cap, 30)
for size in (1000, 10000):
    for action, cap in (("feedback", 100), ("durable", 250), ("revision", 500)):
        LIMITS[f"queue_{size}_{action}"] = (None, cap, 30)
for size in (50000, 250000):
    for action, cap in (("search", 150), ("album", 200), ("artist", 200), ("mix", 300)):
        LIMITS[f"{action}_{size}"] = (None, cap, 100 if action == "search" else 30)


def checks(names):
    return {name: dict(decision="", result=None, artifact="") for name in names.split()}


for action in ("seek_preview", "open_queue", "open_lyrics"):
    LIMITS[action] = (None, 100, 30)
for action in ("pause", "next", "resume", "unplug", "transfer", "receiver_loss"):
    LIMITS[f"intent_{action}"] = (None, 100, 30)


ROUTES = {
    "iPhone": ("local", "bluetooth", "airplay", "chromecast"),
    "iPad": ("local",),
    "Web": ("safari", "chromium"),
    "tvOS": ("hdmi",),
}


REFERENCES = ("parent", "baseline")
COSTS = """
peak_mib requests bytes idle_wakeups cpu_seconds energy_joules wakeups
reduced_cpu_seconds reduced_energy_joules reduced_wakeups
"""
# Preserve the overall power gates and compare each workload independently.
POWER_CASES = ("display_on", "background", "lyrics", "effects", "network_loss")
POWER_COSTS = [f"{case}_{motion}{metric}" for case in POWER_CASES
               for motion in ("", "reduced_") for metric in ("cpu_seconds", "energy_joules", "wakeups")]
GRID_SETTINGS = dict(width=1536, height=960, pages=30, viewports=20, cpu_slowdown=4)

# Inclusive maxima except for the callback fraction. Negative heap deltas are valid.
CAPS = dict(callback_p99_fraction=0.5, retained_growth_mib=5, hitch_ms=100,
            position_error_ms=250, extra_queries=2, audio_file_mib=128, artwork_file_mib=2,
            workers=1, playback_jobs_regression_pct=5, api_jobs_regression_pct=5)
NATIVE = dict(decoded_mib=64, compressed_mib=32, active_loads=4, speculative_renditions=16)
MINIMUM = dict(frames_within_two_periods_pct=99, memory_cycles=20, idle_seconds=60,
               memory_soaks=3, power_minutes=30, reduced_power_minutes=30,
               soak_minutes=30, release_soak_minutes=60, members=6, queue_capacity=1)
COUNTS = set(MINIMUM) - {"frames_within_two_periods_pct", "idle_seconds", "power_minutes",
                         "reduced_power_minutes", "soak_minutes", "release_soak_minutes"}
COUNTS.update(("workers", "extra_queries", "active_loads", "speculative_renditions"))


def intervals():
    return {key: [None, None] for key in REFERENCES}


def number(value):
    return type(value) in (int, float) and math.isfinite(value)


def exact(value):
    return Fraction(str(value))


def valid_check_result(root, value, manifest_path):
    if not (isinstance(value, dict) and set(value) == {"status", "summary", "output_artifact", "output_sha256"}
            and value["status"] == "pass" and present(value["summary"])
            and present(value["output_artifact"]) and not Path(value["output_artifact"]).is_absolute()
            and isinstance(value["output_sha256"], str)
            and re.fullmatch(r"[0-9a-f]{64}", value["output_sha256"]) is not None):
        return False
    output_path = (root / value["output_artifact"]).resolve()
    return (output_path.is_relative_to(root) and output_path.is_file() and output_path.stat().st_size
            and output_path != manifest_path and digest(output_path) == value["output_sha256"])


SAMPLES = ("candidate", *REFERENCES)
MAX_PAIRS = 1000
RESAMPLES = 1000


def p95(values):
    return sorted(values)[(95 * len(values) - 1) // 100]


def randomized_pair_order(seed, scope, label, reference, count):
    """Reproduce the pre-recorded randomized order for one paired run."""
    rng = random.Random(f"{seed}:{scope}:{label}:{reference}")
    # Randomize both order and a bounded allocation. This avoids a fixed 50/50
    # pattern while keeping a small sample from becoming effectively one-sided.
    span = max(1, count // 6)
    candidate_count = count // 2 + rng.randint(-span, span)
    order = ["candidate-first"] * candidate_count + ["reference-first"] * (count - candidate_count)
    rng.shuffle(order)
    return order


def pair_order_is_plausibly_random(order):
    # Permit ordinary variation while rejecting a sequence that has effectively
    # become one-sided. The seeded sequence prevents post-hoc reordering.
    imbalance = abs(2 * order.count("candidate-first") - len(order))
    return imbalance <= max(2, math.ceil(len(order) / 3))


def bootstrap(candidate, reference):
    # Keep each observation paired even when the marginal ranks differ.
    n = len(candidate)
    rng = random.Random(42)
    if len(set(candidate)) == len(set(reference)) == 1:
        pairs = [(candidate[0], reference[0])]
    else:
        pairs = []
        for _ in range(RESAMPLES):
            indices = rng.choices(range(n), k=n)
            pairs.append((p95([candidate[i] for i in indices]),
                          p95([reference[i] for i in indices])))
    changes, deltas = [], []
    for current, base in pairs:
        delta = exact(current) - exact(base)
        deltas.append(delta)
        changes.append(100 * delta / exact(base) if base else math.inf if current else 0)
    changes.sort()
    upper = (975 * len(changes) - 1) // 1000
    return changes[(25 * len(changes) - 1) // 1000], changes[upper], sorted(deltas)[upper]


def compare(row, key, label, errors, timed=False):
    candidate, base = row["candidate"], row[key]
    if len(candidate) != len(base):
        errors.append(f"{label} unmatched {key}")
        return
    current, reference = exact(p95(candidate)), exact(p95(base))
    if (not timed or current - reference >= 1) and current * 100 > reference * 105:
        errors.append(f"{label} regression vs {key}")
    low, high, delta = bootstrap(candidate, base)
    submitted = row.get("paired_bootstrap_95_pct", {})
    bounds = submitted.get(key)
    if not (set(submitted) == set(REFERENCES) and isinstance(bounds, list) and len(bounds) == 2
            and all(map(number, bounds)) and bounds == [float(low), float(high)]
            and (high <= 5 or (timed and low > 5 and delta < 1
                               and current - reference < 1 and high * reference < 100))):
        errors.append(f"{label} invalid or inconclusive interval vs {key} [{float(low)}, {float(high)}]")


def measurements(platform, card, spec, errors):
    metrics = card["measurements"]
    if metrics.keys() != spec["measurements"].keys():
        errors.append("missing or unknown measurements")
    for name in spec["measurements"]:
        value = metrics.get(name)
        low = MINIMUM.get(name, 0)
        high = CAPS.get(name, NATIVE.get(name, math.inf))
        if name == "buffered_mib":
            high = 256 if platform == "Web" else 128
        if name == "frames_within_two_periods_pct":
            high = 100
        if name == "retained_growth_mib" or name.endswith("_regression_pct"):
            low = -math.inf if name == "retained_growth_mib" else -100
        if name == "workers":
            low = 1
        if (not number(value) or not low <= value <= high or name in COUNTS and type(value) is not int
                or name == "callback_p99_fraction" and not 0 < value < high):
            errors.append(name)
    costs = card["costs"]
    if costs.keys() != spec["costs"].keys():
        errors.append("missing or unknown costs")
    for name in spec["costs"]:
        if name not in costs:
            continue
        row = costs[name]
        count = name.endswith("wakeups") or name in ("requests", "bytes")
        if any(not isinstance(row[k], list) or not 30 <= len(row[k]) <= MAX_PAIRS
               or any(not number(v) or v < 0 or (type(v) is not int if count else v == 0)
                      for v in row[k]) for k in SAMPLES):
            errors.append(name)
            continue
        for key in REFERENCES:
            compare(row, key, name, errors)


def template():
    bundle = dict(candidate="", parent="", baseline="", shared=checks(SHARED))
    for platform, tasks in JOURNEYS.items():
        card = bundle[platform] = dict(
            candidate="", reviewer="", pm="", decision="", issues=None, blocking_issues=None, unsupported=None,
            oldest_supported=None, high_refresh=None,
            measurements=dict.fromkeys([*CAPS, *MINIMUM, "buffered_mib",
                                        *(NATIVE if platform != "Web" else ())]),
            costs={name: dict(candidate=[], parent=[], baseline=[], artifact="",
                              paired_bootstrap_95_pct=intervals()) for name in [*COSTS.split(), *POWER_COSTS]},
            incidents=dict.fromkeys(ZERO.split()),
            checks=checks(COMMON + EXTRA[platform]),
            tasks={task: dict(unassisted=None, attempted=None, destructive=None, artifact="")
                   for task in tasks.split()},
            routes=[dict(device="", route=route, receiver="") for route in ROUTES[platform]],
            timings=[dict(metric=name, state=state, device="", route=route, receiver="", candidate=[], baseline=[], parent=[], paired_bootstrap_95_pct=intervals(), artifact="")
                     for route in ROUTES[platform] for name in LIMITS
                     for state in (("warm",) if name.endswith("warm")
                                   else ("cold",) if name.endswith("cold") else ("cold", "warm"))],
        )
        # This is the signed approval record itself, so it has no separate
        # command result capture.
        card["checks"]["pm_record"] = dict(decision="", artifact="")
        if platform == "Web":
            card["entries"] = dict.fromkeys(WEB_LIMITS)
            card["grid"] = {
                f"{browser}_{state}_{direction}": [
                    dict(**GRID_SETTINGS, items=None, cards=None, elements=None, long_tasks=None, fps=None,
                         keyboard_order=None, visible_art=None) for _ in range(3)
                ] for browser in ROUTES["Web"] for state in ("cold", "warm") for direction in ("forward", "backward")
            }
        if platform == "tvOS":
            card["focus"] = {key: dict(clean=None, attempts=None, artifact="") for key in FOCUS}
    return bundle


def present(value):
    return isinstance(value, str) and bool(value.strip())


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def manifest_valid(root, data, scope, label, bundle, row):
    fields = "command fixture seed build os device network power_mode provenance"
    if (not isinstance(data, dict) or data.get("scope") != scope or data.get("claim") != label
            or any(data.get(k) != bundle[k] for k in SAMPLES) or data.get("failures") != []
            or not all(present(data.get(k)) for k in fields.split())):
        return False
    if scope != "shared":
        hz = data.get("refresh_hz")
        if (data.get("physical") is not True or data.get("release") is not True
                or not number(hz) or hz <= 0):
            return False
    if label.startswith("shared/") or (label.startswith("checks/") and label != "checks/comparison"):
        expected = {"result": row["result"]}
        return (valid_check_result(root, row.get("result"), (root / row["artifact"]).resolve())
                and json.dumps(data.get("observations"), sort_keys=True) == json.dumps(expected, sort_keys=True))
    card = bundle[scope]
    if label == "checks/comparison":
        expected = {"result": row["result"]}
        expected.update({k: card[k] for k in ("measurements", "incidents", "grid", "entries") if k in card})
    elif label.startswith(("tasks/", "focus/")):
        expected = {k: v for k, v in row.items() if k != "artifact"}
    elif label.startswith(("timings/", "costs/")):
        expected = {k: row[k] for k in SAMPLES}
    else:
        return True
    if json.dumps(data.get("observations"), sort_keys=True) != json.dumps(expected, sort_keys=True):
        return False
    if label.startswith("timings/"):
        if scope == "Web" and data.get("cpu_slowdown") != 4:
            return False
        if any(data.get(k) != row[k] for k in ("device", "route", "receiver", "metric", "state")):
            return False
    if label.startswith(("timings/", "costs/")):
        for key in REFERENCES:
            order = data.get("pair_order", {}).get(key)
            if (not isinstance(order, list) or len(order) != len(row["candidate"])
                    or order != randomized_pair_order(data["seed"], scope, label, key, len(row["candidate"]))
                    or not pair_order_is_plausibly_random(order)):
                return False
    return True


def verify_captures(root, bundle, platform, card, review_hash, owners, report):
    captures = {}
    errors = report[platform]["blockers"]
    approval = None
    high_states = {}
    for group in ("shared", "checks", "tasks", "focus", "timings", "costs"):
        rows = bundle["shared"] if group == "shared" else card.get(group, {})
        for key, row in (enumerate(rows) if group == "timings" else rows.items()):
            name = row.get("artifact")
            label = f"{group}/{key}"
            if not present(name) or Path(name).is_absolute():
                errors.append(label)
                continue
            path = (root / name).resolve()
            if not path.is_relative_to(root) or not path.is_file() or not path.stat().st_size:
                errors.append(label)
                continue
            scope = "shared" if group == "shared" else platform
            fingerprint = digest(path)

            def remember(fingerprint, evidence_kind):
                owner = (scope, label, evidence_kind)
                previous = owners.setdefault(fingerprint, owner)
                if fingerprint == review_hash or previous != owner:
                    errors.append(f"reused evidence {label}")
                    for owner_scope in (previous[0], scope):
                        if owner_scope == "shared":
                            for result in report.values():
                                result["blockers"].append("reused shared evidence")
                        elif owner_scope != platform:
                            report[owner_scope]["blockers"].append("reused evidence")

            remember(fingerprint, "manifest" if not (group == "checks" and key == "pm_record") else "approval")
            if group == "checks" and key == "pm_record":
                approval = decode(path.read_bytes())
            else:
                captures[name] = fingerprint
                result = row.get("result")
                if valid_check_result(root, result, path):
                    output_name = result["output_artifact"]
                    output_fingerprint = digest((root / output_name).resolve())
                    captures[output_name] = output_fingerprint
                    remember(output_fingerprint, "command output")
                try:
                    data = decode(path.read_bytes())
                    if not manifest_valid(root, data, scope, label, bundle, row):
                        errors.append(f"manifest {label}")
                    elif group == "timings" and row["metric"] == "input" and data["refresh_hz"] >= 120:
                        high_states.setdefault(endpoint(row), set()).add(row["state"])
                except (ValueError, TypeError, AttributeError):
                    errors.append(f"manifest {label}")
    high_refresh = {"cold", "warm"} in high_states.values()
    if card.get("high_refresh") is True and not high_refresh:
        errors.append("missing high refresh timing")
    expected = dict(platform=platform, candidate=bundle["candidate"], reviewer=card["reviewer"], pm=card["pm"],
                    decision="Pass", review_sha256=review_hash, captures=captures)
    if not isinstance(approval, dict) or any(approval.get(k) != v for k, v in expected.items()):
        errors.append("pm_record")
    return high_refresh


def distribution(values, minimum):
    if not isinstance(values, list) or not minimum <= len(values) <= MAX_PAIRS or any(
        type(v) not in (float, int) or not math.isfinite(v) or v <= 0 for v in values
    ):
        raise ValueError("invalid or insufficient samples")
    return dict(n=len(values), p50=median(values), p95=p95(values),
                worst=max(values))


def grid_passes(runs):
    if not isinstance(runs, list) or len(runs) != 3:
        return False
    for run in runs:
        if any(run.get(k) != v for k, v in GRID_SETTINGS.items()):
            return False
        if not all(type(run[k]) is int for k in ("items", "cards", "elements", "long_tasks")):
            return False
        if not (run["items"] >= 1860 and 0 < run["cards"] <= 240 and 0 < run["elements"] <= 6000
                and run["long_tasks"] >= 0 and type(run["fps"]) in (int, float)
                and math.isfinite(run["fps"]) and run["fps"] > 0
                and run["keyboard_order"] is True and run["visible_art"] is True):
            return False
    return median(r["long_tasks"] for r in runs) <= 2 and median(r["fps"] for r in runs) >= 55


def endpoint(row):
    return row["device"], row["route"], row["receiver"]


def timings(platform, card, expected, errors):
    rows = card["timings"]
    # Bound total resampling work as well as the per-distribution limit.
    if len(card["routes"]) > 32 or len(rows) > 4096 or sum(
        len(row["candidate"]) for row in rows
    ) > 100_000:
        raise ValueError("timing evidence exceeds review budget")
    routes = [endpoint(row) for row in card["routes"]]
    if len(set(routes)) != len(routes) or not all(all(map(present, r)) for r in routes):
        errors.append("invalid or duplicate route")
    primary = ROUTES[platform] if platform == "Web" else ROUTES[platform][:1]
    for device in {r[0] for r in routes}:
        if not any(r[0] == device and r[1] in primary for r in routes):
            errors.append(f"missing primary route for {device}")
    for route in ROUTES[platform]:
        if not any(r[1] == route for r in routes):
            errors.append(f"missing route {route}")
    missing = {(r["metric"], r["state"], target) for target in routes for r in expected}
    results = []
    for index, row in enumerate(rows):
        name, state = row["metric"], row["state"]
        label = f"{index} {name} {state}"
        try:
            mid, cap, minimum = LIMITS[name]
            identity = (name, state, endpoint(row))
            if identity not in missing:
                raise ValueError("duplicate or unplanned capture")
            missing.remove(identity)
            stats = {key: distribution(row[key], minimum) for key in ("candidate", "parent", "baseline")}
            results.append(dict(metric=name, **{k: row[k] for k in ("route", "device", "receiver", "artifact")},
                                state=state, **stats))
            current = stats["candidate"]
            if current["p95"] > cap or (mid and median(map(exact, row["candidate"])) > mid):
                errors.append(f"{label} absolute limit")
            for key in ("parent", "baseline"):
                compare(row, key, label, errors, timed=True)
        except (ValueError, KeyError) as exc:
            errors.append(f"{label} {exc}")
    errors.extend(f"missing {name} {state} {target}" for name, state, target in sorted(missing))
    return results


def review(root, bundle, review_hash, identity=None):
    required = template()
    owners = {}
    report = {p: dict(blockers=[]) for p in JOURNEYS}
    for platform in JOURNEYS:
        output = report[platform]
        errors = output["blockers"]
        try:
            card = bundle[platform]
            output.update({k: card.get(k) for k in ("candidate", "reviewer", "pm", "focus", "routes", "blocking_issues")})
            output["submitted_decision"] = card.get("decision")
            spec = required[platform]
            for key in ("candidate", "parent", "baseline"):
                if not re.fullmatch("[0-9a-f]{40}", bundle[key]) or bundle[key] == "0" * 40:
                    errors.append(key)
            if card["candidate"] != bundle["candidate"] or bundle["candidate"] in (bundle["baseline"], bundle["parent"]):
                errors.append("candidate mismatch or reused reference")
            if not (isinstance(identity, dict) and identity.get("clean") is True
                    and identity.get("candidate") == bundle["candidate"]
                    and identity.get("immediate_parent") == bundle["parent"]
                    and identity.get("pinned_baseline") == bundle["baseline"]
                    and present(identity.get("command")) and present(identity.get("verifier"))
                    and identity["verifier"] not in (card["pm"], card["reviewer"])):
                errors.append("independent checkout verification")
            if card.keys() != spec.keys():
                errors.append("missing or unknown platform fields")
            if platform != "Web" and card.get("oldest_supported") is not True:
                errors.append("oldest supported physical device")
            for key in ("reviewer", "pm"):
                if not present(card.get(key)):
                    errors.append(key)
            if card.get("decision") != "Pass":
                errors.append("PM decision")
            if card.get("blocking_issues") != []:
                errors.append("blocking_issues")
            items = output["issues"] = card.get("issues")
            if not isinstance(items, list) or not all(map(present, items)):
                errors.append("issues")
            unsupported = output["unsupported"] = card.get("unsupported")
            if not isinstance(unsupported, list) or any(
                not isinstance(item, dict) or set(item) != {"device", "route", "receiver", "capability"}
                or item["capability"] not in ("position", "gapless", "sample_rate")
                or endpoint(item) not in map(endpoint, card["routes"]) for item in unsupported
            ):
                errors.append("unsupported")
            if card["incidents"].keys() != spec["incidents"].keys():
                errors.append("missing or unknown incident")
            measurements(platform, card, spec, errors)
            for group, names in ((bundle["shared"], required["shared"]), (card["checks"], spec["checks"])):
                for key in set(names) | group.keys():
                    row = group.get(key, {})
                    is_pm_record = group is card["checks"] and key == "pm_record"
                    fields = {"decision", "artifact"} if is_pm_record else {"decision", "result", "artifact"}
                    if set(row) != fields or row.get("decision") != "Pass" or (
                        not is_pm_record and not valid_check_result(root, row.get("result"), (root / row.get("artifact", "")).resolve())
                    ):
                        errors.append(key)
            for key in ZERO.split():
                count = card["incidents"].get(key)
                if type(count) is not int or count != 0:
                    errors.append(key)
            if platform == "Web":
                output["grid"] = card["grid"]
                output["entries"] = card["entries"]
                for key in spec["grid"]:
                    if not grid_passes(card["grid"].get(key)):
                        errors.append(f"GRID {key}")
                for key, limit in WEB_LIMITS.items():
                    value = card["entries"].get(key)
                    if type(value) is not int or not 0 < value <= limit:
                        errors.append(key)
            output["tasks"] = tasks = card["tasks"]
            for key in spec["tasks"].keys() | tasks.keys():
                row = tasks.get(key, {})
                n, ok, bad = (row.get(k) for k in ("attempted", "unassisted", "destructive"))
                if not (all(type(v) is int for v in (n, ok, bad)) and n >= 12 and
                        9 * n <= 10 * ok <= 10 * n and bad == 0):
                    errors.append(key)
            if platform == "tvOS":
                for key in FOCUS:
                    row = card["focus"].get(key, {})
                    if any(type(row.get(k)) is not int or row[k] != 20 for k in ("clean", "attempts")):
                        errors.append(key)
            output["timings_ms"] = timings(platform, card, spec["timings"], errors)
            output["verified_high_refresh"] = verify_captures(root, bundle, platform, card, review_hash, owners, report)
        except (KeyError, TypeError, AttributeError, OSError, ValueError, RuntimeError, OverflowError) as exc:
            errors.append(f"missing or malformed evidence ({type(exc).__name__})")
    coverage = any(c.get("verified_high_refresh") and not c["blockers"] for c in report.values())
    for output in report.values():
        if not coverage:
            output["blockers"].append("missing high refresh coverage")
        output["decision"] = "Hold" if output["blockers"] else "Pass"
    return report


def unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate field")
    return obj


def precise_float(token):
    value = float(token)
    if not math.isfinite(value) or Decimal(token) != Decimal(str(value)):
        raise ValueError("nonfinite or imprecise number")
    return value


def decode(raw):
    return json.loads(raw, object_pairs_hook=unique_object, parse_float=precise_float,
                      parse_constant=precise_float)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--template", action="store_true")
    group.add_argument("bundle", nargs="?", type=Path)
    parser.add_argument("--identity", type=Path)
    args = parser.parse_args()
    if args.template:
        print(json.dumps(template(), indent=2))
        return 0
    try:
        raw = args.bundle.read_bytes()
        data = decode(raw)
        identity = None
        if args.identity and not args.identity.resolve().is_relative_to(args.bundle.resolve().parent):
            identity = decode(args.identity.read_bytes())
        report = review(args.bundle.resolve().parent, data, hashlib.sha256(raw).hexdigest(), identity)
        print(json.dumps(report, indent=2, allow_nan=False))
    except (ValueError, OSError, OverflowError, RecursionError) as exc:
        parser.error(str(exc))
    return int(any(card["blockers"] for card in report.values()))


if __name__ == "__main__":
    raise SystemExit(main())
