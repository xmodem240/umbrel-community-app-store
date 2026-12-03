#!/usr/bin/env python3
"""
AxePool - Logs card and miner-monitoring log line tests.

Covers the saved log (log_store.py: format, UTC time, rotation and size cap,
URL scrubbing, the share-line exclusion filter, filters and 24 h counts), the
GET /logs route and the dashboard script, the poller's transition / discovery /
summary lines, and the case this release exists for: a monitoring round that
freezes. A miner read is held open on purpose and the watchdog must say which
step and which miner it is stuck on, then say when it moves on, and the line
must reach the saved file that the Logs card reads.

Offline, standard library only (node is used to syntax-check the dashboard
script when it is installed):   cd server && python3 test_logs.py
"""
import asyncio
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time

DATA_DIR = tempfile.mkdtemp(prefix="axepool-logs-test-")
os.environ["APP_DATA_DIR"] = DATA_DIR
for k in list(os.environ):
    if k.startswith(("SOLOBCH_", "BCHN_")):
        del os.environ[k]
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import log_store                                 # noqa: E402
import miner_poller as mp                        # noqa: E402
# Pollers built here would read this machine's /proc/net/route for Docker gateway
# addresses (a CI runner has 172.17.0.1); tests choose their own, so ignore it.
mp.ROUTE_FILE = os.devnull
import stratum                                   # noqa: E402
import status                                    # noqa: E402

ok = fail = 0
# Results only: the server's console handler (stratum's basicConfig) is muted here.
for _h in list(logging.getLogger().handlers):
    logging.getLogger().removeHandler(_h)
logging.getLogger().addHandler(logging.NullHandler())


def check(label, cond):
    global ok, fail
    if cond:
        ok += 1
        print(f"PASS  {label}")
    else:
        fail += 1
        print(f"FAIL  {label}")


AXE = json.load(open(os.path.join(HERE, "fixtures", "axeos_v2.15.4_naja_duo.json")))
USER = AXE["stratumUser"]


class Grab(logging.Handler):
    """Collects (levelname, message) from a logger."""

    def __init__(self):
        super().__init__(logging.DEBUG)
        self.recs = []

    def emit(self, r):
        self.recs.append((r.levelname, r.getMessage()))

    def has(self, level, pattern):
        return [m for lv, m in self.recs if lv == level and re.search(pattern, m)]


def grab(name="solobch"):
    lg = logging.getLogger(name)
    lg.setLevel(logging.DEBUG)
    g = Grab()
    lg.addHandler(g)
    return lg, g


def fresh_store(directory):
    """Install log_store onto a private logger in `directory` (install is once
    per process in production; reset it for each test)."""
    log_store._installed = None
    lg = logging.getLogger(f"axepool.test.{os.path.basename(directory)}")
    lg.handlers[:] = []
    lg.setLevel(logging.DEBUG)
    lg.propagate = False
    path = log_store.install(directory, logger=lg)
    return lg, path


# --------------------------------------------------------------------------- #
def test_file_format_and_filters():
    # Run in a non-UTC zone so "saved in UTC" is a real check (Umbrel containers
    # are usually UTC already, which would hide a local-time bug).
    old_tz = os.environ.get("TZ")
    os.environ["TZ"] = "America/Chicago"
    time.tzset()
    try:
        _file_format_and_filters()
    finally:
        if old_tz is None:
            os.environ.pop("TZ", None)
        else:
            os.environ["TZ"] = old_tz
        time.tzset()


