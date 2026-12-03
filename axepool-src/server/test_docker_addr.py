#!/usr/bin/env python3
"""
AxePool - miners arriving through Docker's forwarding (hidden addresses).

The reported bug, from the app's own Logs card (2026-12-03): before an Umbrel
reboot the miners connected from 192.168.50.74 / .141 / .16 and were read and
linked; after it, every login came from 10.21.0.1 (Docker's gateway), the poller
tried to read 10.21.0.1 (the Umbrel web page: JSONDecodeError), and no miner was
linked until the app was restarted.

This replays that log against the real poller and checks the fix:
  * the gateway address is never read;
  * each login's last real address is remembered on disk and read instead,
    linked only when the miner reports that same login (a DHCP address change
    or swap can never attach one miner's readings to another);
  * the dashboard/Settings plumbing (/devices "docker", the notice, the switch);
  * the one-time reconnect after startup: only forwarded mining logins, only
    once, only after the uptime/age thresholds, honours the switch, and reports
    whether it helped.

Offline, standard library only (node checks the dashboard notice when
installed):   cd server && python3 test_docker_addr.py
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
import time

DATA_DIR = tempfile.mkdtemp(prefix="axepool-docker-test-")
os.environ["APP_DATA_DIR"] = DATA_DIR
for k in list(os.environ):
    if k.startswith(("SOLOBCH_", "BCHN_")):
        del os.environ[k]
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import miner_poller as mp                        # noqa: E402
import stratum                                   # noqa: E402
import status                                    # noqa: E402
import config                                    # noqa: E402

for _h in list(logging.getLogger().handlers):    # results only on the console
    logging.getLogger().removeHandler(_h)
logging.getLogger().addHandler(logging.NullHandler())

ok = fail = 0


def check(label, cond):
    global ok, fail
    if cond:
        ok += 1
        print(f"PASS  {label}")
    else:
        fail += 1
        print(f"FAIL  {label}")


class Grab(logging.Handler):
    def __init__(self):
        super().__init__(logging.DEBUG)
        self.recs = []

    def emit(self, r):
        self.recs.append((r.levelname, r.getMessage()))

    def has(self, level, pattern):
        return [m for lv, m in self.recs if lv == level and re.search(pattern, m)]


def grab():
    lg = logging.getLogger("solobch")
    lg.setLevel(logging.DEBUG)
    g = Grab()
    lg.addHandler(g)
    return g


AXE = json.load(open(os.path.join(HERE, "fixtures", "axeos_v2.15.4_naja_duo.json")))
PAYOUT = "bc1qjutu3w0k8fa3jyqwzra2rpmjy00azhkqeew7fq"      # from the reported log
NAJA, NQ1, NQ2 = (f"{PAYOUT}.bitaxenaja", f"{PAYOUT}.NerdQAxe1", f"{PAYOUT}.NerdQAxe2")
GW = "10.21.0.1"


def miner(user, host):
    return {**AXE, "stratumUser": user, "hostname": host}


class Net:
    """The LAN as the poller sees it: ip -> what answers there."""

    def __init__(self, table):
        self.table = dict(table)
        self.calls = []

    def fetch(self, ip, port):
        self.calls.append(ip)
        v = self.table.get(ip)
        if v is None:
            raise TimeoutError("timed out")
        if v == "html":
            raise json.JSONDecodeError("Expecting value", "<!doctype html>", 0)
        return v


class C:
    """A Stratum connection as the poller and reconnect task see it."""

    def __init__(self, ip, user, age=600.0, authorized=True, internal=False,
                 monitor=None):
        self.peer = (ip, 50000)
        self.raw_user = user
        self.worker = user.split(".", 1)[1] if "." in user else user
        self.authorized = authorized
        self.internal = internal
        self.monitor = monitor
        self.connected_mono = time.monotonic() - age
        self.closed = False
        self.seeded = True
        outer = self

        class W:
            def close(self_):
                outer.closed = True
        self.writer = W()

    def _tag(self):
        return f"[{self.worker}]"

    def note_device(self, d):
        pass

    async def maybe_seed(self, d):
        return None


def route_hex(ip):
    import ipaddress
    return format(int.from_bytes(ipaddress.IPv4Address(ip).packed, "little"), "08X")


def route_table(rows):
    head = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT"
    out = [head]
    for iface, dest, gw, mask in rows:
        out.append("\t".join([iface, route_hex(dest), route_hex(gw), "0003", "0", "0", "0",
                              route_hex(mask), "0", "0", "0"]))
    return "\n".join(out) + "\n"


def tick(p, clients, rounds=1):
    async def run():
        for _ in range(rounds):
            p.note_connections(clients)
            await p.poll_due()
            for t in p.targets.values():
                t.next_due = 0                    # read every round in tests
    asyncio.run(run())
    return p.link(c.raw_user for c in clients)


# --------------------------------------------------------------------------- #
def test_gateways():
    umbrel = route_table([("eth0", "0.0.0.0", GW, "0.0.0.0"),
                          ("eth0", "10.21.0.0", "0.0.0.0", "255.255.0.0"),
                          ("eth1", "172.18.0.0", "0.0.0.0", "255.255.0.0"),
                          ("eth2", "10.9.9.9", "0.0.0.0", "255.255.255.255"),
                          ("lo", "127.0.0.0", "0.0.0.0", "255.0.0.0")])
    g = mp.docker_gateways(umbrel)
    check("Umbrel route table: default gateway and bridge gateways found",
          g == {"10.21.0.1", "172.18.0.1"})
    check("a /32 route and loopback add nothing", "10.9.9.10" not in g and "127.0.0.1" not in g)
    check("LAN miner addresses are never gateways",
          not g & {"192.168.50.74", "192.168.50.141", "192.168.50.16"})
    other = route_table([("eth0", "0.0.0.0", "10.0.0.254", "0.0.0.0"),
                         ("eth0", "10.0.0.0", "0.0.0.0", "255.255.255.0")])
    check("a default gateway that is not the bridge's first address is found too",
          mp.docker_gateways(other) == {"10.0.0.254", "10.0.0.1"})
    check("garbage lines are skipped", mp.docker_gateways("hdr\nx y z\neth0 ZZ 00 0 0 0 0 00\n")
          == frozenset())
    check("empty table: no gateways", mp.docker_gateways("") == frozenset())
    old = mp.ROUTE_FILE
    mp.ROUTE_FILE = os.path.join(DATA_DIR, "nope")
    check("unreadable route file: no gateways, no exception", mp.docker_gateways() == frozenset())
    mp.ROUTE_FILE = old
    real = mp.docker_gateways()
    check("reads this machine's /proc/net/route without error", isinstance(real, frozenset))


def test_reboot_replay():
    """The reported log, before and after the Umbrel reboot."""
    g = grab()
    book_path = os.path.join(DATA_DIR, "miner_addresses.json")
    lan = {"192.168.50.74": miner(NAJA, "bitaxe-naja-duo"),
           "192.168.50.141": miner(NQ2, "Nerdaxeq"),
           "192.168.50.16": miner(NQ1, "NerdQaxe2"),
           GW: "html"}
    net = Net(lan)
    p = mp.MinerPoller(fetch=net.fetch, gateways={GW},
                       addresses=mp.AddressBook(book_path))
    before = [C("192.168.50.74", NAJA), C("192.168.50.141", NQ2), C("192.168.50.16", NQ1)]
    linked = tick(p, before)
    check("before reboot: 3 of 3 linked by their own addresses", set(linked) == {NAJA, NQ1, NQ2})
    saved = json.load(open(book_path))["workers"]
    check("before reboot: each login's address is saved to the data folder",
          {u: v["ip"] for u, v in saved.items()} == {NAJA: "192.168.50.74",
                                                    NQ2: "192.168.50.141",
                                                    NQ1: "192.168.50.16"})

    # ---- reboot: new process, everyone arrives from 10.21.0.1 -------------- #
    g.recs.clear()
    net2 = Net(lan)
    p2 = mp.MinerPoller(fetch=net2.fetch, gateways={GW},
                        addresses=mp.AddressBook(book_path))
    after = [C(GW, NQ2), C(GW, NQ1), C(GW, NAJA)]
    linked = tick(p2, after, rounds=2)
    check("after reboot: the gateway (Umbrel web page) is never read", GW not in net2.calls)
    check("after reboot: no target is made for the gateway",
          not any(t.ip == GW for t in p2.targets.values()))
    check("after reboot: 3 of 3 linked again through remembered addresses",
          set(linked) == {NAJA, NQ1, NQ2})
    check("after reboot: each login gets its own miner's reading",
          linked[NAJA]["hostname"] == "bitaxe-naja-duo" and linked[NQ1]["hostname"] == "NerdQaxe2"
          and linked[NQ2]["hostname"] == "Nerdaxeq")
    check("after reboot: targets are the three remembered addresses",
          sorted(p2.targets) == ["192.168.50.141:80", "192.168.50.16:80", "192.168.50.74:80"]
          and all(t.sources == {"remembered"} for t in p2.targets.values()))
    w = g.has("WARNING", r"arriving through Docker's forwarding \(10\.21\.0\.1\)")
    check("after reboot: one warning naming the gateway and the workers",
          len(w) == 1 and all(x in w[0] for x in ("bitaxenaja", "NerdQAxe1", "NerdQAxe2")))
    snap = p2.snapshot([c.raw_user for c in after])
    dk = snap["docker"]
    check("/devices: docker section lists all three as hidden but linked",
          dk["gateways"] == [GW] and [h["linked"] for h in dk["hidden"]] == [True] * 3
          and {h["remembered"] for h in dk["hidden"]} == {"192.168.50.74:80",
                                                          "192.168.50.141:80",
                                                          "192.168.50.16:80"})
    check("/devices: rows say their source is 'remembered'",
          {r["source"] for r in snap["miners"]} == {"remembered"})
    s = p2.summary([c.raw_user for c in after])
    check("summary line names the Docker logins and the address read for each",
          "through Docker:" in s and "bitaxenaja -> 192.168.50.74" in s
          and "linked 3 of 3" in s)

    # ---- the app restart puts real addresses back --------------------------- #
    g.recs.clear()
    linked = tick(p2, before)
    check("real addresses again: still 3 of 3", set(linked) == {NAJA, NQ1, NQ2})
    check("real addresses again: logged once", len(g.has("INFO", "no pool logins arrive "
                                                         "through Docker")) == 1)
    check("real addresses again: docker section empty",
          p2.snapshot([c.raw_user for c in before])["docker"]["hidden"] == [])
    logging.getLogger("solobch").removeHandler(g)


def test_dhcp_changes():
    g = grab()
    book = mp.AddressBook(None)
    for u, ip in ((NAJA, "192.168.50.74"), (NQ1, "192.168.50.16"), (NQ2, "192.168.50.141")):
        book.note(u, ip)
    # (a) the two NerdQAxes swapped addresses while the Umbrel was down
    net = Net({"192.168.50.74": miner(NAJA, "naja"), "192.168.50.16": miner(NQ2, "nq2-box"),
               "192.168.50.141": miner(NQ1, "nq1-box")})
    p = mp.MinerPoller(fetch=net.fetch, gateways={GW}, addresses=book)
    linked = tick(p, [C(GW, NAJA), C(GW, NQ1), C(GW, NQ2)])
    check("DHCP swap: each login is linked to the miner reporting that login",
          linked[NQ1]["hostname"] == "nq1-box" and linked[NQ2]["hostname"] == "nq2-box")
    # (b) NerdQAxe1's old address now belongs to a device mining for someone else
    net = Net({"192.168.50.74": miner(NAJA, "naja"),
               "192.168.50.16": miner("bc1qsomeoneelse.rig", "not-yours"),
               "192.168.50.141": miner(NQ2, "nq2")})
    p = mp.MinerPoller(fetch=net.fetch, gateways={GW}, addresses=book)
    ids = [NAJA, NQ1, NQ2]
    linked = tick(p, [C(GW, u) for u in ids])
    check("address reused by another device: never linked to the old login",
          NQ1 not in linked and "bc1qsomeoneelse.rig" not in linked)
    check("address reused: the others are unaffected", set(linked) == {NAJA, NQ2})
    dk = p.snapshot(ids)["docker"]
    check("address reused: notice shows that login as not linked",
          [h["linked"] for h in dk["hidden"] if h["identity"] == NQ1] == [False])
    # (c) old address now empty
    net = Net({"192.168.50.74": miner(NAJA, "naja")})
    p = mp.MinerPoller(fetch=net.fetch, gateways={GW}, addresses=book)
    linked = tick(p, [C(GW, NAJA), C(GW, NQ1)])
    check("old address answers nothing: that login unlinked, no crash",
          set(linked) == {NAJA})
    # (d) a login with no known address
    g.recs.clear()
    net = Net({})
    p = mp.MinerPoller(fetch=net.fetch, gateways={GW}, addresses=mp.AddressBook(None))
    for _ in range(3):
        tick(p, [C(GW, f"{PAYOUT}.newrig")])
    check("no known address: warned once (not every round)",
          len(g.has("WARNING", r"newrig arrives through Docker and has no known address")) == 1)
    check("no known address: nothing read at all", net.calls == [] and p.targets == {})
    # (e) a remembered address is dropped after an hour with no such login
    clock = [1000.0]
    net = Net({"192.168.50.74": miner(NAJA, "naja")})
    p = mp.MinerPoller(fetch=net.fetch, gateways={GW}, addresses=book,
                       now=lambda: clock[0])
    p.note_connections([C(GW, NAJA)])
    clock[0] += mp.FORGET_AUTO_AFTER - 10
    p.note_connections([])
    kept = "192.168.50.74:80" in p.targets
    clock[0] += 20
    p.note_connections([])
    check("remembered address kept while recent, dropped after an hour unseen",
          kept and "192.168.50.74:80" not in p.targets)
    # (f) address move logged
    g.recs.clear()
    book.note(NAJA, "192.168.50.80")
    check("a login seen at a new real address is logged",
          len(g.has("INFO", r"bitaxenaja now connects from 192\.168\.50\.80 "
                            r"\(was 192\.168\.50\.74\)")) == 1)
    logging.getLogger("solobch").removeHandler(g)


def test_address_book_file():
    g = grab()
    path = os.path.join(DATA_DIR, "book2.json")
    with open(path, "w") as f:
        json.dump({"workers": {NAJA: {"ip": "192.168.50.74", "seen": 1},
                               "x.public": {"ip": "8.8.8.8"}, "x.bad": {"ip": "nope"},
                               "x.loop": {"ip": "127.0.0.1"}, "x.gw": {"ip": "10.21.0.1:80"},
                               "x.notdict": "192.168.1.3"}}, f)
    b = mp.AddressBook(path)
    check("file: only valid private addresses are loaded", b.book.keys() == {NAJA, "x.gw"})
    net = Net({GW: "html"})
    gp = mp.MinerPoller(fetch=net.fetch, gateways={GW}, addresses=b)
    tick(gp, [C(GW, "x.gw")])
    check("a remembered address that is the gateway is never read", net.calls == []
          and gp.targets == {})
    with open(path, "w") as f:
        f.write("{not json")
    b = mp.AddressBook(path)
    check("corrupt file: ignored with a warning, starts empty",
          b.book == {} and g.has("WARNING", "ignoring unreadable"))
    b.note(NAJA, "192.168.50.74")
    check("corrupt file: replaced by a good one on the next change",
          json.load(open(path))["workers"][NAJA]["ip"] == "192.168.50.74")
    mtime = os.stat(path).st_mtime_ns
    time.sleep(0.01)
    b.note(NAJA, "192.168.50.74")
    check("same address again: file not rewritten", os.stat(path).st_mtime_ns == mtime)
    t = [0.0]
    cap = mp.AddressBook(None, wall=lambda: t[0])
    for i in range(mp.MAX_REMEMBERED + 10):
        t[0] += 1
        cap.note(f"u{i}.w", f"192.168.{i // 250}.{i % 250 + 1}")
    check("book is capped, oldest dropped", len(cap.book) == mp.MAX_REMEMBERED
          and "u0.w" not in cap.book and f"u{mp.MAX_REMEMBERED + 9}.w" in cap.book)
    g.recs.clear()
    bad = mp.AddressBook(os.path.join(DATA_DIR, "missing-dir", "book.json"))
    bad.note("a.b", "192.168.1.2")
    bad.note("a.c", "192.168.1.3")
    check("unwritable path: warned once, kept in memory",
          len(g.has("WARNING", "cannot save remembered addresses")) == 1
          and bad.get("a.c") == "192.168.1.3")
    check("gateway logins are never remembered as an address",
          mp.MinerPoller(fetch=None, gateways={GW}).addresses.get(NAJA) is None)
    p = mp.MinerPoller(fetch=Net({}).fetch, gateways={GW}, addresses=mp.AddressBook(None))
    tick(p, [C(GW, NAJA)])
    check("a login that only ever arrived via the gateway has no remembered address",
          p.addresses.get(NAJA) is None)
    logging.getLogger("solobch").removeHandler(g)


# --------------------------------------------------------------------------- #
def run_reconnect(server, poller, *, until, after_uptime=0.2, min_age=0.1,
                  check_after=0.3, mutate=None):
    async def go():
        started = time.monotonic()
        t = asyncio.create_task(stratum.reconnect_docker_logins_once(
            server, poller, started, check_every=0.02, after_uptime=after_uptime,
            min_age=min_age, check_after=check_after))
        t0 = time.monotonic()
        while time.monotonic() - t0 < until:
            if mutate:
                mutate(time.monotonic() - t0)
            await asyncio.sleep(0.02)
        t.cancel()
    asyncio.run(go())


def test_reconnect_once():
    g = grab()
    p = mp.MinerPoller(fetch=None, gateways={GW})

    class S:
        clients = set()
    fwd = [C(GW, NAJA), C(GW, NQ1)]
    real = C("192.168.50.141", NQ2)
    internal = C(GW, f"{PAYOUT}.diag", internal=True)
    monitor = C(GW, f"{PAYOUT}.race", monitor="Stratum Race")
    unauth = C(GW, "", authorized=False)
    S.clients = set(fwd + [real, internal, monitor, unauth])
    run_reconnect(S, p, until=1.0)
    check("closes every forwarded mining login", all(c.closed for c in fwd))
    check("leaves real-address, internal, monitor and unauthorized connections alone",
          not any(c.closed for c in (real, internal, monitor, unauth)))
    rec = g.has("WARNING", r"reconnecting 2 miner\(s\) once .*\[NerdQAxe1\], \[bitaxenaja\]")
    check("logs one warning naming who is reconnected", len(rec) == 1)
    check("still forwarded afterwards: says so once, with the restart advice",
          len(g.has("WARNING", r"after the one-time reconnect 2 miner\(s\) still arrive "
                               r"through Docker.*Restarting the app")) == 1)
    for c in fwd:
        c.closed = False
    S.clients |= {C(GW, f"{PAYOUT}.late")}
    run_reconnect(S, p, until=0.6)            # a new task = a new app start
    check("(sanity) a new app start may reconnect again", all(c.closed for c in fwd))

    # only once per start, even if new forwarded logins turn up later
    g.recs.clear()
    a = C(GW, NAJA)
    S.clients = {a}
    late = C(GW, NQ1, age=0)

    def add_late(t):
        if t > 0.5 and late not in S.clients:
            late.connected_mono = time.monotonic() - 1
            S.clients.add(late)
    run_reconnect(S, p, until=1.2, mutate=add_late)
    check("once per start: a login arriving later is not reconnected",
          a.closed and not late.closed and len(g.has("WARNING", "reconnecting")) == 1)

    # it worked: miners came back with real addresses
    g.recs.clear()
    b = C(GW, NAJA)
    S.clients = {b}

    def comes_back(t):
        if b.closed and b in S.clients:
            S.clients.discard(b)
            S.clients.add(C("192.168.50.74", NAJA))
    run_reconnect(S, p, until=1.0, mutate=comes_back)
    check("reconnect helped: logged as worked", len(g.has("INFO", "reconnect worked")) == 1
          and not g.has("WARNING", "still arrive"))

    # thresholds
    g.recs.clear()
    y = C(GW, NAJA, age=0)
    S.clients = {y}
    run_reconnect(S, p, until=0.4, min_age=5)
    check("a login younger than the minimum age is left alone", not y.closed)
    z = C(GW, NAJA)
    S.clients = {z}
    run_reconnect(S, p, until=0.4, after_uptime=5)
    check("nothing happens before the app has been up long enough", not z.closed)
    nog = mp.MinerPoller(fetch=None, gateways=())
    q = C(GW, NAJA)
    S.clients = {q}
    run_reconnect(S, nog, until=0.5)
    check("no Docker gateway known: never reconnects", not q.closed)

    # the Settings switch
    g.recs.clear()
    p.reconnect_docker = False
    o = C(GW, NAJA)
    S.clients = {o}

    def switch_on(t):
        if t > 0.6:
            p.reconnect_docker = True
    run_reconnect(S, p, until=0.5)
    check("switch off: no reconnect, one INFO line",
          not o.closed and len(g.has("INFO", "switched off in Settings")) == 1)
    p.reconnect_docker = False
    run_reconnect(S, p, until=1.2, mutate=switch_on)
    check("switch turned on later in the same run: reconnects then", o.closed)
    logging.getLogger("solobch").removeHandler(g)


# --------------------------------------------------------------------------- #
def test_settings_and_page():
    cur = config.load()
    check("default: reconnect switch on", cur["miner_reconnect_docker"] is True)
    check("Settings accepts true/false for the switch",
          status.validate_updates({"miner_reconnect_docker": "false"}, cur) is None
          and status.validate_updates({"miner_reconnect_docker": True}, cur) is None)
    check("Settings rejects nonsense for the switch",
          "miner_reconnect_docker" in (status.validate_updates(
              {"miner_reconnect_docker": "maybe"}, cur) or ""))

    class Jobs:
        def apply_config(self, cfg):
            pass
    p = mp.MinerPoller(fetch=None, gateways={GW})
    srv = status.StatusServer(None, Jobs(), "127.0.0.1", 0, poller=p)
    st, _ct, body = srv._save_config(json.dumps({"miner_reconnect_docker": "false"}).encode())
    check("saving the switch applies it live", st == "200 OK" and p.reconnect_docker is False
          and config.load()["miner_reconnect_docker"] is False)
    srv._save_config(json.dumps({"miner_reconnect_docker": True}).encode())
    check("and back on", p.reconnect_docker is True)

    st, ct, body = asyncio.run(srv._route("GET", "/config", {}, b""))
    page = body.decode()
    check("Settings page has the switch, in the Miner monitoring section",
          'id="miner_reconnect_docker"' in page
          and page.index("<h2>Miner monitoring</h2>") < page.index('id="miner_reconnect_docker"')
          < page.index("<h2>Coinbase tag</h2>"))
    check("Settings script saves the switch as a boolean",
          "'miner_reconnect_docker'" in re.search(r"const BOOL_FIELDS=\[[^\]]*\]", page).group(0))

    st, ct, body = asyncio.run(srv._route("GET", "/", {}, b""))
    dash = body.decode()
    check("dashboard has the notice above the miner cards",
          dash.index('id="dockLine"') < dash.index('id="mcards"'))
    node = shutil.which("node")
    m = re.search(r"<script>(.*)</script>", dash, re.S)
    if not (node and m):
        print("SKIP  node not installed: notice text not executed")
        return
    src = m.group(1)

    def fn(name):
        i = src.index(f"function {name}(")
        j = src.index("{", i)
        d = 0
        for k in range(j, len(src)):
            d += {"{": 1, "}": -1}.get(src[k], 0)
            if d == 0:
                return src[i:k + 1]
    probe = fn("esc") + "\n" + fn("dockHtml") + r"""
