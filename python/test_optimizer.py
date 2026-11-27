"""Independent exactness, boundary, validation and subprocess protocol checks."""
from copy import deepcopy
from datetime import datetime
from pathlib import Path
import json
import math
import random
import subprocess
import sys
import unittest

from optimizer import MAX_INPUT_BYTES, OptimizationError, SAFE_INTEGER, optimize_jobs

NOW = "2026-10-31T15:30:00+09:00"
OPTIONS = {"now": NOW, "dailyAvailableHours": 4, "todayRemainingHours": 2}
SCRIPT = Path(__file__).with_name("optimizer.py")


def job(identity, hours=1, score=1, day="2026-11-01", clock="12:00"):
    return {"id": identity, "company": identity, "position": "개발자", "deadlineDate": day,
            "deadlineTime": clock, "estimatedHours": hours, "priorityScore": score}


class SolverTests(unittest.TestCase):
    def assert_invalid(self, candidates, options=OPTIONS):
        with self.assertRaises(OptimizationError) as caught:
            optimize_jobs(candidates, options)
        self.assertEqual(caught.exception.code, "INVALID_INPUT")

    def test_exact_search_beats_both_score_and_density_greedy(self):
        result = optimize_jobs([job("a", 4, 7), job("b", 3, 5), job("c", 3, 5)], OPTIONS)
        self.assertEqual(result["recommendedIds"], ["b", "c"])
        self.assertEqual(result["totalScore"], 10)
        self.assertEqual(result["totalHours"], 6)
        self.assertGreater(result["stats"]["prunedNodes"], 0)
        self.assertEqual(result["excluded"], [{"id": "a", "reason": "lower-total-score"}])

    def test_every_deadline_prefix_and_checkpoints(self):
        result = optimize_jobs([job("early-a", 2, 8, "2026-10-31", "19:00"),
                                job("early-b", 2, 9, "2026-10-31", "19:00"), job("late", 2, 7)],
                               {**OPTIONS, "todayRemainingHours": 3, "dailyAvailableHours": 3})
        self.assertEqual(result["recommendedIds"], ["early-b", "late"])
        self.assertEqual(result["totalScore"], 16)
        self.assertEqual(result["checkpoints"], [
            {"deadlineDate": "2026-10-31", "deadlineTime": "19:00", "capacityHours": 3,
             "requiredHours": 2, "allRequiredHours": 4},
            {"deadlineDate": "2026-11-01", "deadlineTime": "12:00", "capacityHours": 6,
             "requiredHours": 4, "allRequiredHours": 6},
        ])

    def test_explicit_timezone_and_intraday_deadline_cap(self):
        result = optimize_jobs([job("fits", 1, 2, "2026-11-01", "01:00"),
                                job("too-long", 2, 9, "2026-11-01", "01:00")],
                               {"now": "2026-10-31T14:00:00Z", "todayRemainingHours": 0.5, "dailyAvailableHours": 8})
        self.assertEqual(result["recommendedIds"], ["fits"])
        self.assertEqual(result["checkpoints"][0]["capacityHours"], 1.5)
        self.assertEqual(result["excluded"], [{"id": "too-long", "reason": "insufficient-time"}])

    def test_today_budget_cannot_exceed_remaining_wall_clock(self):
        result = optimize_jobs([job("a", 1, 1, "2026-11-01", None)],
                               {"now": "2026-10-31T23:30:00+09:00", "todayRemainingHours": 8, "dailyAvailableHours": 8})
        self.assertEqual(result["totalScore"], 0)
        self.assertEqual(result["checkpoints"][0]["capacityHours"], 0.5)

    def test_null_time_remains_null_and_excludes_its_entire_day(self):
        candidates = [job("date-only", 3, 8, "2026-11-01", None), job("timed", 3, 7)]
        result = optimize_jobs(candidates, OPTIONS)
        self.assertEqual(result["recommendedIds"], ["timed"])
        self.assertEqual(result["checkpoints"][0]["deadlineTime"], None)
        self.assertEqual(result["checkpoints"][0]["capacityHours"], 2)
        self.assertIsNone(candidates[0]["deadlineTime"])

    def test_leap_and_year_boundary(self):
        for candidate, settings, expected in [
            (job("leap", 3, 10, "2028-03-01", None),
             {"now": "2028-02-28T23:00:00+09:00", "todayRemainingHours": 1, "dailyAvailableHours": 2}, 3),
            (job("year", 4, 1, "2027-01-02", None),
             {"now": "2026-12-31T23:00:00+09:00", "todayRemainingHours": 1, "dailyAvailableHours": 3}, 4),
        ]:
            with self.subTest(identity=candidate["id"]):
                self.assertEqual(optimize_jobs([candidate], settings)["totalHours"], expected)

    def test_seconds_are_rounded_without_misreporting_not_yet_passed_deadlines(self):
        result = optimize_jobs([job("passed", 1, 50, "2026-10-31", "15:29"),
                                job("now", 1, 50, "2026-10-31", "15:30"),
                                job("minute", 1 / 60, 2, "2026-10-31", "15:31")],
                               {**OPTIONS, "now": "2026-10-31T15:30:30+09:00"})
        self.assertEqual(result["recommendedIds"], [])
        self.assertEqual([item["reason"] for item in result["excluded"]],
                         ["deadline-passed", "deadline-passed", "insufficient-time"])

    def test_minute_precision_and_rounding_across_midnight(self):
        result = optimize_jobs([job("minute", 1 / 60, 2, "2026-11-01", "00:01")],
                               {"now": "2026-10-31T23:59:59.999+09:00", "todayRemainingHours": 8, "dailyAvailableHours": 1})
        self.assertEqual(result["totalHours"], 1 / 60)
        self.assertEqual(result["checkpoints"][0]["capacityHours"], 1 / 60)

    def test_exact_capacity_zero_availability_and_independent_today_setting(self):
        self.assertEqual(optimize_jobs([job("a", 2, 1, "2026-10-31", "18:00")],
                                      {**OPTIONS, "dailyAvailableHours": 0})["totalHours"], 2)
        self.assertEqual(optimize_jobs([job("a")], {**OPTIONS, "dailyAvailableHours": 0, "todayRemainingHours": 0})["totalScore"], 0)

    def test_ties_choose_less_work_then_stable_ids_and_ignore_zero_scores(self):
        candidates = [job("b", 6, 10), job("a", 6, 10), job("c", 5, 10), job("zero", 1, 0)]
        self.assertEqual(optimize_jobs(candidates, OPTIONS)["recommendedIds"], ["c"])
        for data in [candidates[:2], candidates[:2][::-1]]:
            self.assertEqual(optimize_jobs(data, OPTIONS)["recommendedIds"], ["a"])
        self.assertEqual(optimize_jobs([job("zero", 1, 0)], OPTIONS)["recommendedIds"], [])
        self.assertEqual(optimize_jobs([], OPTIONS)["checkpoints"], [])

    def test_tie_order_matches_javascript_utf16_order_for_non_bmp_ids(self):
        data = [job("\ue000", 2, 3, "2026-10-31", "18:00"), job("\U00010000", 2, 3, "2026-10-31", "18:00")]
        self.assertEqual(optimize_jobs(data, OPTIONS)["recommendedIds"], ["\U00010000"])

    def test_large_safe_scores_do_not_lose_the_single_point_optimum(self):
        data = [job("a", 4, 4_503_599_627_370_495), job("b", 3, 2_251_799_813_685_247), job("c", 3, 2_251_799_813_685_249)]
        self.assertEqual(sum(item["priorityScore"] for item in data), SAFE_INTEGER)
        result = optimize_jobs(data, OPTIONS)
        self.assertEqual(result["recommendedIds"], ["b", "c"])
        self.assertEqual(result["totalScore"], 4_503_599_627_370_496)

    def test_no_partial_result_when_node_or_candidate_limit_is_exceeded(self):
        for data, settings in [([job("a")], {**OPTIONS, "maxNodes": 1}),
                               ([job(str(index)) for index in range(201)], OPTIONS)]:
            with self.subTest(count=len(data)):
                with self.assertRaises(OptimizationError) as caught:
                    optimize_jobs(data, settings)
                self.assertEqual(caught.exception.code, "SEARCH_LIMIT")

    def test_invalid_preparation_and_scores_including_bool_as_number(self):
        patches = [{"estimatedHours": value} for value in (0, -1, 1e-12, 0.001, 1.001, math.inf, math.nan, True, None, "1")]
        patches += [{"priorityScore": value} for value in (-1, 1.5, math.nan, math.inf, True, None, "1", SAFE_INTEGER + 1)]
        for patch in patches:
            with self.subTest(patch=patch):
                self.assert_invalid([{**job("a"), **patch}])

    def test_invalid_dates_times_ids_and_text(self):
        patches = [{"deadlineDate": day} for day in ("2026-02-30", "1899-01-01", "2200-01-01", "26-01-01", None, 20261101)]
        patches += [{"deadlineTime": clock} for clock in ("24:00", "1:00", 1, False, "")]
        patches += [{"id": identity} for identity in ("", None, True, "a\x00b", "\ud800", "a" * 201)]
        patches += [{"company": ""}, {"company": "a" * 161}, {"position": "a" * 241}]
        for patch in patches:
            with self.subTest(patch=patch):
                self.assert_invalid([{**job("a"), **patch}])
        missing_time = job("a")
        del missing_time["deadlineTime"]
        self.assert_invalid([missing_time])
        self.assert_invalid([job("a"), job("a")])

    def test_invalid_options_payloads_and_unsafe_score_total(self):
        for setting in [{"dailyAvailableHours": 25}, {"todayRemainingHours": -1}, {"todayRemainingHours": True},
                        {"now": "2026-11-01T10:00:00"}, {"now": "broken"}, {"now": None},
                        {"now": "2200-01-01T00:00:00Z"}, {"maxNodes": 0}, {"maxNodes": True}, {"maxNodes": 1.5}]:
            with self.subTest(setting=setting):
                self.assert_invalid([], {**OPTIONS, **setting})
        self.assert_invalid([job("a", 1, SAFE_INTEGER), job("b", 1, 1)])
        self.assert_invalid({}, OPTIONS)
        self.assert_invalid([], None)
        self.assert_invalid([None], OPTIONS)

    def test_rejects_preparation_totals_above_the_json_safe_integer_range(self):
        # Each item is individually safe; the sum would lose minutes in JavaScript.
        almost_maximum_hours = SAFE_INTEGER // 60
        self.assert_invalid([job("large", almost_maximum_hours, 1), job("extra", 1, 1)])

    def test_input_is_not_mutated(self):
        data = [job("a", 3, 5), job("b", 4, 7)]
        settings = dict(OPTIONS)
        original = deepcopy((data, settings))
        optimize_jobs(data, settings)
        self.assertEqual((data, settings), original)

    def test_matches_independent_exhaustive_subset_oracle_for_100_inputs_and_reverse_orders(self):
        slots = [("2026-10-31", "18:00", 120), ("2026-11-01", "01:00", 180),
                 ("2026-11-01", "12:00", 360), ("2026-11-02", "00:00", 360),
                 ("2026-11-02", "12:00", 600)]
        randomizer = random.Random(192837)
        for trial in range(100):
            data = []
            for index in range(9):
                day, clock, _capacity = randomizer.choice(slots)
                data.append(job(f"job-{index}", randomizer.randint(1, 12) / 4, randomizer.randrange(21), day, clock))
            best_score, best_minutes, best_ids = 0, 0, []
            for mask in range(1 << len(data)):
                chosen = [candidate for index, candidate in enumerate(data) if mask & (1 << index)]
                feasible = all(sum(round(candidate["estimatedHours"] * 60) for candidate in chosen
                                   if (candidate["deadlineDate"], candidate["deadlineTime"]) <= (day, clock)) <= capacity
                               for day, clock, capacity in slots)
                if not feasible:
                    continue
                score = sum(candidate["priorityScore"] for candidate in chosen)
                minutes = sum(round(candidate["estimatedHours"] * 60) for candidate in chosen)
                identities = sorted(candidate["id"] for candidate in chosen)
                if score > best_score or (score == best_score and (minutes < best_minutes or (minutes == best_minutes and identities < best_ids))):
                    best_score, best_minutes, best_ids = score, minutes, identities
            for order in [data, data[::-1]]:
                result = optimize_jobs(order, OPTIONS)
                self.assertEqual((result["totalScore"], result["totalHours"], result["recommendedIds"]),
                                 (best_score, best_minutes / 60, best_ids), f"trial {trial}")
                self.assertTrue(all(point["requiredHours"] <= point["capacityHours"] for point in result["checkpoints"]))


