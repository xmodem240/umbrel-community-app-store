#!/usr/bin/env python3
"""
AxePool - a saved copy of the app's log for the dashboard's Logs card.

The container's own log (docker logs) is lost on an app update and is awkward
to reach on Umbrel, and restarting the app is often how a problem gets cleared,
which is exactly when the lines explaining it matter. So every log line at INFO
and above is also appended to logs/axepool.log under APP_DATA_DIR, with the full
UTC date and time, and GET /logs reads it back.

Bounded on purpose: the file rotates at MAX_BYTES and one old copy is kept, so
it never holds more than about 2 MB. Per-share ACCEPT lines (one every few
seconds per miner) are left out of this copy, or they would push everything
else out within hours; they are still in the container log.

Before a line is saved, the path and query of any URL in it are cut, so a
webhook token never reaches the Logs card or a copied log. Writing is
best-effort: a line that cannot be saved never takes the pool down.

Standard library only.
"""

import calendar
import logging
import logging.handlers
import os
import re
import time

MAX_BYTES = 1024 * 1024          # per file; one rotated copy is kept -> ~2 MB
BACKUPS = 1
FILE_NAME = "axepool.log"
MAX_LIMIT = 1000                 # lines one /logs request may return
MAX_LINE = 4000                  # characters kept of one record (tracebacks)
MAX_QUERY = 100
LEVELS = {"debug": 10, "info": 20, "warning": 30, "error": 40}
# Records carrying this attribute (log.info(..., extra={QUIET: True})) go to the
# container log only.
QUIET = "axepool_quiet"

_LINE = re.compile(r"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) ([A-Z]+) (.*)$")
# scheme://[user:pass@]host[:port] then anything up to whitespace
_URL = re.compile(r"\b([A-Za-z][A-Za-z0-9+.\-]*://)(?:[^\s/@]*@)?([^\s/?#]+)(\S*)")
_LEVEL_NO = {"DEBUG": 10, "INFO": 20, "WARNING": 30, "ERROR": 40, "CRITICAL": 50}


def log_dir(env=os.environ):
    """Where the file lives: SOLOBCH_LOG_DIR, else APP_DATA_DIR/logs, else None."""
    explicit = env.get("SOLOBCH_LOG_DIR")
    if explicit:
        return explicit
    data = env.get("APP_DATA_DIR")
    return os.path.join(data, "logs") if data else None


def scrub(text):
    """Cut the path, query and any user:password from URLs in a log line."""
    def cut(m):
        rest = m.group(3)
        return m.group(1) + m.group(2) + ("" if rest in ("", "/") else "/…")
    return _URL.sub(cut, text)


class _Formatter(logging.Formatter):
    converter = time.gmtime

    def __init__(self):
        super().__init__("%(asctime)s %(levelname)s %(message)s", "%Y-%m-%dT%H:%M:%SZ")

    def format(self, record):
        return scrub(super().format(record))


class _Filter(logging.Filter):
    def filter(self, record):
        return not getattr(record, QUIET, False)


class _Handler(logging.handlers.RotatingFileHandler):
    def handleError(self, record):
        pass                     # best-effort: never print or raise from logging


_installed = None


def install(directory=None, logger=None):
    """Attach the file handler (once). Returns the file path, or None when there
    is nowhere to write (no data dir, or it cannot be created)."""
    global _installed
    if _installed:
        return _installed
    directory = directory or log_dir()
    if not directory:
        return None
    try:
        os.makedirs(directory, mode=0o700, exist_ok=True)
        path = os.path.join(directory, FILE_NAME)
        h = _Handler(path, maxBytes=MAX_BYTES, backupCount=BACKUPS, encoding="utf-8",
                     delay=False)
    except OSError as e:
        logging.getLogger("solobch").warning("Logs card disabled: cannot write %s (%s)",
                                             directory, e)
        return None
    h.setLevel(logging.INFO)
    h.setFormatter(_Formatter())
    h.addFilter(_Filter())
    (logger or logging.getLogger()).addHandler(h)
    _installed = path
    return path


def installed_path():
    return _installed


def _records(path):
    """Parse the rotated copy then the live file into (ts, level, message), oldest
    first. Lines without a timestamp (traceback lines) join the record above."""
    out = []
    for p in (path + ".1", path):
        try:
            with open(p, "r", encoding="utf-8", errors="replace") as f:
                data = f.read()
        except OSError:
            continue                          # not there yet, or mid-rotation
        for raw in data.splitlines():
            m = _LINE.match(raw)
            if m:
                out.append([m.group(1), m.group(2), m.group(3)])
            elif out and raw:
                if len(out[-1][2]) < MAX_LINE:
                    out[-1][2] += "\n" + raw
    for r in out:
        if len(r[2]) > MAX_LINE:
            r[2] = r[2][:MAX_LINE] + " …"
    return out


def _epoch(ts):
    try:
        return float(calendar.timegm(time.strptime(ts, "%Y-%m-%dT%H:%M:%SZ")))
    except (ValueError, OverflowError):
        return None


def read_recent(path=None, level="info", q="", limit=300, now=None):
    """The newest `limit` records at or above `level` containing `q` (case
    blind), oldest first, plus warning/error counts for the last 24 hours."""
    path = path or _installed
    if not path:
        return {"available": False,
                "error": "No log file: the app has no data folder to save one in."}
    min_no = LEVELS.get(str(level).lower(), 20)
    q = str(q or "")[:MAX_QUERY].lower()
    try:
        limit = max(0, min(MAX_LIMIT, int(limit)))
    except (TypeError, ValueError):
        limit = 300
    now = time.time() if now is None else now
    recs = _records(path)
    warn = err = 0
    matched = []
    for ts, lv, msg in recs:
        no = _LEVEL_NO.get(lv, 20)
        if no >= 30:
            t = _epoch(ts)
            if t is not None and now - t <= 86400:
                if no >= 40:
                    err += 1
                else:
                    warn += 1
        if no < min_no:
            continue
        if q and q not in msg.lower():
            continue
        matched.append({"ts": ts, "level": lv, "msg": msg})
    sizes = 0
    for p in (path, path + ".1"):
        try:
            sizes += os.path.getsize(p)
        except OSError:
            pass
    return {"available": True,
            "lines": matched[-limit:] if limit else [],
            "matched": len(matched),
            "oldest": recs[0][0] if recs else None,
            "bytes": sizes,
            "counts_24h": {"warning": warn, "error": err}}


class RepeatLog:
    """Log a recurring problem once in full, then a count at most every `every`
    seconds, so a failure repeating every 2 s is visible without flooding."""

    def __init__(self, logger, every=600.0, now=time.monotonic):
        self.log = logger
        self.every = every
        self.now = now
        self.seen = {}                        # key -> [first_logged, last_logged, repeats]

    def problem(self, key, msg, *args, exc_info=None):
        t = self.now()
        s = self.seen.get(key)
        if s is None:
            self.seen[key] = [t, t, 0]
            self.log.warning(msg, *args, exc_info=exc_info)
            return True
        s[2] += 1
        if t - s[1] >= self.every:
            self.log.warning(msg + " (repeated %d times in the last %.0f min)",
                             *args, s[2], (t - s[1]) / 60.0)
            s[1], s[2] = t, 0
            return True
        return False

    def clear(self, key, msg=None, *args):
        """The problem stopped; say so once if it had been reported."""
        s = self.seen.pop(key, None)
        if s is not None and msg:
            self.log.info(msg, *args)
        return s is not None