def _file_format_and_filters():
    d = os.path.join(DATA_DIR, "fmt")
    lg, path = fresh_store(d)
    check("install returns the file path under the given directory",
          path == os.path.join(d, "axepool.log"))
    check("logs directory is private (0700)", (os.stat(d).st_mode & 0o777) == 0o700)
    lg.debug("debug line not saved")
    lg.info("hello info")
    lg.warning("careful: Webhook https://discord.com/api/webhooks/123/SECRETTOKEN?x=1 failed")
    lg.info("node http://user:hunter2@10.21.21.8:8332/wallet x")
    lg.info("Point miners at stratum+tcp://<umbrel-ip>:3344  ok; ui http://<umbrel-ip>:3335/")
    lg.info("an accepted share", extra={log_store.QUIET: True})
    try:
        raise ValueError("boom inside")
    except ValueError:
        lg.exception("round failed")
    raw = open(path).read()
    lines = raw.splitlines()
    check("each saved line starts with a full UTC date-time",
          bool(re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ INFO hello info$", lines[0])))
    saved_t = log_store._epoch(lines[0][:20])
    check("timestamp is UTC even with TZ=America/Chicago (within 10 s of now)",
          saved_t is not None and abs(saved_t - time.time()) < 10)
    check("DEBUG lines are not saved", "debug line not saved" not in raw)
    check("QUIET (per-share) lines are not saved", "an accepted share" not in raw)
    check("webhook token is cut from the saved line",
          "SECRETTOKEN" not in raw and "https://discord.com/…" in raw)
    check("user:password in a URL is cut", "hunter2" not in raw and "user:" not in raw
          and "http://10.21.21.8:8332/…" in raw)
    check("URLs without a path are left readable",
          "stratum+tcp://<umbrel-ip>:3344" in raw and "http://<umbrel-ip>:3335 " not in raw
          and "http://<umbrel-ip>:3335" in raw)
    r = log_store.read_recent(path)
    msgs = [x["msg"] for x in r["lines"]]
    tb = [m for m in msgs if m.startswith("round failed")]
    check("traceback lines join their record (one record, with the traceback)",
          len(tb) == 1 and "Traceback" in tb[0] and "ValueError: boom inside" in tb[0])
    check("records come back oldest first", msgs[0] == "hello info")
    w = log_store.read_recent(path, level="warning")
    check("level=warning keeps WARNING and ERROR only",
          {x["level"] for x in w["lines"]} == {"WARNING", "ERROR"} and w["matched"] == 2)
    e = log_store.read_recent(path, level="error")
    check("level=error keeps ERROR only", [x["level"] for x in e["lines"]] == ["ERROR"])
    q = log_store.read_recent(path, q="HELLO")
    check("search is case blind", q["matched"] == 1 and q["lines"][0]["msg"] == "hello info")
    lim = log_store.read_recent(path, limit=2)
    check("limit returns the newest N", len(lim["lines"]) == 2
          and lim["lines"][-1]["msg"].startswith("round failed") and lim["matched"] == 5)
    z = log_store.read_recent(path, limit=0)
    check("limit=0 returns counts only", z["lines"] == [] and z["matched"] == 5)
    check("24 h counts: 1 warning, 1 error", z["counts_24h"] == {"warning": 1, "error": 1})
    big = log_store.read_recent(path, limit="99999")
    check("limit is capped and a string limit is accepted", len(big["lines"]) == 5)
    bad = log_store.read_recent(path, limit="lots", level="nonsense")
    check("bad limit/level fall back to defaults", bad["available"] and bad["matched"] == 5)
    check("search text is capped at 100 characters",
          log_store.read_recent(path, q="x" * 500)["matched"] == 0)


def test_counts_window_and_continuations():
    d = os.path.join(DATA_DIR, "win")
    os.makedirs(d)
    path = os.path.join(d, "axepool.log")
    now = time.time()
    old = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - 2 * 86400))
    new = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - 3600))
    with open(path + ".1", "w") as f:
        f.write(f"{old} WARNING two days ago\n{old} ERROR also old\n")
    with open(path, "w") as f:
        f.write(f"orphan line before any record\n{new} WARNING an hour ago\n"
                f"  continuation\n{new} INFO fine\n")
    r = log_store.read_recent(path, now=now)
    check("rotated copy is read first (oldest)", r["lines"][0]["msg"] == "two days ago"
          and r["oldest"] == old)
    check("24 h counts leave out lines older than a day",
          r["counts_24h"] == {"warning": 1, "error": 0})
    check("a continuation joins the record above",
          any(x["msg"] == "an hour ago\n  continuation" for x in r["lines"]))
    check("a line before any record is dropped, not crashed on", r["matched"] == 4)
    huge = "x" * 10000
    with open(path, "a") as f:
        f.write(f"{new} INFO {huge}\n")
    r = log_store.read_recent(path, now=now)
    check("a very long record is cut", len(r["lines"][-1]["msg"]) <= log_store.MAX_LINE + 2)


