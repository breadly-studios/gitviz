"""How every log line is written: no text of others can add a line or drive a terminal."""

from __future__ import annotations

import logging

# C0, DEL, C1, and characters that break a line or
# turn its direction in some viewers.
_CODES = (
    *range(0x20), *range(0x7F, 0xA0),
    0x2028, 0x2029, *range(0x202A, 0x202F), *range(0x2066, 0x206A),
)  # fmt: skip
_TABLE = str.maketrans({c: f"\\x{c:02x}" if c < 0x100 else f"\\u{c:04x}" for c in _CODES})


def escape(text: str) -> str:
    return text.translate(_TABLE)


class LogFormatter(logging.Formatter):
    """Escapes control characters. The lines of a traceback stay lines, but are indented."""

    def formatMessage(self, record: logging.LogRecord) -> str:
        return escape(super().formatMessage(record))

    def formatException(self, ei: object) -> str:
        text = super().formatException(ei)  # type: ignore[arg-type]
        return "\n".join(f"  {escape(line)}" for line in text.split("\n"))
