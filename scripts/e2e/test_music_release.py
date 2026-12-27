"""Synthetic CLI regression checks. No device results are persisted."""
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("music_release.py")
PLATFORMS = ("iPhone", "iPad", "Web", "tvOS")


class ReleaseCheck(unittest.TestCase):
    def run_cli(self, arg, expected):
        result = subprocess.run([sys.executable, "-B", SCRIPT, arg], capture_output=True, text=True)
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
        self.path = Path(directory.name) / "review.json"
        self.bundle = self.run_cli("--template", 0)
        self.bundle.update(candidate="a"*40, baseline="b"*40, parent="c"*40)
        self.approvals = {}

        def capture(row, index):
            name = f"capture-{len(listed)}.txt"
            listed.append(name)
            raw = f"synthetic only {name}".encode()
            self.path.with_name(name).write_bytes(raw)
            row["artifact"] = name
            index[name] = hashlib.sha256(raw).hexdigest()

        listed = []
        shared = {}
        for row in self.bundle["shared"].values():
            row.update(decision="Pass")
            capture(row, shared)
        for platform in PLATFORMS:
            card = self.bundle[platform]
            card.update(candidate="a"*40, decision="Pass", pm="test", reviewer="qa",
                        issues=[], unsupported=[], blocking_issues=[])
            card["incidents"] = dict.fromkeys(card["incidents"], 0)
            if platform == "Web":
                for runs in card["grid"].values():
                    for run in runs:
                        run.update(items=1860, cards=240, elements=6000, long_tasks=2, fps=55,
                                   keyboard_order=True, visible_art=True)
                card["entries"] = dict(main_gzip_bytes=347456, offline_gzip_bytes=80137,
                                       main_assets=5, offline_assets=4)
            index = shared.copy()
            self.approvals[platform] = dict(platform=platform, candidate=card["candidate"], pm="test",
                                            decision="Pass", captures=index)
            for key, row in card["checks"].items():
                row.update(decision="Pass")
                if key == "pm_record":
                    row["artifact"] = platform + ".json"
                else:
                    capture(row, index)
            for row in card["tasks"].values():
                row.update(attempted=12, unassisted=11, destructive=0)
                capture(row, index)
            for row in card.get("focus", {}).values():
                row.update(clean=20, attempts=20)
                capture(row, index)
            for row in card["routes"] + card["timings"]:
                row.update(device=platform + "-1", receiver=row["route"] + "-1")
            for row in card["timings"]:
                capture(row, index)
                for key in ("candidate", "baseline", "parent"):
                    row[key] = [100] * (100 if row["metric"].startswith("search") else 30)

    def test_independent_veto(self):
        self.assertEqual(set(self.evaluate(0)), set(PLATFORMS))
        self.bundle["tvOS"]["focus"]["movie_requests"]["clean"] = 19
        result = self.evaluate()
        self.assertEqual(result["tvOS"]["blockers"], ["movie_requests"])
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
        result = self.evaluate()
        for platform in ("Web", "iPhone"):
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

    def test_counts_and_missing_evidence(self):
        self.bundle["iPhone"]["tasks"]["call"]["unassisted"] = 10
        self.bundle["iPad"]["tasks"]["pointer"]["destructive"] = 1
        self.bundle["Web"]["checks"]["JS"]["artifact"] = "missing"
        del self.bundle["tvOS"]
        self.assertTrue(all(card["blockers"] for card in self.evaluate().values()))

    def test_tails_pairs_and_timeouts(self):
        rows = self.bundle["Web"]["timings"]
        rows[0]["candidate"][-1] = 500
        self.assertEqual(self.evaluate(0)["Web"]["timings_ms"][0]["candidate"]["worst"], 500)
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
        self.assertEqual(result["iPad"]["blockers"], ["dropped_samples"])
        self.assertEqual(result["Web"]["blockers"], ["main_gzip_bytes"])

    def test_grid_all_directions_and_states(self):
        grid = self.bundle["Web"]["grid"]
        grid["cold_forward"][0].update(fps=40, long_tasks=5)
        self.evaluate(0)
        grid["cold_forward"][1]["fps"] = 54
        grid["cold_backward"][1]["cards"] += 1
        grid["warm_backward"].pop()
        grid["warm_forward"][2]["visible_art"] = False
        self.assertCountEqual(self.evaluate()["Web"]["blockers"], [f"GRID {k}" for k in grid])

    def test_shared_failure_blocks_all(self):
        self.bundle["shared"]["make_check"]["decision"] = "Hold"
        self.assertTrue(all("make_check" in card["blockers"] for card in self.evaluate().values()))
