"""Three-way text merge shared by source providers."""

from collections import Counter
from difflib import SequenceMatcher
from typing import NamedTuple


_GRID_BYTES = 65536
_BOM = "\ufeff"
_DELETE, _DIAGONAL, _INSERT = 1, 2, 4
_LINE_ENDINGS = ("\n", "\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029")


class _Grid(NamedTuple):
    steps: bytearray
    start: int
    width: int
    shift: int

    def cell(self, i, j):
        return i * self.width + j - self.start - i * self.shift


def _edit_grid(before, after):
    """Keep all optimal predecessor choices within a bounded grid.

    When the full grid would exceed 64 KiB, keep a diagonal band. A path
    crossing offset k must pay at least |k| + |delta-k| insertions/deletions.
    Only accept a band result if *all* shortest paths fit inside it.
    """
    n, m = len(before), len(after)
    delta = m - n
    banded = (n + 1) * (m + 1) > _GRID_BYTES
    if banded:
        budget = min(_GRID_BYTES // (n + 1) - 1, abs(delta) + 16)
        if budget < abs(delta):
            return None
        padding = (budget - abs(delta)) // 2
        start = min(0, delta) - padding
        width = abs(delta) + 1 + 2 * padding
    else:
        start, width = 0, m + 1

    # Only the previous and current distance rows are live. The two sentinel
    # columns prevent a path from wrapping at either edge of the band.
    infinity = m + n + 1
    steps = bytearray((n + 1) * width)
    previous = [infinity] + [j if 0 <= j <= m else infinity for j in range(start, start + width)] + [infinity]
    shift = int(banded)
    for i, left in enumerate(before, 1):
        origin = start + i * shift
        row = [infinity] * (width + 2)
        if origin <= 0:
            row[1 - origin] = i
        for j in range(max(1, origin), min(m + 1, origin + width)):
            col = j - origin + 1
            up = previous[col + shift] + 1
            across = previous[col + shift - 1] + (left != after[j - 1])
            gap = row[col - 1] + 1
            distance = row[col] = min(up, across, gap)
            steps[i * width + col - 1] = (_DELETE if up == distance else 0) | (
                _DIAGONAL if across == distance else 0) | (_INSERT if gap == distance else 0)
        previous = row
    if banded and previous[delta - start + 1] > budget:
        return None
    return _Grid(steps, start, width, shift)


def _prefix_shift(before, after):
    """Prove the unique alignment of a left shift in equal-length inputs."""
    n = len(before)
    try:
        shift = before.index(after[0], 0, (n + 1) // 2)
    except ValueError:
        return 0
    if not shift or any(before[i] != after[i - shift] for i in range(shift, n)):
        return 0

    # Deleting and appending 'shift' lines costs less than replacing all n.
    # Every optimal path must match at least one line, within 'shift' of the
    # diagonal. In the overlaid sequence, another such match needs a repeated
    # line within 2*shift. Without one, reaching the sole matching diagonal
    # and returning uses the entire edit budget.
    recent = set()
    for i in range(n + shift):
        line = before[i] if i < n else after[i - shift]
        if line in recent:
            return 0
        if i >= 2 * shift:
            recent.remove(before[i - 2 * shift])
        recent.add(line)
    return shift


def _fixed_matches(before, after):
    """Use only matches forced by all shortest edit paths."""
    if len(before) == len(after) and (len(before) + 1) ** 2 > _GRID_BYTES:
        shift = _prefix_shift(before, after) or -_prefix_shift(after, before)
        if shift:
            for i in range(max(0, shift), len(before) + min(0, shift)):
                yield i, i - shift
            return
    if len(after) > len(before) and (len(before) + 1) * (len(after) + 1) <= _GRID_BYTES:
        # Keep live distance rows short even when a small block expands dramatically.
        for j, i in _fixed_matches(after, before):
            yield i, j
        return
    grid = _edit_grid(before, after)
    if grid is None:
        yield from _large_matches(before, after)
        return

    # Mark the outside paths in place, without a second per-line map.
    steps, start, width, shift = grid
    first_match, common_match = 8, 16
    for first, last in ((_DELETE, _INSERT), (_INSERT, _DELETE)):
        i, j = len(before), len(after)
        while i and j:
            cell = grid.cell(i, j)
            options = steps[cell]
            if options & first:
                step = first
            elif options & _DIAGONAL:
                step = _DIAGONAL
            else:
                step = last
            if step != _INSERT:
                i -= 1
            if step != _DELETE:
                j -= 1
            if step == _DIAGONAL and before[i] == after[j]:
                if options & first_match:
                    steps[cell] = common_match
                else:
                    steps[cell] |= first_match
    cell = steps.find(common_match)
    while cell >= 0:
        i, col = divmod(cell, width)
        yield i - 1, col + start + i * shift - 1
        cell = steps.find(common_match, cell + 1)


def _balanced_pairs(before, after, counts):
    left = (i for i, line in enumerate(before) if not counts[line])
    right = (j for j, line in enumerate(after) if not counts[line])
    return zip(left, right, strict=True)


def _can_keep_balanced_lines(before, after, counts, lower):
    """Prove the edit bound by replacing only the gaps between balanced lines."""
    start = other = cost = 0
    for i, j in _balanced_pairs(before, after, counts):
        cost += max(i - start, j - other)
        if cost > lower or before[i] != after[j]:
            return False
        start, other = i + 1, j + 1
    return cost + max(len(before) - start, len(after) - other) == lower


def _large_matches(before, after):
    """Bound space on long changes. Matching blocks alone do not prove alignment."""
    counts = Counter(before)
    counts.subtract(after)
    # Try the linear count proof before searching for matching blocks. A
    # deleted statement repeated across many similar blocks can make that
    # search quadratic even when the remaining lines are forced.
    if 0 not in counts.values():
        return
    lower = max(sum(value for value in counts.values() if value > 0),
                -sum(value for value in counts.values() if value < 0))
    if _can_keep_balanced_lines(before, after, counts, lower):
        # At the count bound every step must remove a surplus or supply a
        # deficit. All balanced occurrences must match in their original order.
        yield from _balanced_pairs(before, after, counts)
        return

    # The fallback needs more than twice the edit cost in unique pairs
    # in a single run. If even the entire input cannot supply them, avoid
    # searching for matching blocks in a shifted, repetitive sequence.
    occurrences = Counter(before)
    if sum(1 for line, n in occurrences.items() if n == 1 and not counts[line]) <= 2 * lower:
        return
    chunks = SequenceMatcher(None, before, after).get_opcodes()
    cost = sum(max(b-a, d-c) for tag, a, b, c, d in chunks if tag != "equal")

    # More than 'cost' unique pairs in a run forces at least one of them
    # to match. Between two such matches a shortest path cannot leave the run.
    for tag, a, b, c, _ in chunks:
        if tag != "equal" or b - a <= 2 * cost:
            continue
        unique = [i for i in range(a, b) if occurrences[before[i]] == 1 and not counts[before[i]]]
        if len(unique) > 2 * cost:
            for i in range(unique[cost], unique[-cost - 1] + 1):
                yield i, c + i - a


def _fixed_edge(original, lines, count, *, suffix=False):
    # A matching prefix can slide only if its last line occurs farther
    # along one of the two inputs. Leave those repetitions in the edit grid.
    if not count:
        return 0
    rest = set(original[:-count] if suffix else original[count:])
    rest.update(lines[:-count] if suffix else lines[count:])
    while count and original[-count if suffix else count - 1] in rest:
        count -= 1
    return count


def _edits(original, lines):
    """Surround each ambiguous change by its nearest proven matches."""
    limit = min(len(original), len(lines))
    start = 0
    while start < limit and original[start] == lines[start]:
        start += 1
    if start == len(original) == len(lines):
        return
    suffix = 0
    while suffix < limit and original[-suffix - 1] == lines[-suffix - 1]:
        suffix += 1
    if abs(len(original) - len(lines)) == 1 and start + suffix >= limit:
        # A single insertion or deletion can slide through identical lines.
        a, b = limit - suffix, len(original) - (limit - start)
        yield a, b, lines[a:len(lines) - (limit - start)]
        return
    if len(original) == len(lines):
        stop = len(original) - suffix
        if stop == start + 1:
            yield start, stop, [lines[start]]
            return
        # If no replaced value is introduced elsewhere, every changed
        # position consumes a surplus and supplies a deficit. Only positional
        # substitutions can attain that bound, even with repeated neighbours.
        replaced = {original[i] for i in range(start, stop) if original[i] != lines[i]}
        if replaced.isdisjoint(lines[i] for i in range(start, stop) if original[i] != lines[i]):
            for i in range(start, stop):
                if original[i] != lines[i]:
                    yield i, i + 1, [lines[i]]
            return

    start = _fixed_edge(original, lines, start)
    suffix = _fixed_edge(original, lines, min(suffix, limit - start), suffix=True)
    before = original[start:len(original) - suffix]
    after = lines[start:len(lines) - suffix]
    if not before or not after:
        yield start, start + len(before), after
        return
    a = b = 0
    for i, j in _fixed_matches(before, after):
        if a != i or b != j:
            yield start + a, start + i, after[b:j]
        a, b = i + 1, j + 1
    if a != len(before) or b != len(after):
        yield start + a, start + len(before), after[b:]


def _line_choices(grid, lines, row, column):
    """One base line and the gap after it, walking any shortest path backwards."""
    if not row:
        yield 0, None, lines[:column]
        return
    stop = column
    while column:
        steps = grid.steps[grid.cell(row, column)]
        if steps & _DELETE:
            yield column, None, lines[column:stop]
        if steps & _DIAGONAL:
            yield column - 1, lines[column - 1], lines[column:stop]
        if not steps & _INSERT:
            return
        column -= 1
    yield 0, None, lines[:stop]


def _consensus(before, left, right):
    """For overlapping changes, accept only a common output of every shortest alignment.

    A pair of columns at the same base line has the same possible prefixes.
    Two different merged suffixes at that point already disprove uniqueness.
    Stop on the first ambiguity or if the bounded proof would be too large.
    """
    if len(before) == 1 and max(len(left), len(right)) <= 1:
        return left if left == right else None
    local = _edit_grid(before, left)
    remote = _edit_grid(before, right)
    suffixes = {(len(left), len(right)): ()}
    budget = _GRID_BYTES // 8  # bound the total number of copied line references
    for row in range(len(before), -1, -1):
        original = before[row - 1] if row else None
        previous = {}
        for (j, k), suffix in suffixes.items():
            for a, x, added in _line_choices(local, left, row, j):
                for b, y, other in _line_choices(remote, right, row, k):
                    if x != y and x != original and y != original:
                        return None
                    if added and other and added != other:
                        return None
                    line = y if x == original else x
                    gap = added or other
                    budget -= 1 + len(gap) + len(suffix)
                    if budget < 0:
                        return None
                    result = (() if line is None else (line,)) + gap + suffix
                    if previous.setdefault((a, b), result) != result:
                        return None
        suffixes = previous
    return suffixes[0, 0]


def _regions(edits):
    """Join overlapping runs and adjacent runs that could both insert in the same gap."""
    first = stop = 0
    trailing = False
    for pos, (start, end, lines, _) in enumerate(edits):
        # A nonempty base span replaced by zero or one line never needs an insertion.
        inserts = start == end or len(lines) > 1
        if pos and (start > stop or start == stop and not (trailing and inserts)):
            yield first, pos, stop
            first, stop, trailing = pos, start, False
        if end > stop:
            stop, trailing = end, inserts
        elif end == stop:
            trailing |= inserts
    if edits:
        yield first, len(edits), stop


def _replay(original, start, stop, edits, side):
    result = []
    for a, b, lines, which in edits:
        if which == side:
            result.extend(original[start:a])
            result.extend(lines)
            start = b
    result.extend(original[start:stop])
    return tuple(result)


def _merge_region(original, start, stop, edits):
    size = stop - start
    if not size:
        added = edits[0][2]
        return added if all(lines == added for _, _, lines, _ in edits) else None
    if all(not lines for _, _, lines, _ in edits):
        return ()
    # In a uniform run, a pure insertion on one side and a pure deletion
    # on the other commute at every possible placement. Two insertions or
    # two deletions do not have that property.
    if len(edits) == 2 and all(a == start and b == stop for a, b, _, _ in edits):
        shorter, longer = sorted(len(lines) for _, _, lines, _ in edits)
        line = original[start]
        if (shorter < size < longer
                and all(original[i] == line for i in range(start + 1, stop))
                and all(text == line for _, _, lines, _ in edits for text in lines)):
            return [line] * (shorter + longer - size)
    # Count both grids before allocating input slices. Each unmodified base
    # line belongs to both sides, changed ranges replace only their own side.
    columns = 2 * (size + 1) + sum(len(lines) - (b - a) for a, b, lines, _ in edits)
    if (size + 1) * columns > _GRID_BYTES:
        return None
    return _consensus(original[start:stop],
                      _replay(original, start, stop, edits, 0),
                      _replay(original, start, stop, edits, 1))


def _body_lines(text):
    # Strip the signature from the first line only. Removing it before
    # splitting would keep three extra copies of the entire input alive.
    if text == _BOM:
        return []
    lines = text.splitlines(keepends=True)
    if text.startswith(_BOM):
        lines[0] = lines[0][1:]
    return lines


def merge_text(base, local, remote, conflicts=None):
    """Keep a leading Unicode signature separate from edits to the first line."""
    if local == base or local == remote:
        return remote
    if remote == base:
        return local
    signed = local.startswith(_BOM)
    if signed != remote.startswith(_BOM):
        # Only one side changed the signature. The bodies can still be identical.
        marked, plain = (local, remote) if signed else (remote, local)
        signed = not base.startswith(_BOM)
        if len(marked) == len(plain) + 1 and marked.endswith(plain):
            return marked if signed else plain
    original = _body_lines(base)
    edits = sorted(((*edit, side) for side, text in enumerate((local, remote))
                    for edit in _edits(original, _body_lines(text))),
                   key=lambda edit: (edit[0], edit[1]))
    overlaps = []
    result = []
    cursor = 0
    for first, last, stop in _regions(edits):
        start, _, lines, _ = edits[first]
        if last > first + 1:
            lines = _merge_region(original, start, stop, edits[first:last])
        if lines is None:
            overlaps.append(edits[first + 1][0] + 1)
        elif not overlaps:
            result.extend(original[cursor:start])
            result.extend(lines)
        cursor = stop
    if not overlaps:
        result.extend(original[cursor:])
        # A missing terminator can absorb the next edit. A standalone CR
        # followed by a separately chosen blank LF line becomes a single CRLF.
        mixed = ("\r" in local or "\r" in remote) and "\n" in result
        if mixed or not (local.endswith(_LINE_ENDINGS) and remote.endswith(_LINE_ENDINGS)):
            for pos in range(len(result) - 1):
                if (not result[pos].endswith(_LINE_ENDINGS)
                        or result[pos + 1] == "\n" and result[pos].endswith("\r")):
                    overlaps.append(pos + 2)
                    break
    if overlaps:
        if conflicts is not None:
            conflicts.extend(dict.fromkeys(overlaps))
        return None
    if signed:
        result.insert(0, _BOM)
    return "".join(result)