def test_rotation_cap():
    d = os.path.join(DATA_DIR, "rot")
    lg, path = fresh_store(d)
    line = "y" * 200
    for i in range(14000):                        # ~3 MB of log
        lg.info("line %06d %s", i, line)
    total = sum(os.path.getsize(p) for p in (path, path + ".1") if os.path.exists(p))
    check(f"saved log stays near 2 MB after ~3 MB written ({total} bytes)",
          total <= 2 * log_store.MAX_BYTES + 4096)
    check("exactly one rotated copy is kept", os.path.exists(path + ".1")
          and not os.path.exists(path + ".2"))
    r = log_store.read_recent(path, limit=1)
    check("newest line is readable after rotation", r["lines"][0]["msg"].startswith("line 013999"))
    check("oldest kept line comes from the rotated copy",
          r["oldest"] is not None and r["matched"] > 4000)


def test_install_failures():
    log_store._installed = None
    saved_env = os.environ.pop("APP_DATA_DIR")
    try:
        check("no data dir: nothing installed", log_store.install(None) is None)
    finally:
        os.environ["APP_DATA_DIR"] = saved_env
    check("log_dir: SOLOBCH_LOG_DIR wins, else APP_DATA_DIR/logs",
          log_store.log_dir({"SOLOBCH_LOG_DIR": "/x", "APP_DATA_DIR": "/d"}) == "/x"
          and log_store.log_dir({"APP_DATA_DIR": "/d"}) == "/d/logs"
          and log_store.log_dir({}) is None)
    blocker = os.path.join(DATA_DIR, "afile")
    open(blocker, "w").close()
    lg = logging.getLogger("axepool.test.fail")
    lg.propagate = False
    check("unwritable location: install returns None, no exception",
          log_store.install(os.path.join(blocker, "logs"), logger=lg) is None)
    log_store._installed = None
    r = log_store.read_recent(None)
    check("read with nothing installed says unavailable", r["available"] is False)
    # A record that fails to format must not raise or print from the handler.
    lg2, path = fresh_store(os.path.join(DATA_DIR, "bad"))
    import io
    import contextlib
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        lg2.info("%d", "not a number")
        lg2.info("after")
    check("a bad record is skipped silently and logging continues",
          err.getvalue() == "" and "after" in open(path).read())


def test_repeat_log():
    lg, g = grab("axepool.test.repeat")
    t = [0.0]
    rl = log_store.RepeatLog(lg, every=600, now=lambda: t[0])
    check("first occurrence is logged", rl.problem("k", "bad %s", "x") is True)
    for _ in range(50):
        t[0] += 2
        rl.problem("k", "bad %s", "x")
    check("repeats inside the window are not logged", len(g.has("WARNING", "bad x")) == 1)
    t[0] = 601
    rl.problem("k", "bad %s", "x")
    rep = g.has("WARNING", r"repeated 51 times in the last 10 min")
    check("after the window a count line is logged", len(rep) == 1)
    check("clear logs once when it had been reported", rl.clear("k", "fine again") is True
          and len(g.has("INFO", "fine again")) == 1)
    check("clear of a key never reported logs nothing", rl.clear("k", "fine again") is False
          and len(g.has("INFO", "fine again")) == 1)
    rl.problem("other", "x %s", "1")
    check("separate keys are tracked separately", len(g.has("WARNING", "x 1")) == 1)