class CommandLineTests(unittest.TestCase):
    def invoke(self, payload):
        encoded = payload if isinstance(payload, bytes) else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        result = subprocess.run([sys.executable, "-I", "-X", "utf8", "-u", str(SCRIPT)], input=encoded,
                                capture_output=True, timeout=5, check=False)
        self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8", errors="replace"))
        self.assertEqual(len(result.stdout.splitlines()), 1)
        return json.loads(result.stdout.decode("utf-8"))

    def test_isolated_utf8_cli_returns_real_result(self):
        result = self.invoke({"candidates": [job("공고-a", 4, 7), job("공고-b", 3, 5), job("공고-c", 3, 5)], "options": OPTIONS})
        self.assertEqual(result["result"]["recommendedIds"], ["공고-b", "공고-c"])
        self.assertEqual(result["result"]["totalScore"], 10)

    def test_invalid_json_utf8_shapes_and_nonstandard_nan_return_public_error(self):
        for data in [b"invalid", b"\xff", b"[]", b"{}", b"9" * 5000, b'{"candidates":[],"options":{"now":"2026-11-01T00:00:00Z","dailyAvailableHours":NaN}}']:
            with self.subTest(payload=data):
                self.assertEqual(self.invoke(data)["error"]["code"], "INVALID_INPUT")

    def test_oversized_input_is_bounded(self):
        response = self.invoke(b" " * (MAX_INPUT_BYTES + 1))
        self.assertEqual(response["error"]["code"], "INVALID_INPUT")

    def test_search_limit_never_returns_a_partial_result(self):
        response = self.invoke({"candidates": [job("a")], "options": {**OPTIONS, "maxNodes": 1}})
        self.assertEqual(response["error"]["code"], "SEARCH_LIMIT")
        self.assertNotIn("result", response)


if __name__ == "__main__":
    unittest.main()