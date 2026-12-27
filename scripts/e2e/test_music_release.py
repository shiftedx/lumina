"""Synthetic CLI regression checks. No device results are persisted."""
import hashlib
import json
import random
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("music_release.py")
PLATFORMS = ("iPhone", "iPad", "Web", "tvOS")


def successful_result(claim, output_artifact):
    output = f"synthetic command output for {claim}".encode()
    return dict(status="pass", summary=f"{claim} completed", output_artifact=output_artifact,
                output_sha256=hashlib.sha256(output).hexdigest()), output


def pair_order(seed, scope, claim, reference, count):
    rng = random.Random(f"{seed}:{scope}:{claim}:{reference}")
    span = max(1, count // 6)
    candidate_count = count // 2 + rng.randint(-span, span)
    order = ["candidate-first"] * candidate_count + ["reference-first"] * (count - candidate_count)
    rng.shuffle(order)
    return order


class ReleaseCheck(unittest.TestCase):
    def run_cli(self, arg, expected):
        result = subprocess.run([sys.executable, "-B", SCRIPT, arg, "--identity", self.identity], capture_output=True, text=True)
        self.assertEqual(result.returncode, expected, result.stderr or result.stdout[:500])
        return json.loads(result.stdout)

    def evaluate(self, expected=1):
        self.path.write_text(json.dumps(self.bundle))
        for platform in PLATFORMS:
            if platform in self.bundle:
                approval = self.approvals[platform]
                approval["review_sha256"] = hashlib.sha256(self.path.read_bytes()).hexdigest()
                self.path.with_name(platform + ".json").write_text(json.dumps(approval))
        return self.run_cli(self.path, expected)

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "submission" / "review.json"
        self.path.parent.mkdir()
        self.identity = Path(directory.name) / "verification.json"
        self.identity.write_text(json.dumps(dict(candidate="a"*40, immediate_parent="c"*40,
                                                pinned_baseline="b"*40, clean=True,
                                                verifier="independent", command="synthetic-check")))
        self.bundle = self.run_cli("--template", 0)
        self.bundle.update(candidate="a"*40, baseline="b"*40, parent="c"*40)
        self.approvals = {}

        def capture(row, index, scope, claim):
            name = f"capture-{len(listed)}.txt"
            listed.append(name)
            manifest = dict(scope=scope, claim=claim, command="synthetic-test", fixture="synthetic",
                            seed="42", build="test", os="test", network="LAN", power_mode="normal",
                            provenance="synthetic only", failures=[], candidate="a"*40, parent="c"*40, baseline="b"*40,
                            device=scope+"-1", release=True, physical=True, refresh_hz=120)
            if scope == "Web":
                manifest["cpu_slowdown"] = 4
            if "metric" in row:
                manifest.update({k: row[k] for k in ("metric", "state", "route", "receiver")})
            if claim.startswith(("timings/", "costs/")):
                manifest["observations"] = {k: row[k] for k in ("candidate", "parent", "baseline")}
                manifest["pair_order"] = {
                    key: pair_order(manifest["seed"], scope, claim, key, len(row[key]))
                    for key in ("parent", "baseline")}
            elif claim.startswith("shared/") or (claim.startswith("checks/") and claim != "checks/comparison"):
                manifest["observations"] = {"result": row["result"]}
            elif claim == "checks/comparison":
                manifest["observations"] = dict(result=row["result"], **{
                    k: card[k] for k in ("measurements", "incidents", "grid", "entries") if k in card
                })
            elif claim.startswith(("tasks/", "focus/")):
                manifest["observations"] = {k: v for k, v in row.items() if k != "artifact"}
            raw = json.dumps(manifest).encode()
            self.path.with_name(name).write_bytes(raw)
            row["artifact"] = name
            index[name] = hashlib.sha256(raw).hexdigest()

        listed = []

        def attach_result(row, claim, index):
            name = f"output-{len(listed)}.txt"
            result, output = successful_result(claim, name)
            self.path.with_name(name).write_bytes(output)
            row["result"] = result
            index[name] = hashlib.sha256(output).hexdigest()

        shared = {}
        for key, row in self.bundle["shared"].items():
            row.update(decision="Pass")
            attach_result(row, f"shared/{key}", shared)
            capture(row, shared, "shared", f"shared/{key}")
        for platform in PLATFORMS:
            card = self.bundle[platform]
            card.update(candidate="a"*40, decision="Pass", pm="test", reviewer="qa",
                        issues=[], unsupported=[], blocking_issues=[])
            card["incidents"] = dict.fromkeys(card["incidents"], 0)
            card.update(oldest_supported=True, high_refresh=True)
            card["measurements"] = dict.fromkeys(card["measurements"], 1)
            card["measurements"].update(callback_p99_fraction=0.49, frames_within_two_periods_pct=99,
                                        memory_cycles=20, idle_seconds=60, memory_soaks=3, power_minutes=30,
                                        reduced_power_minutes=30, soak_minutes=30, release_soak_minutes=60,
                                        members=6)
            for cost in card["costs"].values():
                cost.update(candidate=[100]*30, parent=[100]*30, baseline=[100]*30,
                            paired_bootstrap_95_pct=dict(parent=[0, 0], baseline=[0, 0]))
            if platform == "Web":
                for runs in card["grid"].values():
                    for run in runs:
                        run.update(items=1860, cards=240, elements=6000, long_tasks=2, fps=55,
                                   keyboard_order=True, visible_art=True)
                card["entries"] = dict(main_gzip_bytes=347456, offline_gzip_bytes=80137,
                                       main_assets=5, offline_assets=4)
            index = shared.copy()
            self.approvals[platform] = dict(platform=platform, candidate=card["candidate"], reviewer="qa", pm="test",
                                            decision="Pass", captures=index)
            for key, row in card["costs"].items():
                capture(row, index, platform, f"costs/{key}")
            for key, row in card["checks"].items():
                row.update(decision="Pass")
                if key == "pm_record":
                    row["artifact"] = platform + ".json"
                else:
                    attach_result(row, f"{platform}/checks/{key}", index)
                    capture(row, index, platform, f"checks/{key}")
            for key, row in card["tasks"].items():
                row.update(attempted=12, unassisted=11, destructive=0)
                capture(row, index, platform, f"tasks/{key}")
            for key, row in card.get("focus", {}).items():
                row.update(clean=20, attempts=20)
                capture(row, index, platform, f"focus/{key}")
            for row in card["routes"] + card["timings"]:
                row.update(device=platform + "-1", receiver=row["route"] + "-1")
            for i, row in enumerate(card["timings"]):
                row["paired_bootstrap_95_pct"] = dict(parent=[0, 0], baseline=[0, 0])
                for key in ("candidate", "baseline", "parent"):
                    row[key] = [100] * (100 if row["metric"].startswith("search") else 30)
                capture(row, index, platform, f"timings/{i}")

    def rewrite(self, platform, row, edit):
        path = self.path.with_name(row["artifact"])
        data = json.loads(path.read_bytes())
        edit(data)
        path.write_text(json.dumps(data))
        self.approvals[platform]["captures"][path.name] = hashlib.sha256(path.read_bytes()).hexdigest()

    def sync_web(self, row):
        if row is self.bundle["Web"]["checks"]["comparison"]:
            source = self.bundle["Web"]
            self.rewrite("Web", row, lambda data: data.update(observations=dict(
                result=row["result"], **{key: source[key] for key in ("measurements", "incidents", "grid", "entries")})))
            return
        elif "decision" in row:
            fields, source = ("result",), row
        else:
            fields, source = ("candidate", "parent", "baseline"), row
        self.rewrite("Web", row, lambda data: data.update(observations={k: source[k] for k in fields}))

    def test_independent_veto(self):
        self.assertEqual(set(self.evaluate(0)), set(PLATFORMS))
        self.bundle["tvOS"]["focus"]["movie_requests"]["clean"] = 19
        result = self.evaluate()
        self.assertIn("movie_requests", result["tvOS"]["blockers"])
        for platform in PLATFORMS[:-1]:
            self.assertFalse(result[platform]["blockers"])

    def test_aliased_and_copied_evidence(self):
        source = self.bundle["iPad"]["checks"]["privacy"]["artifact"]
        target = self.bundle["Web"]["tasks"]["return_row"]["artifact"]
        self.path.with_name(target).write_bytes(self.path.with_name(source).read_bytes())
        self.path.with_name("alias").symlink_to(self.path)
        self.bundle["iPhone"]["checks"]["sound"]["artifact"] = "alias"
        self.bundle["tvOS"]["checks"]["device"]["artifact"] = self.path.name
        for card in self.evaluate().values():
            self.assertIn("reused evidence", str(card["blockers"]))
            self.assertEqual(card["decision"], "Hold")
            self.assertEqual(card["submitted_decision"], "Pass")

    def test_approval_binding(self):
        self.evaluate(0)
        self.bundle["iPad"]["issues"].append("changed after approval")
        self.path.write_text(json.dumps(self.bundle))
        self.assertTrue(all("pm_record" in c["blockers"] for c in self.run_cli(self.path, 1).values()))
        self.approvals["Web"]["platform"] = "tvOS"
        self.approvals["iPhone"]["captures"].clear()
        self.approvals["iPad"]["reviewer"] = "other-reviewer"
        result = self.evaluate()
        for platform in ("Web", "iPhone", "iPad"):
            self.assertIn("pm_record", result[platform]["blockers"])

    def test_route_matrix(self):
        phone = self.bundle["iPhone"]
        phone["routes"].pop()
        phone["timings"] = [r for r in phone["timings"] if r["route"] != "chromecast"]
        self.bundle["iPad"]["routes"].append(dict(device="second", route="local", receiver="second"))
        self.bundle["tvOS"]["routes"].append(dict(device="tvOS-1", route="hdmi", receiver="second"))
        web = self.bundle["Web"]["timings"]
        web[0].update(state=web[1]["state"])
        result = self.evaluate()
        self.assertIn("missing route chromecast", result["iPhone"]["blockers"])
        for platform in ("iPad", "tvOS"):
            self.assertIn("second", str(result[platform]["blockers"]))
        self.assertIn("duplicate", str(result["Web"]["blockers"]))

    def test_scenario_matrix_and_sampling_budget(self):
        phone = self.bundle["iPhone"]
        phone["timings"] = [row for row in phone["timings"] if not (
            row["route"] == "bluetooth" and row["metric"] == "search_250000" and row["state"] == "cold")]
        del self.bundle["tvOS"]["costs"]["lyrics_reduced_energy_joules"]
        self.bundle["Web"]["grid"]["chromium_warm_backward"][0]["cpu_slowdown"] = 1
        self.bundle["iPad"]["timings"][0]["candidate"] = [100]*1001
        result = self.evaluate()
        for platform, reason in (("iPhone", "missing search_250000 cold"), ("tvOS", "missing or unknown costs"),
                                 ("Web", "GRID chromium_warm_backward"), ("iPad", "invalid or insufficient")):
            self.assertIn(reason, str(result[platform]["blockers"]))

    def test_counts_and_missing_evidence(self):
        self.bundle["iPhone"]["tasks"]["call"]["unassisted"] = 10
        self.bundle["iPad"]["tasks"]["pointer"]["destructive"] = 1
        self.bundle["Web"]["checks"]["JS"]["artifact"] = "missing"
        del self.bundle["tvOS"]
        self.assertTrue(all(card["blockers"] for card in self.evaluate().values()))

    def test_tails_pairs_and_timeouts(self):
        rows = self.bundle["Web"]["timings"]
        rows[0]["candidate"][-1] = 500
        self.sync_web(rows[0])
        self.assertEqual(self.evaluate()["Web"]["timings_ms"][0]["candidate"]["worst"], 500)
        rows[0]["candidate"][-2] = 101
        rows[1]["parent"] = [94]*30
        rows[2]["baseline"] = [94]*30
        rows[3]["candidate"][0] = None
        next(r for r in rows if r["metric"] == "search_50000")["candidate"].pop()
        errors = str(self.evaluate()["Web"]["blockers"])
        for reason in ("absolute limit", "vs parent", "vs baseline", "invalid", "search_50000"):
            self.assertIn(reason, errors)

    def test_invariants_and_proposed_web_target(self):
        self.bundle["iPad"]["incidents"]["dropped_samples"] = 1
        self.bundle["Web"]["entries"]["main_gzip_bytes"] += 1
        result = self.evaluate()
        self.assertIn("dropped_samples", result["iPad"]["blockers"])
        self.assertIn("main_gzip_bytes", result["Web"]["blockers"])

    def test_grid_all_directions_and_states(self):
        grid = self.bundle["Web"]["grid"]
        grid["safari_cold_forward"][0].update(fps=40, long_tasks=5)
        self.sync_web(self.bundle["Web"]["checks"]["comparison"])
        self.evaluate(0)
        grid["safari_cold_forward"][1]["fps"] = 54
        grid["safari_cold_backward"][1]["cards"] += 1
        grid["safari_warm_backward"].pop()
        grid["safari_warm_forward"][2]["visible_art"] = False
        self.sync_web(self.bundle["Web"]["checks"]["comparison"])
        self.assertCountEqual(self.evaluate()["Web"]["blockers"], [f"GRID {k}" for k in grid if k.startswith("safari")])

    def test_shared_failure_blocks_all(self):
        self.bundle["shared"]["make_check"]["decision"] = "Hold"
        self.assertTrue(all("make_check" in card["blockers"] for card in self.evaluate().values()))

    def test_uncertainty_and_resource_regression(self):
        rows = self.bundle["Web"]["timings"]
        rows[0]["paired_bootstrap_95_pct"]["parent"] = [3, 5.001]
        rows[1]["paired_bootstrap_95_pct"]["baseline"] = [3, 2]
        del rows[2]["paired_bootstrap_95_pct"]
        costs = self.bundle["Web"]["costs"]
        costs["bytes"]["candidate"] = [106]*30
        costs["energy_joules"]["paired_bootstrap_95_pct"]["baseline"] = [False, 5]
        errors = str(self.evaluate()["Web"]["blockers"])
        for reason in ("0 input cold invalid", "1 input warm invalid", "2 first_lan_cold cold invalid",
                       "bytes regression", "energy_joules invalid"):
            self.assertIn(reason, errors)

    def test_aligned_resampling_and_hidden_tail(self):
        card = self.bundle["Web"]
        for row in (card["timings"][0], card["costs"]["bytes"]):
            for key in ("candidate", "parent", "baseline"):
                row[key] = [10]*29 + [90]
            self.sync_web(row)
        self.evaluate(0)
        for row in (card["timings"][0], card["costs"]["bytes"]):
            row["baseline"][-1] = 10
            self.sync_web(row)
        errors = self.evaluate()["Web"]["blockers"]
        for label in ("0 input cold", "bytes"):
            self.assertIn(f"{label} invalid or inconclusive interval vs baseline [0.0, 800.0]", errors)
        self.assertEqual(errors, self.evaluate()["Web"]["blockers"])

    def test_raw_binding_with_rehashed_captures(self):
        self.rewrite("Web", self.bundle["Web"]["timings"][0], lambda d: d.pop("observations"))
        self.rewrite("tvOS", self.bundle["tvOS"]["timings"][0], lambda d: d.update(parent="d"*40))
        self.bundle["iPad"]["costs"]["bytes"]["candidate"][0] = 99
        self.bundle["iPhone"]["timings"][0]["parent"][0] = 99
        for card in self.evaluate().values():
            self.assertIn("manifest", str(card["blockers"]))

    def test_generic_check_requires_bound_result(self):
        check = self.bundle["iPhone"]["checks"]["sound"]
        self.rewrite("iPhone", check, lambda data: data.update(observations={}))
        result = self.evaluate()
        self.assertIn("manifest checks/sound", result["iPhone"]["blockers"])

        output = self.path.with_name(check["result"]["output_artifact"])
        output.write_text("tampered command output")
        self.assertIn("sound", self.evaluate()["iPhone"]["blockers"])

        check["result"] = dict(status="pass", summary="", output_artifact="output-0.txt", output_sha256="a" * 64)
        self.rewrite("iPhone", check, lambda data: data.update(observations={"result": check["result"]}))
        self.assertIn("sound", self.evaluate()["iPhone"]["blockers"])

    def test_result_outputs_are_approved_and_independent_evidence(self):
        check = self.bundle["iPhone"]["checks"]["sound"]
        output_name = check["result"]["output_artifact"]
        self.approvals["iPhone"]["captures"].pop(output_name)
        self.assertIn("pm_record", self.evaluate()["iPhone"]["blockers"])
        self.approvals["iPhone"]["captures"][output_name] = check["result"]["output_sha256"]

        check = self.bundle["iPhone"]["checks"]["privacy"]
        source = self.bundle["iPhone"]["checks"]["sound"]
        check["result"].update(output_artifact=source["result"]["output_artifact"],
                               output_sha256=source["result"]["output_sha256"])
        self.rewrite("iPhone", check, lambda data: data.update(observations={"result": check["result"]}))
        self.assertIn("reused evidence", str(self.evaluate()["iPhone"]["blockers"]))

        old_output = check["result"]["output_artifact"]
        check["result"].update(output_artifact=source["artifact"],
                               output_sha256=self.approvals["iPhone"]["captures"][source["artifact"]])
        self.approvals["iPhone"]["captures"].pop(old_output)
        self.rewrite("iPhone", check, lambda data: data.update(observations={"result": check["result"]}))
        self.assertIn("reused evidence", str(self.evaluate()["iPhone"]["blockers"]))

    def test_pair_order_is_seeded_and_accepts_odd_counts(self):
        row = self.bundle["Web"]["timings"][0]
        for key in ("candidate", "parent", "baseline"):
            row[key] = [100] * 31

        def sync_pair_order(data):
            data["observations"] = {key: row[key] for key in ("candidate", "parent", "baseline")}
            data["pair_order"] = {
                key: pair_order(data["seed"], "Web", "timings/0", key, 31)
                for key in ("parent", "baseline")
            }

        self.rewrite("Web", row, sync_pair_order)
        self.assertFalse(self.evaluate(0)["Web"]["blockers"])

        self.rewrite("Web", row, lambda data: data["pair_order"].update(parent=["candidate-first"] * 31))
        self.assertIn("manifest timings/0", self.evaluate()["Web"]["blockers"])

    def test_unsubstantiated_high_refresh_blocks_every_platform(self):
        for platform in PLATFORMS:
            self.bundle[platform]["high_refresh"] = platform == "iPhone"
            for row in self.bundle[platform]["timings"]:
                self.rewrite(platform, row, lambda data: data.update(refresh_hz=60))
        for card in self.evaluate().values():
            self.assertIn("missing high refresh coverage", card["blockers"])

    def test_contradictory_pass(self):
        card = self.bundle["iPad"]
        card["incidents"].update(callback_allocations=1, unknown=0)
        card["measurements"].update(callback_p99_fraction=0.5, retained_growth_mib=5.01,
                                    workers=True, power_minutes=29, buffered_mib=129)
        del card["costs"]["requests"]
        errors = self.evaluate()["iPad"]["blockers"]
        for name in ("callback_allocations", "missing or unknown incident", "callback_p99_fraction",
                     "retained_growth_mib", "workers", "power_minutes", "buffered_mib",
                     "missing or unknown costs"):
            self.assertIn(name, errors)

    def test_hardware_and_manifests_even_with_matching_hashes(self):
        phone = self.bundle["iPhone"]
        phone["unsupported"] = [dict(phone["routes"][1], capability="position")]
        self.evaluate(0)
        phone["unsupported"] = ["physical hardware missing"]
        for platform in ("iPad", "tvOS", "Web"):
            name = self.bundle[platform]["timings"][0]["artifact"]
            path = self.path.with_name(name)
            data = json.loads(path.read_bytes())
            if platform == "iPad":
                data["physical"] = False
            elif platform == "Web":
                del data["pair_order"]
            else:
                data = name
            path.write_text(json.dumps(data))
            self.approvals[platform]["captures"][name] = hashlib.sha256(path.read_bytes()).hexdigest()
        for platform, result in self.evaluate().items():
            self.assertIn("unsupported" if platform == "iPhone" else "manifest timings/0",
                          result["blockers"])

    def test_independent_checkout(self):
        record = json.loads(self.identity.read_bytes())
        for change in (dict(clean=False), dict(immediate_parent="d"*40), dict(pinned_baseline="e"*40),
                       dict(candidate="f"*40), dict(verifier="qa")):
            self.identity.write_text(json.dumps(record | change))
            for result in self.evaluate().values():
                self.assertIn("independent checkout verification", result["blockers"])

    def test_untrusted_identity_and_imprecise_numbers(self):
        self.evaluate(0)
        self.identity = self.identity.rename(self.path.with_name("verification.json"))
        for result in self.evaluate().values():
            self.assertIn("independent checkout verification", result["blockers"])
        self.identity = self.identity.rename(self.path.parent.parent / "verification.json")
        for token in ("0.490000000000000000001", "1e-999", "NaN"):
            raw = json.dumps(self.bundle).replace("0.49", token, 1).encode()
            self.path.write_bytes(raw)
            for platform, approval in self.approvals.items():
                approval["review_sha256"] = hashlib.sha256(raw).hexdigest()
                self.path.with_name(platform + ".json").write_text(json.dumps(approval))
            result = subprocess.run([sys.executable, "-B", SCRIPT, self.path, "--identity", self.identity],
                                    capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("imprecise", result.stderr)

    def test_comparison_boundaries(self):
        card = self.bundle["Web"]
        row = card["timings"][0]
        row.update(candidate=[5.5]*30, baseline=[5]*30, parent=[5]*30,
                   paired_bootstrap_95_pct=dict(parent=[10, 10], baseline=[10, 10]))
        card["costs"]["bytes"].update(candidate=[105]*30, paired_bootstrap_95_pct=dict(
            parent=[5, 5], baseline=[5, 5]))
        card["measurements"].update(retained_growth_mib=-1, buffered_mib=256)
        for item in (row, card["costs"]["bytes"], card["checks"]["comparison"]):
            self.sync_web(item)
        self.evaluate(0)
        row["candidate"][0] = 0
        card["costs"]["requests"]["parent"] = 100.5
        card["checks"]["DSP"]["callback_allocations"] = 1
        errors = str(self.evaluate()["Web"]["blockers"])
        for reason in ("invalid or insufficient", "requests", "DSP"):
            self.assertIn(reason, errors)
