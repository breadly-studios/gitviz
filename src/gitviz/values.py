"""Limits for single values of a history, applied as they are read.

git's output as a whole is limited, but one name, path or message in it can still be of any
length. Everything that is within the limits stays as it is.
"""

from __future__ import annotations

import hashlib
import re
from datetime import UTC, datetime

ELLIPSIS = "…"
MAX_NAME_LEN = 200
MAX_PATH_LEN = 1024
# Only the first line of a message is shown, and that is shortened again.
MAX_MESSAGE_BYTES = 4096
MAX_SHOWN = 80

FIRST_SECOND = int(datetime(1, 1, 1, tzinfo=UTC).timestamp())
LAST_SECOND = int(datetime(9999, 12, 31, 23, 59, 59, tzinfo=UTC).timestamp())
_MAX_DIGITS = 18
_NUMBER = re.compile(r"[+-]?[0-9]+")
# Those that JSON has no short form for; a tab or a newline stays.
_CONTROL = re.compile(r"[\x00-\x07\x0b\x0e-\x1f]")
_REPLACED = "\N{REPLACEMENT CHARACTER}"


def clamp(epoch: int) -> int:
    """Broken clocks can put a commit outside the years 1 to 9999, which no viewer can show."""
    return min(max(epoch, FIRST_SECOND), LAST_SECOND)


def read_time(text: str) -> int | None:
    """Seconds since 1970, or None if there is no usable date. git passes on what is stored."""
    text = text[: _MAX_DIGITS + 2]
    return clamp(int(text)) if _NUMBER.fullmatch(text) else None


def clean_name(text: str) -> str:
    """The name of an author or of a branch that is gone."""
    return _CONTROL.sub(_REPLACED, text[:MAX_NAME_LEN])


def clean_label(text: str, limit: int, raw: bytes | None = None) -> str:
    """Shorten a path or branch name. What had to be changed ends in a hash of the original.

    That keeps two of them apart when they differ only in what was cut or replaced.
    ``raw`` is the original of ``text`` where decoding may have lost something.
    """
    short = _CONTROL.sub(_REPLACED, text[:limit])
    if short == text and (raw is None or text.encode("utf-8", errors="replace") == raw):
        return text
    original = text.encode("utf-8", errors="replace") if raw is None else raw
    digest = hashlib.sha256(original).hexdigest()[:16]
    return f"{short[: limit - 17]}{ELLIPSIS}{digest}"


def cut_message(raw: bytes) -> bytes:
    """The start of a message, not cut within a character."""
    end = MAX_MESSAGE_BYTES
    if len(raw) <= end:
        return raw
    while end > MAX_MESSAGE_BYTES - 4 and raw[end] & 0xC0 == 0x80:
        end -= 1
    return raw[:end]


def shown(value: str | bytes) -> str:
    """A value for an error message."""
    return repr(value[:MAX_SHOWN])
