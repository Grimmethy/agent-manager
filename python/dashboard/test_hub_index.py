import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import hub_index  # noqa: E402

try:
    import app  # noqa: E402
except ModuleNotFoundError:      # a bare interpreter without Flask (the review sandbox): the app-level tests below skip, the index tests still run
    app = None


def read_json(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


class Tree(unittest.TestCase):
    def setUp(self):
        hub_index.reset()
        self.addCleanup(hub_index.reset)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.q = Path(self.tmp.name)
        self.clock = 1_700_000_000

    def put(self, rel, data, raw=None):
        path = self.q / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(raw if raw is not None else json.dumps(data), encoding="utf-8")
        self.clock += 10
        os.utime(path, (self.clock, self.clock))
        return path

    def hub(self, hid, branch=None, subs=()):
        return {"id": hid, "title": f"hub {hid}", "branch": branch, "subTasks": [{"id": s, "status": "pending"} for s in subs]}

    def find(self, branch, ids=()):
        hit = hub_index.lookup(self.q, branch, list(ids), read_json)
        return (hit[0]["id"], hit[1]) if hit else None


class Lookup(Tree):
    def test_matches_a_hub_by_its_branch_field_and_by_a_sub_task_id(self):
        self.put("coordinating/a.json", self.hub("A", branch="agent/decompose-a", subs=["A-01"]))
        self.put("coordinating/b.json", self.hub("B", subs=["B-01", "B-02"]))
        self.assertEqual(self.find("agent/decompose-a"), ("A", "coordinating"))
        self.assertEqual(self.find("agent/x", ["B-02"]), ("B", "coordinating"))
        self.assertIsNone(self.find("agent/none", ["nope"]))

    def test_the_state_comes_from_the_folder_and_only_hub_named_files_in_done_count(self):
        self.put("done/x-hub-1.json", self.hub("D1", branch="agent/d1"))
        self.put("done/file-decompose-hub-2.json", self.hub("D2", branch="agent/d2"))      # also matches *-hub-*.json
        self.put("done/plain-task.json", self.hub("D3", branch="agent/d3"))
        self.put("done/_superseded/old-hub-9.json", self.hub("S9", branch="agent/s9"))
        self.put("done/_superseded/old-task.json", self.hub("S8", branch="agent/s8"))
        self.assertEqual(self.find("agent/d1"), ("D1", "done"))
        self.assertEqual(self.find("agent/d2"), ("D2", "done"))
        self.assertIsNone(self.find("agent/d3"))
        self.assertEqual(self.find("agent/s9"), ("S9", "superseded"))
        self.assertIsNone(self.find("agent/s8"))

    def test_the_earliest_file_wins_even_when_it_matches_by_task_id_and_a_later_one_by_branch(self):
        self.put("coordinating/a.json", self.hub("A", subs=["T-1"]))
        self.put("coordinating/b.json", self.hub("B", branch="agent/t"))
        first = [Path(p).stem.upper() for p, _s, _k in hub_index.scan(self.q)][0]      # the folder's directory order decides, as it did for the old scan
        self.assertEqual(self.find("agent/t", ["T-1"]), (first, "coordinating"))
        self.assertEqual(self.find("agent/t", []), ("B", "coordinating"))
        self.assertEqual(self.find("agent/x", ["T-1"]), ("A", "coordinating"))

    def test_coordinating_beats_done_and_done_beats_superseded(self):
        self.put("done/_superseded/s-hub.json", self.hub("S", branch="agent/z"))
        self.put("done/z-hub-1.json", self.hub("D", branch="agent/z"))
        self.assertEqual(self.find("agent/z"), ("D", "done"))
        self.put("coordinating/c.json", self.hub("C", branch="agent/z"))
        self.assertEqual(self.find("agent/z"), ("C", "coordinating"))

    def test_unreadable_empty_and_non_object_records_are_skipped(self):
        self.put("coordinating/a.json", None, raw="{not json")
        self.put("coordinating/b.json", {})
        self.put("coordinating/c.json", None, raw="[1, 2]")
        self.put("coordinating/d.json", self.hub("D", branch="agent/d"))
        self.assertEqual(self.find("agent/d"), ("D", "coordinating"))

    def test_a_missing_queue_or_folder_answers_none(self):
        self.assertIsNone(self.find("agent/x"))
        self.assertIsNone(hub_index.lookup(self.q / "nowhere", "agent/x", [], read_json))

    def test_a_branch_or_task_id_that_is_only_a_substring_of_a_stored_value_does_not_match(self):
        self.put("coordinating/a.json", self.hub("A", branch="agent/t-2", subs=["T-10"]))
        self.assertIsNone(self.find("agent/t"))
        self.assertIsNone(self.find("agent/x", ["T-1"]))
        self.assertEqual(self.find("agent/t-2"), ("A", "coordinating"))

    def test_a_hub_with_no_branch_and_no_sub_tasks_matches_no_branch(self):
        self.put("coordinating/a.json", self.hub("A"))
        self.assertIsNone(self.find("agent/t"))
        self.assertIsNone(self.find("agent/x", ["T-1"]))

    def test_a_sub_task_that_is_not_an_object_and_an_unhashable_id_do_not_break_the_index(self):
        self.put("coordinating/a.json", {"id": "A", "subTasks": ["str", 5, {"id": ["list"]}, {"id": "A-1"}]})
        self.assertEqual(self.find("agent/x", ["A-1"]), ("A", "coordinating"))
        self.assertIsNone(self.find("agent/x", [["list"]]))


class Freshness(Tree):
    def test_an_unchanged_tree_is_parsed_once_however_many_lookups(self):
        for i in range(5):
            self.put(f"coordinating/h{i}.json", self.hub(f"H{i}", branch=f"agent/h{i}"))
        for _ in range(20):
            self.find("agent/h3")
            self.find("agent/none")
        self.assertEqual(hub_index.stats()["parses"], 5)
        self.assertEqual(hub_index.stats()["builds"], 1)

    def test_a_changed_file_is_parsed_again_and_the_others_are_not(self):
        a = self.put("coordinating/a.json", self.hub("A", branch="agent/a"))
        self.put("coordinating/b.json", self.hub("B", branch="agent/b"))
        self.find("agent/a")
        self.assertEqual(hub_index.stats()["parses"], 2)
        data = self.hub("A", branch="agent/a2")
        a.write_text(json.dumps(data) + " ", encoding="utf-8")
        self.clock += 10
        os.utime(a, (self.clock, self.clock))
        self.assertIsNone(self.find("agent/a"))
        self.assertEqual(self.find("agent/a2"), ("A", "coordinating"))
        self.assertEqual(hub_index.stats()["parses"], 3)

    def test_a_same_size_rewrite_is_seen_through_the_modification_time(self):
        a = self.put("coordinating/a.json", self.hub("A", branch="agent/aa"))
        self.assertEqual(self.find("agent/aa"), ("A", "coordinating"))
        a.write_text(json.dumps(self.hub("A", branch="agent/bb")), encoding="utf-8")
        self.clock += 10
        os.utime(a, (self.clock, self.clock))
        self.assertEqual(self.find("agent/bb"), ("A", "coordinating"))
        self.assertIsNone(self.find("agent/aa"))

    def test_a_longer_rewrite_with_the_same_modification_time_is_seen_through_the_size(self):
        a = self.put("coordinating/a.json", self.hub("A", branch="agent/aa"))
        before = a.stat().st_mtime_ns
        self.assertEqual(self.find("agent/aa"), ("A", "coordinating"))
        a.write_text(json.dumps(self.hub("A", branch="agent/bb-longer")), encoding="utf-8")
        os.utime(a, ns=(before, before))
        self.assertEqual(self.find("agent/bb-longer"), ("A", "coordinating"))

    def test_an_added_and_a_removed_file_are_seen(self):
        self.assertIsNone(self.find("agent/n"))
        path = self.put("coordinating/n.json", self.hub("N", branch="agent/n"))
        self.assertEqual(self.find("agent/n"), ("N", "coordinating"))
        path.unlink()
        self.assertIsNone(self.find("agent/n"))

    def test_a_file_that_could_not_be_read_is_tried_again_when_it_changes(self):
        path = self.put("coordinating/a.json", None, raw="{broken")
        self.assertIsNone(self.find("agent/a"))
        path.write_text(json.dumps(self.hub("A", branch="agent/a")), encoding="utf-8")
        self.clock += 10
        os.utime(path, (self.clock, self.clock))
        self.assertEqual(self.find("agent/a"), ("A", "coordinating"))

    def test_each_project_queue_has_its_own_index(self):
        self.put("coordinating/a.json", self.hub("A", branch="agent/a"))
        other = tempfile.TemporaryDirectory()
        self.addCleanup(other.cleanup)
        (Path(other.name) / "coordinating").mkdir()
        (Path(other.name) / "coordinating" / "x.json").write_text(json.dumps(self.hub("X", branch="agent/a")))
        self.assertEqual(self.find("agent/a"), ("A", "coordinating"))
        self.assertEqual(hub_index.lookup(Path(other.name), "agent/a", [], read_json)[0]["id"], "X")
        for _ in range(5):                                   # alternating between projects must not rebuild either index
            self.find("agent/a")
            hub_index.lookup(Path(other.name), "agent/a", [], read_json)
        self.assertEqual(hub_index.stats()["builds"], 2)
        self.assertEqual(hub_index.stats()["projects"], 2)

    def test_the_switch_reads_off_only_for_false(self):
        for value, expected in (("false", False), ("FALSE", False), ("", True), ("true", True), ("0", True)):
            with mock.patch.dict(os.environ, {"AGENT_MANAGER_HUB_INDEX": value}):
                self.assertEqual(hub_index.enabled(), expected, value)


class LookupWithPiece(Tree):
    def piece_hub(self, hid, branch="agent/decompose-p", pieces=None, subs=()):
        hub = self.hub(hid, branch=branch, subs=subs)
        hub["pieceBranches"] = pieces if pieces is not None else {"p1": "agent/piece-1", "p2": "agent/piece-2", "p3": "agent/piece-3"}
        return hub

    def find_piece(self, branch, ids=()):
        hit = hub_index.lookup_with_piece(self.q, branch, list(ids), read_json)
        return (hit[0]["id"], hit[1], hit[2]) if hit else None

    def test_each_piece_branch_resolves_to_its_hub_and_piece_id(self):
        self.put("coordinating/a.json", self.piece_hub("A"))
        self.put("coordinating/b.json", self.piece_hub("B", branch="agent/decompose-q", pieces={"q1": "agent/q-1", "q2": "agent/q-2"}))
        for pid, br in {"p1": "agent/piece-1", "p2": "agent/piece-2", "p3": "agent/piece-3"}.items():
            self.assertEqual(self.find_piece(br), ("A", "coordinating", pid))
        self.assertEqual(self.find_piece("agent/q-1"), ("B", "coordinating", "q1"))
        self.assertEqual(self.find_piece("agent/q-2"), ("B", "coordinating", "q2"))

    def test_the_hubs_own_branch_has_no_piece_id_and_lookup_keeps_its_shape(self):
        self.put("coordinating/a.json", self.piece_hub("A", subs=["A-01"]))
        self.assertEqual(self.find_piece("agent/decompose-p"), ("A", "coordinating", None))
        self.assertEqual(self.find_piece("agent/x", ["A-01"]), ("A", "coordinating", None))
        hit = hub_index.lookup(self.q, "agent/piece-2", [], read_json)
        self.assertEqual(len(hit), 2)
        self.assertEqual((hit[0]["id"], hit[1]), ("A", "coordinating"))

    def test_a_hub_with_only_its_own_branch_has_piece_id_none(self):
        self.put("coordinating/a.json", self.hub("A", branch="agent/solo"))
        self.assertEqual(self.find_piece("agent/solo"), ("A", "coordinating", None))

    def test_an_unrelated_branch_returns_none(self):
        self.put("coordinating/a.json", self.piece_hub("A"))
        self.assertIsNone(self.find_piece("agent/unrelated"))
        self.assertIsNone(self.find_piece("agent/unrelated", ["nope"]))

    def test_two_hubs_listing_the_same_branch_resolve_to_the_earlier_file(self):
        self.put("done/z-hub-1.json", self.piece_hub("LATER", branch="agent/later", pieces={"x9": "agent/shared"}))
        self.put("coordinating/a.json", self.piece_hub("EARLIER", branch="agent/earlier", pieces={"p1": "agent/shared"}))
        self.assertEqual(self.find_piece("agent/shared"), ("EARLIER", "coordinating", "p1"))

    def test_malformed_piece_branches_does_not_crash(self):
        for i, bad in enumerate([["agent/l"], "agent/s", None, 5, {}, {"p1": ""}, {"p1": None}, {"p1": 7}, {"p1": ["agent/l"]}, {"": "agent/e"}]):
            with self.subTest(bad=bad):
                for other in (self.q / "coordinating").glob("*.json"):
                    other.unlink()
                self.put(f"coordinating/m{i}.json", self.piece_hub(f"M{i}", branch=f"agent/m{i}", pieces=bad))
                self.assertEqual(self.find_piece(f"agent/m{i}"), (f"M{i}", "coordinating", None))
                self.assertIsNone(self.find_piece("agent/unrelated"))
                self.assertIsNone(self.find_piece(""))
                self.assertIsNone(self.find_piece(None))


@unittest.skipIf(app is None, "Flask is not installed")
class SameAnswersAsTheOldScan(Tree):
    """_hub_for_branch answers identically with the index and with the old file scan."""

    def ask(self, branch, ids):
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_HUB_INDEX": "true"}):
            fast = app._hub_for_branch(self.q, branch, ids)
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_HUB_INDEX": "false"}):
            slow = app._hub_for_branch(self.q, branch, ids)
        return fast, slow

    def test_every_branch_and_task_id_of_a_mixed_tree_gets_the_same_answer(self):
        self.put("coordinating/a.json", self.hub("A", branch="agent/decompose-a", subs=["A-01", "A-02"]))
        self.put("coordinating/b.json", self.hub("B", subs=["B-01", "T-9"]))
        self.put("coordinating/c.json", self.hub("C", branch="agent/t-9", subs=["C-01", "T-9"]))
        self.put("done/q-hub-1.json", self.hub("D", branch="agent/d", subs=["D-01", "T-9"]))
        self.put("done/_superseded/z-hub.json", self.hub("S", subs=["S-01"]))
        self.put("coordinating/bad.json", None, raw="nope")
        probes = [("agent/decompose-a", []), ("agent/t-9", []), ("agent/t-9", ["T-9"]), ("agent/x", ["T-9"]), ("agent/x", ["T-9", "D-01"]), ("agent/x", ["B-01"]), ("agent/x", ["D-01"]), ("agent/x", ["S-01"]),
                  ("agent/x", ["A-02", "B-01"]), ("agent/d", ["B-01"]), ("agent/none", []), ("agent/none", ["zzz"])]
        for branch, ids in probes:
            fast, slow = self.ask(branch, ids)
            self.assertEqual(fast, slow, (branch, ids))
        self.assertEqual(self.ask("agent/t-9", [])[0]["id"], "C")
        self.assertIsNotNone(self.ask("agent/x", ["T-9"])[0])

    def test_no_queue_dir_answers_none(self):
        self.assertIsNone(app._hub_for_branch(None, "agent/x", []))


class OneListing(Tree):
    """Inside one_listing() the calling thread checks the hub files once per queue; outside it, and on other threads, every lookup checks them as before."""

    def test_inside_the_block_one_scan_answers_every_lookup(self):
        self.put("coordinating/a.json", self.hub("A", branch="agent/a"))
        self.put("coordinating/b.json", self.hub("B", branch="agent/b"))
        probes = ["agent/a", "agent/b", "agent/x"]
        outside = [hub_index.lookup_with_piece(self.q, b, [], read_json) for b in probes]
        hub_index.reset()
        with mock.patch.object(hub_index, "scan", wraps=hub_index.scan) as scan:
            with hub_index.one_listing():
                inside = [hub_index.lookup_with_piece(self.q, b, [], read_json) for b in probes]
        self.assertEqual(scan.call_count, 1)
        self.assertEqual(inside, outside)
        self.assertEqual(inside[0][0]["id"], "A")

    def test_outside_the_block_every_lookup_scans(self):
        self.put("coordinating/a.json", self.hub("A", branch="agent/a"))
        with mock.patch.object(hub_index, "scan", wraps=hub_index.scan) as scan:
            self.find("agent/a")
            self.find("agent/a")
            self.find("agent/x")
        self.assertEqual(scan.call_count, 3)

    def test_a_file_changed_inside_the_block_is_seen_when_the_block_ends(self):
        a = self.put("coordinating/a.json", self.hub("A", branch="agent/a"))
        with hub_index.one_listing():
            self.assertEqual(self.find("agent/a"), ("A", "coordinating"))
            a.write_text(json.dumps(self.hub("A", branch="agent/moved")), encoding="utf-8")
            self.clock += 10
            os.utime(a, (self.clock, self.clock))
            self.assertEqual(self.find("agent/a"), ("A", "coordinating"))
            self.assertIsNone(self.find("agent/moved"))
        self.assertEqual(self.find("agent/moved"), ("A", "coordinating"))
        self.assertIsNone(self.find("agent/a"))

    def test_a_nested_block_keeps_the_outer_one_and_an_exception_clears_it(self):
        self.put("coordinating/a.json", self.hub("A", branch="agent/a"))
        with mock.patch.object(hub_index, "scan", wraps=hub_index.scan) as scan:
            with hub_index.one_listing():
                self.find("agent/a")
                with hub_index.one_listing():
                    self.find("agent/a")
                self.find("agent/a")
        self.assertEqual(scan.call_count, 1)
        with self.assertRaises(RuntimeError):
            with hub_index.one_listing():
                self.find("agent/a")
                raise RuntimeError("boom")
        with mock.patch.object(hub_index, "scan", wraps=hub_index.scan) as scan:
            self.find("agent/a")
        self.assertEqual(scan.call_count, 1)

    def test_a_lookup_on_another_thread_scans_for_itself(self):
        import threading
        self.put("coordinating/a.json", self.hub("A", branch="agent/a"))
        result = {}
        with mock.patch.object(hub_index, "scan", wraps=hub_index.scan) as scan:
            with hub_index.one_listing():
                self.find("agent/a")
                worker = threading.Thread(target=lambda: result.update(hit=self.find("agent/a")))
                worker.start()
                worker.join()
                self.find("agent/a")
        self.assertEqual(scan.call_count, 2)
        self.assertEqual(result["hit"], ("A", "coordinating"))

    def test_two_queues_inside_one_block_each_get_their_own_answers(self):
        self.put("coordinating/a.json", self.hub("A", branch="agent/a"))
        other = tempfile.TemporaryDirectory()
        self.addCleanup(other.cleanup)
        (Path(other.name) / "coordinating").mkdir()
        (Path(other.name) / "coordinating" / "x.json").write_text(json.dumps(self.hub("X", branch="agent/a")), encoding="utf-8")
        with mock.patch.object(hub_index, "scan", wraps=hub_index.scan) as scan:
            with hub_index.one_listing():
                mine = self.find("agent/a")
                theirs = hub_index.lookup(Path(other.name), "agent/a", [], read_json)
                mine_again = self.find("agent/a")
        self.assertEqual(mine, ("A", "coordinating"))
        self.assertEqual(theirs[0]["id"], "X")
        self.assertEqual(mine_again, mine)
        self.assertEqual(scan.call_count, 2)


class NameCache(Tree):
    """The matching names of a folder are remembered while the folder itself is unchanged; every matching file is still checked on each scan."""

    def settle(self):
        # make every folder look changed long ago, so its names may be remembered (a folder changed under 2 s ago is never remembered)
        for rel in ("coordinating", "done", "done/_superseded"):
            folder = self.q / rel
            if folder.is_dir():
                os.utime(folder, (self.clock, self.clock))

    def uncached(self):
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_HUB_NAME_CACHE": "false"}):
            return hub_index.scan(self.q)

    def test_the_names_are_reused_and_the_scan_is_the_same_as_without_the_cache(self):
        self.put("coordinating/h1.json", self.hub("h1", "agent/a"))
        self.put("done/x-hub-2.json", self.hub("h2", "agent/b"))
        self.put("done/plain-task.json", {"id": "t"})
        self.put("done/_superseded/old-hub.json", self.hub("h3", "agent/c"))
        self.settle()
        first = hub_index.scan(self.q)
        self.assertEqual(hub_index.stats()["listingsReused"], 0)
        second = hub_index.scan(self.q)
        self.assertEqual(hub_index.stats()["listingsReused"], 3, "one per folder")
        self.assertEqual(first, second)
        self.assertEqual(second, self.uncached())
        self.assertEqual([Path(p).name for p, _s, _k in second], ["h1.json", "x-hub-2.json", "old-hub.json"])

    def test_a_file_added_or_removed_is_seen_because_its_folder_changed(self):
        self.put("coordinating/h1.json", self.hub("h1", "agent/a"))
        self.settle()
        hub_index.scan(self.q); hub_index.scan(self.q)
        self.assertEqual(self.find("agent/b"), None)
        self.put("coordinating/h2.json", self.hub("h2", "agent/b"))          # the write itself moves the folder's time
        self.assertEqual(self.find("agent/b"), ("h2", "coordinating"))
        self.settle()
        hub_index.scan(self.q)
        (self.q / "coordinating/h1.json").unlink()
        self.assertEqual(self.find("agent/a"), None)
        self.assertEqual(hub_index.scan(self.q), self.uncached())

    def test_a_file_rewritten_in_place_is_seen_at_once_while_the_names_are_reused(self):
        path = self.put("coordinating/h1.json", self.hub("h1", "agent/a"))
        self.settle()
        self.assertEqual(self.find("agent/a"), ("h1", "coordinating"))
        folder_time = os.stat(self.q / "coordinating").st_mtime_ns
        self.put("coordinating/h1.json", self.hub("h1", "agent/moved"))      # same name: an in-place rewrite
        os.utime(self.q / "coordinating", ns=(folder_time, folder_time))      # the folder's time is what it was
        before = hub_index.stats()["listingsReused"]
        self.assertEqual(self.find("agent/moved"), ("h1", "coordinating"))
        self.assertEqual(self.find("agent/a"), None)
        self.assertGreater(hub_index.stats()["listingsReused"], before, "the names came from the cache; the file's own stat showed the change")
        self.assertTrue(path.exists())

    def test_a_folder_changed_a_moment_ago_is_not_remembered(self):
        import time
        self.put("coordinating/h1.json", self.hub("h1", "agent/a"))
        now = time.time()
        os.utime(self.q / "coordinating", (now, now))
        hub_index.scan(self.q)
        folder_time = os.stat(self.q / "coordinating").st_mtime_ns
        self.put("coordinating/h2.json", self.hub("h2", "agent/b"))
        os.utime(self.q / "coordinating", ns=(folder_time, folder_time))      # a second change inside the same clock tick: the time does not move
        self.assertEqual(self.find("agent/b"), ("h2", "coordinating"), "nothing was remembered for a folder that had just changed")
        self.assertEqual(hub_index.stats()["listingsReused"], 0)

    def test_a_remembered_file_that_vanished_is_left_out_and_a_missing_folder_gives_nothing(self):
        self.put("coordinating/h1.json", self.hub("h1", "agent/a"))
        path = self.put("coordinating/h2.json", self.hub("h2", "agent/b"))
        self.settle()
        hub_index.scan(self.q)
        folder_time = os.stat(self.q / "coordinating").st_mtime_ns
        path.unlink()
        os.utime(self.q / "coordinating", ns=(folder_time, folder_time))
        self.assertEqual([Path(p).name for p, _s, _k in hub_index.scan(self.q)], ["h1.json"])
        self.assertEqual(hub_index.scan(self.q / "nowhere"), [])

    def test_the_switch_off_lists_every_time_and_reset_forgets_the_names(self):
        self.put("coordinating/h1.json", self.hub("h1", "agent/a"))
        self.settle()
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_HUB_NAME_CACHE": "false"}):
            hub_index.scan(self.q); hub_index.scan(self.q)
        self.assertEqual(hub_index.stats()["listingsReused"], 0)
        hub_index.scan(self.q); hub_index.scan(self.q)
        self.assertEqual(hub_index.stats()["listingsReused"], 1)   # the one folder this tree has
        hub_index.reset()
        hub_index.scan(self.q)
        self.assertEqual(hub_index.stats()["listingsReused"], 0)


if __name__ == "__main__":
    unittest.main()
