"""Run the standard CI discovery suite in parallel, keeping module fixtures together."""

from concurrent.futures import ProcessPoolExecutor
import io
from pathlib import Path
import sys
import unittest


def run_module(suite):
    log = io.StringIO()
    result = unittest.TextTestRunner(stream=log, verbosity=2).run(suite)
    return log.getvalue(), result.testsRun, len(result.skipped), result.wasSuccessful()


def main():
    suite = unittest.defaultTestLoader.discover(str(Path(__file__).parent))
    expected = suite.countTestCases()
    if not expected:
        raise SystemExit("No Python regressions discovered")

    # Pass whole discovery groups to workers so setUpModule and setUpClass run once.
    passed = True
    total = skipped = 0
    with ProcessPoolExecutor(max_workers=4) as pool:
        for output, count, skips, ok in pool.map(run_module, suite):
            sys.stderr.write(output)
            total += count
            skipped += skips
            passed = passed and ok
    print(f"Python regressions: {total} run, {skipped} skipped, {expected} discovered")
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