def test_logs_route_and_page():
    d = os.path.join(DATA_DIR, "route")
    lg, path = fresh_store(d)
    lg.info("route info")
    lg.warning("route warn")
    srv = status.StatusServer(None, None, "127.0.0.1", 0)

    async def get(p, method="GET"):
        st, ct, body = await srv._route(method, p, {}, b"")
        return st, ct, json.loads(body)
    st, ct, j = asyncio.run(get("/logs?level=warning&limit=10"))
    check("GET /logs returns JSON 200", st == "200 OK" and ct == "application/json")
    check("/logs filters by level", [x["msg"] for x in j["lines"]] == ["route warn"])
    check("/logs carries the app version label", j.get("version") == status.VERSION_LABEL)
    st, ct, j = asyncio.run(get("/logs?q=ROUTE%20INFO"))
    check("/logs search is URL-decoded", [x["msg"] for x in j["lines"]] == ["route info"])
    st, _ct, body = asyncio.run(srv._route("POST", "/logs", {}, b""))
    check("/logs is not served to POST", not body.startswith(b'{"available"'))
    st, ct, body = asyncio.run(srv._route("GET", "/", {}, b""))
    page = body.decode()
    check("dashboard has the Logs card after the blocks section",
          'id="logsCard"' in page and page.index('id="blocks"') < page.index('id="logsCard"')
          < page.index('id="foot"'))
    check("Logs card starts folded (no open attribute)",
          re.search(r'<details class="panel logs" id="logsCard"(?![^>]*\bopen\b)', page)
          is not None)
    check("Logs card has level, search, auto-refresh, refresh and copy controls",
          all(f'id="{i}"' in page for i in ("lgLevel", "lgQ", "lgAuto", "lgRefresh", "lgCopy")))
    m = re.search(r"<script>(.*)</script>", page, re.S)
    node = shutil.which("node")
    if node and m:
        js = os.path.join(DATA_DIR, "dash.js")
        open(js, "w").write(m.group(1))
        r = subprocess.run([node, "--check", js], capture_output=True, text=True)
        check("dashboard script parses (node --check)", r.returncode == 0)
        if r.returncode:
            print(r.stderr[:800])
        # Run the pure helpers of the Logs card under node.
        helpers = "\n".join(js_function(m.group(1), n)
                             for n in ("p2", "lgTime", "lgTz", "lgText", "esc"))
        probe = helpers + """
process.env.TZ='America/Chicago';
const l={ts:'2026-12-02T18:41:07Z',level:'WARNING',msg:'a <b> & c'};
console.log(JSON.stringify([lgTime(l.ts), lgText(l), esc(l.msg), lgTime('garbage')]));"""
        pj = os.path.join(DATA_DIR, "probe.js")
        open(pj, "w").write(probe)
        r = subprocess.run([node, pj], capture_output=True, text=True,
                           env={**os.environ, "TZ": "America/Chicago"})
        out = json.loads(r.stdout or "null") or ["", "", "", ""]
        check("UTC 18:41:07 shows as 12-02 12:41:07 in US Central", out[0] == "12-02 12:41:07")
        check("copied line has time, padded level and message",
              out[1] == "12-02 12:41:07 WARNING a <b> & c")
        check("message text is HTML-escaped in the view", out[2] == "a &lt;b&gt; &amp; c")
        check("an unparseable time is shown as-is, not 'Invalid Date'", out[3] == "garbage")
        run_lgload(node, m.group(1))
    else:
        print("SKIP  node not installed: dashboard script not executed")


