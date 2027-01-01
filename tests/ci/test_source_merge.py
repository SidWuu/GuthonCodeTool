"""Known edits are the oracle. Repeated lines must never create extra statements."""

from itertools import product
import unittest

from common.source_merge import _edits, merge_text


class SourceMergeTest(unittest.TestCase):
    def test_all_single_replacements_against_repeated_lines(self):
        counts = {"correct": 0, "wrong": 0, "false_conflict": 0, "protected": 0, "missed": 0}
        for size in range(2, 8):
            for lines in product(("a();\n", "b();\n"), repeat=size):
                for i, j in product(range(size), repeat=2):
                    local, remote, expected = list(lines), list(lines), list(lines)
                    expected[i] = local[i] = "local();\n"
                    expected[j] = remote[j] = "remote();\n"
                    conflicts = []
                    result = merge_text("".join(lines), "".join(local), "".join(remote), conflicts)
                    if i == j:
                        counts["protected" if result is None and conflicts == [i + 1] else "missed"] += 1
                    elif result is None:
                        counts["false_conflict"] += 1
                    else:
                        counts["correct" if result == "".join(expected) else "wrong"] += 1
        self.assertEqual(counts, {"correct": 8184, "wrong": 0, "false_conflict": 0,
                                  "protected": 1536, "missed": 0})

    def test_distinct_changes_preserve_boundaries_and_exact_bytes(self):
        for base, local, remote, expected in (
            ("a\na\na\n", "l\na\na\n", "a\nr\na\n", "l\nr\na\n"),
            ("\ufeffa\r\n\r\n\r\nz", "\ufeffa\r\nl\r\n\r\nz", "\ufeffa\r\n\r\nr\r\nz", "\ufeffa\r\nl\r\nr\r\nz"),
            ("1\n2\n3", "1\nl\n2\n3", "1\n2\nr", "1\nl\n2\nr"),
            ("a\na\nb\nc\n", "a\nb\nc\n", "a\na\nb\nr\n", "a\nb\nr\n"),
            ("a\nb\nc\nd\n", "b\na\nc\nd\n", "a\nb\nc\nr\n", "b\na\nc\nr\n"),
            ("a\na\na\na\n", "l\na\na\nm\n", "a\nr\na\na\n", "l\nr\na\nm\n"),
            ("1\n2\n3\n", "a\n2\n3\n", "1\n2\n3", "a\n2\n3"),
        ):
            with self.subTest(base=base):
                self.assertEqual(merge_text(base, local, remote), expected)
                self.assertEqual(merge_text(base, remote, local), expected)

    def test_file_signature_is_independent_of_first_line_edits(self):
        bom = "\ufeff"
        for base, local, remote, expected in (
            ("A", bom + "\nA", bom + "A", bom + "\nA"),
            ("A", bom + "X\nA", bom + "R", bom + "X\nR"),
            ("A", "X\nA", bom + "A", bom + "X\nA"),
            (bom + "A", "A", bom + "X\r\nA", "X\r\nA"),
            (bom, "", bom + "tail", "tail"),
            ("A", bom, "A", bom),
            ("A\nB", bom + "X\nA\nB", "A\nB" + bom, bom + "X\nA\nB" + bom),
            (bom + "A\nB", bom + "X\nA\nB", bom + "R\nB", bom + "X\nR\nB"),
            ("A\nA\n", "A\n", bom + "A\n", bom + "A\n"),
        ):
            for left, right in ((local, remote), (remote, local)):
                with self.subTest(base=base, left=left, right=right):
                    self.assertEqual(merge_text(base, left, right), expected)
        conflicts = []
        self.assertIsNone(merge_text("A", bom + "L", bom + "R", conflicts))
        self.assertEqual(conflicts, [1])

    def test_opposite_changes_in_a_uniform_run_have_a_unique_line_count(self):
        for n in (41, 42, 181, 256, 3000):
            for added, removed in ((1, 1), (3, 2)):
                def body(count, tail="B"):
                    return "head\r\n" + "\r\n" * count + "end\r\n" + tail

                local, remote = body(n + added), body(n - removed, "R")
                for left, right in ((local, remote), (remote, local)):
                    with self.subTest(n=n, added=added, removed=removed):
                        self.assertEqual(merge_text(body(n), left, right), body(n + added - removed, "R"))
        run = "A\n" * 256
        self.assertIsNone(merge_text(run, run + "A\n", "R\n" + run[2:]))
        self.assertIsNone(merge_text(run, run + "A\n", run + "A\nA\n"))
        self.assertIsNone(merge_text(run + "B", run + "A\nB", run[2:] + "R"))

    def test_mixed_changes_can_keep_a_provably_fixed_popular_middle(self):
        for size in (237, 238, 239, 1000):
            middle = ["A\n"] * size
            base = "P\n" * 8 + "".join(middle) + "Q\n" * 9
            local = "L\n" * 9 + "".join(middle) + "M\n" * 9
            middle[size // 2] = "R\n"
            remote = "P\n" * 8 + "".join(middle) + "Q\n" * 9
            expected = "L\n" * 9 + "".join(middle) + "M\n" * 9
            for left, right in ((local, remote), (remote, local)):
                with self.subTest(size=size):
                    self.assertEqual(merge_text(base, left, right), expected)

    def test_separate_line_endings_cannot_coalesce_during_a_merge(self):
        # Joining the chosen lines directly would turn two terminators into one CRLF.
        for tail in ("", "end\n", "end\r\n", "end"):
            base = "a\nb\n" + tail
            for left, right in (("a\rb\n", "a\n\n"), ("a\n\n", "a\rb\n")):
                with self.subTest(tail=tail, left=left):
                    conflicts = []
                    self.assertIsNone(merge_text(base, left + tail, right + tail, conflicts))
                    self.assertEqual(conflicts, [2])
        self.assertEqual(merge_text("a\nb\n", "a\r\nb\n", "a\n\n"), "a\r\n\n")
        self.assertEqual(merge_text("a\nb\n", "a\rb\n", "a\nchanged\n"), "a\rchanged\n")

    def test_ambiguous_deletions_insertions_and_moves_preserve_conflict(self):
        for base, local, remote in (
            ("a\na\na\n", "a\na\n", "r\na\na\n"),
            ("a\na\na\n", "a\na\n", "a\na\nr\n"),
            ("a\na\n", "a\na\na\n", "a\nr\n"),
            ("a\nb\n", "a\nl\nb\n", "a\nr\nb\n"),
            ("a\nb\nc\n", "b\na\nc\n", "a\nr\nc\n"),
            ("a\nb\n", "a\nb", "a\nb\nc\n"),
            ("a\nb\na\nb\n", "a\nb\n", "r\nb\na\nb\n"),
        ):
            for left, right in ((local, remote), (remote, local)):
                with self.subTest(left=left, right=right):
                    conflicts = []
                    self.assertIsNone(merge_text(base, left, right, conflicts))
                    self.assertTrue(conflicts)

    def test_single_deltas_replay_and_never_discard_an_edit(self):
        for length in range(1, 6):
            for original in product(("a\n", "b\n"), repeat=length):
                for pos in range(length + 1):
                    for new, remove in (([], 1), (["a\n"], 0), (["x\n"], 0)):
                        if pos + remove > length:
                            continue
                        local = list(original)
                        local[pos:pos + remove] = new
                        replay = list(original)
                        for a, b, lines in reversed(list(_edits(list(original), local))):
                            replay[a:b] = lines
                        self.assertEqual(local, replay)
                        for changed in range(length):
                            remote = list(original)
                            remote[changed] = "remote\n"
                            result = merge_text("".join(original), "".join(local), "".join(remote))
                            if result is not None:
                                self.assertFalse(remove and pos == changed)
                                remote[pos:pos + remove] = new
                                self.assertEqual(result, "".join(remote))

    def test_all_conflicting_lines_are_reported(self):
        conflicts = []
        self.assertIsNone(merge_text("a\nb\nc\n", "l\nb\nl\n", "r\nb\nr\n", conflicts))
        self.assertEqual(conflicts, [1, 3])

    def test_insertions_at_the_edge_of_an_ambiguous_edit_are_not_concatenated(self):
        for base, local, remote in (
            ("a\n", "a\nb\n", "a\na\nb\n"),
            ("a\n", "a\nb\n", "b\nb\n"),
            ("a\n", "a\na\n", "a\ny\n"),
            ("a\nb\n", "a\na\nb\n", "a\na\nb\ny\n"),
            ("a\r\nend", "a\r\nb\r\nend", "a\r\na\r\nb\r\nend"),
        ):
            for left, right in ((local, remote), (remote, local)):
                with self.subTest(base=base, left=left, right=right):
                    positions = []
                    self.assertIsNone(merge_text(base, left, right, positions))
                    self.assertTrue(positions)

    def test_unambiguous_adjacent_insertions_and_replacements_remain_automatic(self):
        for base, local, remote, expected in (
            ("a\n", "x\na\n", "r\n", "x\nr\n"),
            ("a\n", "a\nx\n", "r\n", "r\nx\n"),
            ("a\nb\n", "x\na\nb\n", "x\na\ny\n", "x\na\ny\n"),
            ("a\nb\n", "x\nb\n", "x\ny\n", "x\ny\n"),
        ):
            self.assertEqual(merge_text(base, local, remote), expected)
            self.assertEqual(merge_text(base, remote, local), expected)

    def test_ambiguous_positions_with_one_provable_result_remain_automatic(self):
        # Different placements can still agree on every surviving statement.
        for base, local, remote, expected in (
            ("a\n", "", "a\na\nb\n", "a\nb\n"),
            ("a\na\n", "a\n", "a\na\na\n", "a\na\n"),
            ("a\nb\na\n", "a\na\n", "b\nb\n", "b\n"),
            ("a\nb\nb\n", "a\nx\nb\nb\n", "b\n", "x\nb\n"),
            ("a\nb\nb\n", "b\nb\n", "b\n", "b\n"),
        ):
            prefix, suffix = "intro\n" * 900, "end\n" * 900
            for left, right in ((local, remote), (remote, local)):
                with self.subTest(base=base, left=left, right=right):
                    self.assertEqual(merge_text(prefix + base + suffix, prefix + left + suffix,
                                                prefix + right + suffix), prefix + expected + suffix)

    def test_mixed_deletion_and_substitution_keep_only_mandatory_matches(self):
        # Greedy longest matching chooses the first pair of a's and misplaces r.
        base, local, remote = "a\na\na\nb\n", "x\na\na\n", "a\nr\na\nb\n"
        self.assertEqual(merge_text(base, local, remote), "x\nr\na\n")
        self.assertEqual(merge_text(base, remote, local), "x\nr\na\n")
        for left, right in (("x\na\n", "a\na\nr\n"), ("x\na\na\nx\n", "a\nr\na\n")):
            self.assertIsNone(merge_text("a\na\na\n", left, right))

    def test_count_proof_avoids_searching_for_every_pair_of_repeated_blocks(self):
        from unittest.mock import patch

        # Delete the reset in every block or replace it with an existing statement.
        # An independent edit in the middle must keep its position in that block.
        block = [f"step{i}();\n" for i in range(128)]
        for left, right in ((block, block[1:]), (block[1:], block), (block, [block[1], *block[1:]])):
            changed_left = left * 35
            changed_right = right * 35
            changed_left[18 * len(left) - 3] = changed_right[18 * len(right) - 3] = "independent();\n"
            base, local = "".join(left * 35), "".join(right * 35)
            remote, expected = "".join(changed_left), "".join(changed_right)
            with self.subTest(before=len(left), after=len(right)), patch(
                "common.source_merge.SequenceMatcher", side_effect=AssertionError("unnecessary block search")
            ):
                self.assertEqual(merge_text(base, local, remote), expected)
                self.assertEqual(merge_text(base, remote, local), expected)

    def test_long_shifts_only_use_the_proven_alignment_of_repeated_blocks(self):
        from unittest.mock import patch

        block = [f"step{i}();\n" for i in range(128)]
        base = block * 35
        edited = base.copy()
        edited[len(base) // 2] = "replacement();\n"
        # A shift of half the period has two equally short alignments.
        # The shorter rotations have just one, in either direction.
        with patch("common.source_merge.SequenceMatcher", side_effect=AssertionError("no unique anchors")):
            for offset in (24, -24, 63, 64):
                rotated = base[offset:] + base[:offset]
                expected = "".join(edited[offset:] + edited[:offset]) if offset != 64 else None
                for local, remote in ((rotated, edited), (edited, rotated)):
                    with self.subTest(offset=offset, local=local is rotated):
                        lines = []
                        result = merge_text("".join(base), "".join(local), "".join(remote), lines)
                        self.assertTrue(result == expected, "edit misplaced or conflict classified incorrectly")
                        self.assertEqual(lines, [] if expected else [len(base) // 2 + 1])

    def test_large_mixed_changes_use_bounded_alignment_and_preserve_sequence(self):
        lines = [f"statement {i}\n" for i in range(800)]
        local = ["insert\n", *lines[:-1]]
        remote = lines.copy()
        remote[400] = "replacement\n"
        self.assertEqual(merge_text("".join(lines), "".join(local), "".join(remote)),
                         "insert\n" + "".join(remote[:-1]))
        # Opposite ends are ambiguous on a large repeated run.
        self.assertIsNone(merge_text("a\n"*800, "x\n"+"a\n"*798, "a\n"*799+"r\n"))

    def test_long_repeated_runs_keep_their_unambiguous_middle_edits(self):
        lines = ["a();\r\n", "b();\r\n"] * 1000
        local = ["insert();\r\n", *lines[:-1]]
        remote = lines.copy()
        remote[800] = "replacement();\r\n"
        expected = "insert();\r\n" + "".join(remote[:-1])
        for left, right in [(local, remote), (remote, local)]:
            self.assertEqual(merge_text("".join(lines), "".join(left), "".join(right)), expected)

    def test_large_alignment_cannot_assume_a_narrow_path_when_edits_are_dense(self):
        original = ["a\n", "b\n"] * 400
        local = ["b\n", "c\n"] * 400
        remote = original.copy()
        remote[511] = "other\n"
        self.assertIsNone(merge_text("".join(original), "".join(local), "".join(remote)))