const a={gateways:['10.21.0.1'],reconnect:true,hidden:[
 {identity:'bc1qx.bitaxenaja',remembered:'192.168.50.74:80',linked:true},
 {identity:'bc1qx.<b>evil',remembered:null,linked:false}]};
const b={gateways:['10.21.0.1'],reconnect:false,hidden:[{identity:'bc1qx.NerdQAxe1',remembered:'192.168.50.16:80',linked:true}]};
console.log(JSON.stringify([dockHtml(a),dockHtml(b),dockHtml({hidden:[]}),dockHtml(undefined)]));"""
    pj = os.path.join(DATA_DIR, "dock.js")
    open(pj, "w").write(probe)
    r = subprocess.run([node, pj], capture_output=True, text=True)
    try:
        o = json.loads(r.stdout)
    except ValueError:
        print(r.stderr[:800])
        o = ["", "", "x", "x"]
    check("notice names the gateway, each worker and the address read",
          "(10.21.0.1)" in o[0] and "<b>bitaxenaja</b> (read at 192.168.50.74:80)" in o[0])
    check("notice escapes worker names", "&lt;b&gt;evil" in o[0] and "<b>evil" not in o[0])
    check("unlinked worker: says data may be missing, mentions the once-only reconnect",
          "(no known address)" in o[0] and "once, 2 min after starting" in o[0])
    check("all linked: says it reads last known addresses, no reconnect promise",
          "reading their last known addresses" in o[1] and "once, 2 min" not in o[1])
    check("nothing hidden: no notice", o[2] == "" and o[3] == "")


def test_main_wiring():
    import inspect
    src = inspect.getsource(stratum.main)
    check("main saves remembered addresses in the data folder",
          'AddressBook(os.path.join(data_dir, "miner_addresses.json")' in src)
    check("main applies the Settings switch at start",
          'poller.reconnect_docker = cfg["miner_reconnect_docker"]' in src)
    check("main runs the one-time reconnect with a done-callback",
          '("docker reconnect", reconnect_docker_logins_once(' in src)


for t in (test_gateways, test_reboot_replay, test_dhcp_changes, test_address_book_file,
          test_reconnect_once, test_settings_and_page, test_main_wiring):
    try:
        t()
    except Exception as e:
        import traceback
        traceback.print_exc()
        check(f"{t.__name__} raised {type(e).__name__}: {e}", False)

print(f"\n{ok} passed, {fail} failed")
sys.exit(0 if fail == 0 else 1)