def run_lgload(node, script):
    """Run the real lgLoad() and Copy handler under node with a stubbed page."""
    names = ("p2", "lgTime", "lgTz", "lgText", "esc", "lgLoad", "lgInit")
    decl = re.search(r"^let lgBusy=.*$", script, re.M).group(0)
    body = decl + "\n" + "\n".join(js_function(script, n) for n in names)
    harness = r"""
const els={};function el(id,extra){return els[id]||(els[id]=Object.assign({id,textContent:'',innerHTML:'',
 className:'',value:'',checked:true,open:false,scrollTop:0,clientHeight:100,scrollHeight:500,
 options:[{text:'All'},{text:'Warnings & errors'}],selectedIndex:0,listeners:{},
 addEventListener(t,f){this.listeners[t]=f;}},extra||{}));}
globalThis.document={hidden:false,getElementById:el};
let copied=null,toasted=null;globalThis.cp=(t,w)=>{copied=t;toasted=w;};globalThis.toast=m=>{toasted=m;};
globalThis.setInterval=()=>0;globalThis.setTimeout=(f)=>0;globalThis.clearTimeout=()=>0;
let urls=[];
globalThis.fetch=async u=>{urls.push(u);return {json:async()=>({available:true,version:'v0.5.6',
 lines:[{ts:'2026-12-02T18:41:07Z',level:'WARNING',msg:'stuck <b>x</b>'},{ts:'2026-12-02T18:42:00Z',level:'INFO',msg:'ok'}],
 matched:2,oldest:'2026-12-01T00:00:00Z',counts_24h:{warning:3,error:1}})};};
""" + body + r"""
(async()=>{
 el('lgLevel').value='warning';els.lgLevel.selectedIndex=1;el('lgQ').value='stuck now';
 await lgLoad(true);                                   // card closed: counts only
 const closedUrl=urls[0],hintClosed=els.lgHint.textContent,viewClosed=els.lgView.innerHTML;
 els.logsCard.open=true;await lgLoad(true);           // open: lines
 lgInit();els.lgCopy.listeners.click();
 console.log(JSON.stringify({closedUrl,openUrl:urls[1],hintClosed,hintCls:els.lgHint.className,
  viewClosed,view:els.lgView.innerHTML,meta:els.lgMeta.textContent,scroll:els.lgView.scrollTop,
  copied,toasted}));
})();
"""
    pj = os.path.join(DATA_DIR, "lgload.js")
    open(pj, "w").write(harness)
    r = subprocess.run([node, pj], capture_output=True, text=True,
                       env={**os.environ, "TZ": "America/Chicago"})
    try:
        o = json.loads(r.stdout)
    except ValueError:
        print(r.stdout[:500], r.stderr[:1500])
        o = {}
    check("closed card asks for counts only (limit=0) with the chosen filters",
          o.get("closedUrl") == "/logs?level=warning&q=stuck%20now&limit=0")
    check("closed card shows the 24 h counts in its title, in red for errors",
          o.get("hintClosed") == "· 1 error, 3 warnings in the last 24 h"
          and "bad" in o.get("hintCls", ""))
    check("closed card does not render lines", o.get("viewClosed") == "")
    check("open card asks for up to 500 lines", str(o.get("openUrl", "")).endswith("&limit=500"))
    check("open card renders escaped lines with the warning colour",
          '<span class="lw">12-02 12:41:07 WARNING stuck &lt;b&gt;x&lt;/b&gt;</span>'
          in o.get("view", "") and "<b>x" not in o.get("view", ""))
    check("open card says how many lines and the time zone",
          "Showing 2 of 2 matching lines" in o.get("meta", "")
          and "(UTC-06:00)" in o.get("meta", ""))
    check("open card scrolls to the newest line", o.get("scroll") == 500)
    cpd = o.get("copied") or ""
    check("Copy puts a header (version, zone, filter, search) and the lines on the clipboard",
          cpd.startswith("AxePool v0.5.6 logs · copied ") and "UTC-06:00" in cpd
          and "Warnings & errors" in cpd and 'search "stuck now"' in cpd
          and cpd.endswith("12-02 12:41:07 WARNING stuck <b>x</b>\n12-02 12:42:00 INFO    ok")
          and o.get("toasted") == "2 log lines")


def js_function(src, name):
    """The full text of `function name(...){...}` from the page script."""
    i = src.index(f"function {name}(")
    if src[max(0, i - 6):i] == "async ":
        i -= 6
    j = src.index("{", i)
    depth = 0
    for k in range(j, len(src)):
        depth += {"{": 1, "}": -1}.get(src[k], 0)
        if depth == 0:
            return src[i:k + 1]
    raise ValueError(name)


# --------------------------------------------------------------------------- #
class FakeClient:
    def __init__(self, ip, user=USER, worker="rig"):
        self.peer = (ip, 5555)
        self.authorized = True
        self.internal = False
        self.monitor = None
        self.raw_user = user
        self.worker = worker
        self.seeded = True
        self.devices = []

    def _tag(self):
        return f"[{self.worker}]"

    def note_device(self, d):
        self.devices.append(d)

    async def maybe_seed(self, d):
        return None


