"""Report the current workspace setup phase to the CLI or ToolHost."""

from contextlib import contextmanager
from contextvars import ContextVar


_output = ContextVar("setup_progress_output", default=None)


@contextmanager
def output_to(write):
    token = _output.set(write)
    try:
        yield
    finally:
        _output.reset(token)


def begin(phase):
    if (write := _output.get()) is not None:
        write(phase)