def test_poller_lines():
    lg, g = grab("solobch.poller")
    clock = [1000.0]
    up = {"on": True}

    def fetch(ip, port):
        if not up["on"]:
            raise TimeoutError("timed out")
        return AXE
    p = mp.MinerPoller(fetch=fetch, now=lambda: clock[0], wall=lambda: clock[0])
    clients = [FakeClient("192.168.50.175")]

    async def rounds(n, step=2.0):
        for _ in range(n):
            clock[0] += step
            p.note_connections(clients)
            await p.poll_due()

    asyncio.run(rounds(3))
    check("new address is logged once", len(g.has("INFO", r"will read 192\.168\.50\.175:80")) == 1)
    check("first answer is logged once with firmware and version",
          len(g.has("INFO", r"192\.168\.50\.175:80 answered \(axeos v2\.15\.4")) == 1)
    up["on"] = False
    asyncio.run(rounds(400))
    w1 = g.has("WARNING", r"192\.168\.50\.175:80 did not answer: TimeoutError")
    off = g.has("WARNING", r"now shown offline \(3 failed reads")
    check("first failure of a known miner is one WARNING", len(w1) == 1)
    check("reaching offline is one WARNING", len(off) == 1)
    check("later failures are not logged each time", len(g.recs) < 10)
    up["on"] = True
    asyncio.run(rounds(70))
    back = g.has("INFO", r"answering again after \d+ failed reads \(last good read")
    check("recovery is one INFO with the number of failed reads", len(back) == 1)
    # never-answered address: INFO, not WARNING
    g.recs.clear()
    p2 = mp.MinerPoller(fetch=lambda ip, port: (_ for _ in ()).throw(ConnectionRefusedError()),
                        now=lambda: clock[0], wall=lambda: clock[0])
    p2.note_connections([FakeClient("172.17.0.1")])
    asyncio.run(p2.poll_due())
    check("an address that never answered fails at INFO (often a gateway, not a miner)",
          g.has("INFO", r"172\.17\.0\.1:80 did not answer") and not g.has("WARNING", "172.17"))
    # forgetting
    g.recs.clear()
    p.note_connections([])
    clock[0] += mp.FORGET_AUTO_AFTER + 5
    p.note_connections([])
    check("forgetting an address is logged",
          len(g.has("INFO", r"stopped reading 192\.168\.50\.175:80 \(no pool login")) == 1)
    # several logins from one address
    g.recs.clear()
    a = FakeClient("192.168.50.20", user="bitcoincash:qqabcdefghijklmnop1234.a")
    b = FakeClient("192.168.50.20", user="bitcoincash:qqabcdefghijklmnop1234.b")
    p.note_connections([a])
    p.note_connections([a, b])
    multi = g.has("INFO", r"192\.168\.50\.20:80 has 2 pool logins")
    check("two pool logins from one address are logged", len(multi) == 1)
    check("identities in log lines are shortened (no full payout address)",
          multi and "qqabcdefghijklmnop1234" not in multi[0] and "qqabcd…1234.a" in multi[0])
    lg.removeHandler(g)


def test_summary_and_slow_read():
    clock = [1000.0]
    p = mp.MinerPoller(fetch=lambda ip, port: AXE, now=lambda: clock[0], wall=lambda: clock[0])
    other = "bitcoincash:qzzzzzzzzzzzzzzzzzzzzzzzzzz9999.nerd"
    p.note_connections([FakeClient("192.168.50.175")])
    asyncio.run(p.poll_due())
    clock[0] += 4
    s = p.summary([USER, other])
    check("summary names the address, state and last read",
          "192.168.50.175:80 mining (read 4 s ago)" in s)
    check("summary counts linked pool miners and names the unlinked one, shortened",
          "pool miners linked 1 of 2" in s and "not linked: qzzzzz…9999.nerd" in s
          and other not in s)
    check("summary with nothing to read", mp.MinerPoller(fetch=None).summary([])
          == "no miner addresses; pool miners linked 0 of 0")
    lg, g = grab("solobch.poller")
    old = mp.SLOW_READ
    mp.SLOW_READ = 0.2

    def slow(ip, port):
        time.sleep(0.4)
        return AXE
    ps = mp.MinerPoller(fetch=slow)
    ps.note_connections([FakeClient("192.168.50.9")])
    asyncio.run(ps.poll_due())
    mp.SLOW_READ = old
    check("a read slower than SLOW_READ is a WARNING naming the miner",
          len(g.has("WARNING", r"reading 192\.168\.50\.9:80 took 0\.\d s .*every miner waited"))
          == 1)
    check("nothing is left marked in flight after a round", ps.in_flight == {})
    lg.removeHandler(g)


def test_frozen_round():
    """The bug report: monitoring stops until the app is restarted. Freeze a
    read on purpose and check the log says where, then says when it recovers,
    and that the line lands in the saved file the Logs card reads."""
    d = os.path.join(DATA_DIR, "frozen")
    log_store._installed = None
    root = logging.getLogger()
    path = log_store.install(d, logger=root)
    lg, g = grab("solobch")
    release = threading.Event()

    def stuck(ip, port):
        release.wait(10)                          # a read that does not come back
        return AXE
    p = mp.MinerPoller(fetch=stuck)

    class Srv:
        clients = {FakeClient("192.168.50.175")}
    mon = stratum.MonitorState()
    problems = log_store.RepeatLog(logging.getLogger("solobch"))

    async def scenario():
        loop_t = asyncio.create_task(stratum.run_miner_monitoring(
            Srv, p, mon, problems, tick=0.05, summary_every=3600))
        dog_t = asyncio.create_task(stratum.watch_miner_monitoring(
            p, mon, check_every=0.05, stuck_after=0.3, repeat_every=3600))
        await asyncio.sleep(1.0)
        stuck_now = list(g.has("WARNING", r"miner monitoring stuck for \d+ s in step "
                                          r"'read miners' \(still reading 192\.168\.50\.175:80"))
        rounds_while_stuck = mon.rounds
        release.set()
        await asyncio.sleep(0.6)
        loop_t.cancel()
        dog_t.cancel()
        return stuck_now, rounds_while_stuck
    stuck_now, rounds_while_stuck = asyncio.run(scenario())
    check("frozen read: watchdog names the step and the miner being read",
          len(stuck_now) == 1)
    check("frozen read: no rounds completed while stuck (the reported symptom)",
          rounds_while_stuck == 0)
    check("frozen read: one stuck warning, not one per check",
          len(g.has("WARNING", "miner monitoring stuck")) == 1)
    check("released: watchdog says monitoring moved on",
          len(g.has("INFO", r"moved on after \d+ s stuck in step 'read miners'")) == 1)
    check("released: rounds complete again", mon.rounds > 0)
    saved = log_store.read_recent(path, level="warning")
    check("the stuck warning is in the saved file the Logs card reads",
          any("miner monitoring stuck" in x["msg"] for x in saved["lines"]))

    # stuck while seeding a difficulty (a socket write that never drains)
    g.recs.clear()
    gate = asyncio.Event

    class SeedClient(FakeClient):
        async def maybe_seed(self, d):
            await self.gate.wait()

    async def seed_case():
        c = SeedClient("192.168.50.176", user="bitcoincash:qqseed000000000000000.s",
                       worker="s")
        c.seeded = False
        c.gate = gate()
        fast = mp.MinerPoller(fetch=lambda ip, port: {**AXE, "stratumUser": c.raw_user})

        class S2:
            clients = {c}
        m2 = stratum.MonitorState()
        t1 = asyncio.create_task(stratum.run_miner_monitoring(
            S2, fast, m2, log_store.RepeatLog(logging.getLogger("solobch")), tick=0.05,
            summary_every=3600))
        t2 = asyncio.create_task(stratum.watch_miner_monitoring(
            fast, m2, check_every=0.05, stuck_after=0.3))
        await asyncio.sleep(1.0)
        c.gate.set()
        await asyncio.sleep(0.3)
        t1.cancel()
        t2.cancel()
    asyncio.run(seed_case())
    check("stuck in difficulty seeding: watchdog names that step and the miner",
          len(g.has("WARNING", r"stuck for \d+ s in step 'seed difficulty \[s\]'; ")) == 1)

    # a round that raises: one WARNING with traceback, then quiet, then recovery
    g.recs.clear()
    boom = {"on": True}

    class Boom(mp.MinerPoller):
        def note_connections(self, clients):
            if boom["on"]:
                raise RuntimeError("note failed")
            return super().note_connections(clients)

    async def boom_case():
        bp = Boom(fetch=lambda ip, port: AXE)
        m3 = stratum.MonitorState()
        t = asyncio.create_task(stratum.run_miner_monitoring(
            Srv, bp, m3, log_store.RepeatLog(logging.getLogger("solobch")), tick=0.02,
            summary_every=0.3))
        await asyncio.sleep(0.5)
        boom["on"] = False
        await asyncio.sleep(0.5)
        t.cancel()
        return m3
    m3 = asyncio.run(boom_case())
    fails = g.has("WARNING", r"round failed in step 'find miners': RuntimeError: note failed")
    check("a failing round is one WARNING (was a hidden debug line)", len(fails) == 1)
    check("the failing round's traceback is saved to the file",
          any("round failed" in x["msg"] and "Traceback" in x["msg"]
              for x in log_store.read_recent(path, level="warning")["lines"]))
    check("recovery after failing rounds is logged",
          len(g.has("INFO", "rounds completing again")) == 1 and m3.rounds > 0)
    summ = g.has("INFO", r"miner monitoring: \d+ rounds in \d+ min; 192\.168\.50\.175:80 ")
    check("periodic summary line is logged with the address list", len(summ) >= 1)
    root.handlers = [h for h in root.handlers if not isinstance(h, log_store._Handler)]
    lg.removeHandler(g)


def test_task_end_report():
    lg, g = grab("solobch")

    async def run():
        async def dies():
            raise KeyError("gone")

        async def returns():
            return None

        async def forever():
            await asyncio.sleep(100)
        ts = []
        for name, c in (("dies", dies()), ("returns", returns()), ("forever", forever())):
            t = asyncio.create_task(c)
            t.add_done_callback(stratum._report_task_end(name))
            ts.append(t)
        await asyncio.sleep(0.05)
        ts[2].cancel()
        await asyncio.sleep(0.05)
    asyncio.run(run())
    check("a background loop that raises is an ERROR naming it",
          len(g.has("ERROR", r"background task 'dies' ended with KeyError")) == 1)
    check("a background loop that returns is an ERROR",
          len(g.has("ERROR", r"background task 'returns' ended unexpectedly")) == 1)
    check("a cancelled loop (shutdown) is INFO only",
          len(g.has("INFO", r"background task 'forever' stopped")) == 1
          and not g.has("ERROR", "forever"))
    lg.removeHandler(g)


def test_main_wiring():
    """main() is not run here (it needs a node); check it wires the pieces."""
    import inspect
    src = inspect.getsource(stratum.main)
    check("main installs the saved log first", src.index("log_store.install()")
          < src.index("config.load()"))
    check("main runs the monitoring loop and its watchdog with done-callbacks",
          "run_miner_monitoring(server, poller, mon, poller_problems)" in src
          and "watch_miner_monitoring(poller, mon)" in src
          and "add_done_callback(_report_task_end(name))" in src)
    check("graph sample errors are no longer debug-only",
          'log.debug("metrics sample error' not in src and "metrics_problems.problem" in src)
    check("old silent monitoring error line is gone",
          'log.debug("miner poller error' not in inspect.getsource(stratum))


for t in (test_file_format_and_filters, test_counts_window_and_continuations,
          test_rotation_cap, test_install_failures, test_repeat_log,
          test_logs_route_and_page, test_poller_lines, test_summary_and_slow_read,
          test_frozen_round, test_task_end_report, test_main_wiring):
    try:
        t()
    except Exception as e:
        import traceback
        traceback.print_exc()
        check(f"{t.__name__} raised {type(e).__name__}: {e}", False)

print(f"\n{ok} passed, {fail} failed")
sys.exit(0 if fail == 0 else 1)
