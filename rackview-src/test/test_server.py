#!/usr/bin/env python3
"""RackView - storage, checks and both web ports, mostly what must be refused.
Standard library only:   python3 test/test_server.py"""
import http.client
import io
import json
import os
import socket
import sys
import tempfile
import threading
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "server"))
import app                                              # noqa: E402
import guard                                            # noqa: E402
import model                                            # noqa: E402
import store as st                                      # noqa: E402

ok = fail = 0


def check(label, cond):
    global ok, fail
    ok, fail = ok + bool(cond), fail + (not cond)
    print(("PASS  " if cond else "FAIL  ") + label)


def refused(label, fn, words=""):
    try:
        fn()
        check(label, False)
    except model.Invalid as e:
        check(f"{label}: {e}", words in str(e))


def rack(**kw):
    dev = lambda i, k, u, p, h=1: {"id": i, "name": i.upper(), "kind": k, "u": u, "h": h, "ports": p, "ip": "10.0.0.9", "notes": "secret note"}
    return {"name": "Test", "u": 6, "frame": "rack", "public": False,
            "devices": [dev("pp", "panel", 5, ["1", "2"]), dev("sw", "switch", 4, ["1", "2", "3"])],
            "links": [{"a": ["pp", "1"], "b": ["sw", "2"], "color": "red", "label": "C1"}],
            "ends": [{"dev": "pp", "port": "1", "name": "TV", "room": "Den", "jack": "A1", "ip": "10.0.0.7", "mac": "AA-BB-CC-00-11-22", "notes": "secret note"}], **kw}


print("-- what a rack may contain")
r = model.clean_rack(rack(extra="x"))
check("unknown fields are dropped", "extra" not in r)
check("MAC is written one way", r["ends"][0]["mac"] == "aa:bb:cc:00:11:22")
check("cleaning twice changes nothing", model.clean_rack(r) == r)
bad = rack()
bad["devices"][1]["u"] = 5
refused("two devices in one position", lambda: model.clean_rack(bad), "same position")
refused("device above the top", lambda: model.clean_rack(rack(u=5)), "does not fit")
refused("cable to a missing port", lambda: model.clean_rack(rack(links=[{"a": ["pp", "9"], "b": ["sw", "1"]}])), "does not exist")
refused("two cables in one port", lambda: model.clean_rack(rack(links=[{"a": ["pp", "1"], "b": ["sw", "1"]}, {"a": ["pp", "2"], "b": ["sw", "1"]}])), "already has a cable")
refused("cable to itself", lambda: model.clean_rack(rack(links=[{"a": ["pp", "1"], "b": ["pp", "1"]}])), "itself")
refused("switch port with a cable and a far end", lambda: model.clean_rack(rack(ends=[{"dev": "sw", "port": "2", "name": "x"}])), "already has a cable")
refused("name with no text", lambda: model.clean_rack(rack(name=" \x00 ")), "empty")
refused("true is not a number", lambda: model.clean_rack(rack(u=True)), "whole number")
for junk in (None, [], "x", {"name": "a", "u": 1, "devices": [None]}, {"name": "a", "u": 1, "links": [{"a": [[], {}], "b": 3}]},
             {"name": "a", "u": 1, "devices": [{"id": ["x"], "name": "q", "kind": "box", "u": 0, "h": 1}]}):
    refused(f"junk {str(junk)[:44]}", lambda j=junk: model.clean_rack(j))
dv = rack()["devices"]
dv[1]["front"] = {"photo": "a" * 32, "at": {"1": [0.1, 0.5], "3": [1, 0]}}
check("front picture", model.clean_rack(rack(devices=dv))["devices"][1]["front"]["at"] == {"1": [0.1, 0.5], "3": [1.0, 0.0]})
refused("front picture that is not there", lambda: model.clean_rack(rack(devices=dv), lambda p: False), "missing")
for at in ({"9": [0, 0]}, {"1": [2, 0]}, {"1": [float("nan"), 0]}, {"1": "ab"}, {"1": [True, 0]}):
    dv[1]["front"]["at"] = at
    refused(f"port position {at}", lambda: model.clean_rack(rack(devices=dv)), "not valid")
print("-- which networks may be scanned")
for n in ("8.8.8.0/24", "0.0.0.0/0", "10.0.0.0/8", "169.254.0.0/16", "127.0.0.0/24", "fd00::/64", "x", "192.168.0.0/16"):
    refused(n, lambda v=n: model.private_net(v))
check("192.168.50.7/24 becomes its network", model.private_net("192.168.50.7/24") == "192.168.50.0/24")

print("-- the file on disk")
tmp = tempfile.mkdtemp(prefix="rackview-test-")
s = st.Store(tmp)
a = s.create(rack())
check("saved file is private", os.stat(s.file).st_mode & 0o077 == 0)
b = s.update(a["id"], 1, rack(name="Second"))
check("same rack after a restart", st.Store(tmp).get(a["id"]) == b)
try:
    s.update(a["id"], 1, rack(name="Old window"))
    check("old window cannot overwrite", False)
except st.Conflict:
    check("old window cannot overwrite", s.get(a["id"])["name"] == "Second")
try:
    s.update(a["id"], 2, rack(u=1))
except model.Invalid:
    pass
check("a refused change leaves the rack alone", s.get(a["id"]) == b == st.Store(tmp).get(a["id"]))
with open(s.file, "w") as f:
    f.write('{"racks": ')
d = st.Store(tmp)
check("damaged file: the older copy loads", d.get(a["id"])["name"] == "Test" and d.notice)
check("damaged file is kept", any("damaged" in n for n in os.listdir(tmp)))

print("-- both ports")
tmp2 = tempfile.mkdtemp(prefix="rackview-test-")
m, p = app.make(tmp2, ("127.0.0.1", 0), ("127.0.0.1", 0), source=guard.Source())
for x in (m, p):
    threading.Thread(target=x.serve_forever, daemon=True).start()


def req(srv, method, path, body=None, head=None, raw=False):
    c = http.client.HTTPConnection(*srv.server_address, timeout=10)
    if isinstance(body, dict):
        body = json.dumps(body)
    c.request(method, path, body, {"X-RackView": "1"} if head is None else head)
    q = c.getresponse()
    data = q.read()
    return q.status, (data if raw else json.loads(data)), q


code, d, _ = req(m, "POST", "/api/racks", {"rack": rack()})
R = d["rack"]
check("create a rack", code == 201)
check("no header: refused", req(m, "POST", "/api/racks", {"rack": rack()}, {})[0] == 403)
check("another site: refused", req(m, "POST", "/api/racks", {"rack": rack()}, {"X-RackView": "1", "Sec-Fetch-Site": "cross-site"})[0] == 403)
check("old revision: 409", req(m, "PUT", "/api/racks/" + R["id"], {"rev": 9, "rack": rack()})[0] == 409)
check("missing rack: 404", req(m, "PUT", "/api/racks/zzz", {"rev": 1, "rack": rack()})[0] == 404)
check("bad JSON: 400", req(m, "POST", "/api/racks", "{")[0] == 400)
check("deep JSON: 400", req(m, "POST", "/api/racks", "[" * 200000)[0] == 400)
check("large body: 413", req(m, "POST", "/api/racks", "", {"X-RackView": "1", "Content-Length": "99999999"})[0] == 413)
for path in ("/../server/app.py", "/%2e%2e/server/app.py", "/server/app.py", "/photos/../state.json", "/state.json", "//etc/passwd"):
    check("no file " + path, req(m, "GET", path)[0] == 404)
T = "/api/public/" + R["token"]
check("not shared: 404", req(p, "GET", T)[0] == 404)
R["public"] = True
code, d, _ = req(m, "PUT", "/api/racks/" + R["id"], {"rev": R["rev"], "rack": R})
check("sharing on: the rack is there", req(p, "GET", T)[0] == 200)
view = json.dumps(req(p, "GET", T)[1])
check("shared page has the names", "TV" in view and "Den" in view)
check("shared page has no address, MAC, note or token", not any(w in view for w in ("10.0.0", "aa:bb", "secret", R["token"], '"rev"')))
check("wrong code looks the same as not shared", req(p, "GET", "/api/public/" + "a" * 16)[:2] == (404, {"error": "This rack is not shared."}))
for path in ("/api/state", "/api/backup", "/api/scan", "/api/settings", "/photos/" + "a" * 32, "/"):
    check("label port has no " + path, req(p, "GET", path)[0] == 404)
for method in ("POST", "PUT", "DELETE", "PATCH"):
    check(f"label port refuses {method}", req(p, method, "/api/racks/" + R["id"], {}, raw=True)[0] == 501)
old = R["token"]
code, d, _ = req(m, "POST", f"/api/racks/{R['id']}/token", {})
check("a new code stops the old label", req(p, "GET", "/api/public/" + old)[0] == 404 and req(p, "GET", "/api/public/" + d["rack"]["token"])[0] == 200)
code, page, q = req(p, "GET", "/r/" + d["rack"]["token"], raw=True)
check("label page loads with a CSP", code == 200 and b"ui.js" in page and "script-src 'self'" in q.getheader("Content-Security-Policy"))

print("-- photos and settings")
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 50
code, d, _ = req(m, "POST", "/api/photos", PNG)
pid = d["id"]
check("photo saved and read back", req(m, "GET", "/photos/" + pid, raw=True)[1] == PNG)
check("HTML is not a photo", req(m, "POST", "/api/photos", b"<script>")[0] == 400)
R = req(m, "GET", "/api/state")[1]["racks"][0]
R["devices"][0]["photos"] = [pid]
fp = req(m, "POST", "/api/photos", PNG)[1]["id"]
R["devices"][1].update(front={"photo": fp, "at": {}}, model="Secret-9000")
check("photo on a device", req(m, "PUT", "/api/racks/" + R["id"], {"rev": R["rev"], "rack": R})[0] == 200)
sw = {"id": "s1", "host": "192.168.1.2", "community": "hush-hush", "rack": R["id"], "dev": "sw"}
check("settings saved", req(m, "PUT", "/api/settings", {"networks": ["192.168.1.0/24"], "dns": "", "switches": [sw]})[0] == 200)
check("community never leaves", b"hush-hush" not in req(m, "GET", "/api/state", raw=True)[1] + req(m, "GET", "/api/backup", raw=True)[1])
req(m, "PUT", "/api/settings", {"networks": [], "switches": [{**sw, "community": ""}]})
check("empty community keeps the saved one", m.store.state["settings"]["switches"][0]["community"] == "hush-hush")
check("saved community does not follow a new address", req(m, "PUT", "/api/settings", {"switches": [{**sw, "community": "", "host": "192.168.1.66"}]})[0] == 400)
check("public address refused", req(m, "PUT", "/api/settings", {"switches": [{**sw, "host": "8.8.8.8"}]})[0] == 400)
req(m, "PUT", "/api/settings", {"networks": [], "switches": []})
check("scan with no network: 400", req(m, "POST", "/api/scan", {})[0] == 400)

R = m.store.get(R["id"])
view = json.dumps(req(p, "GET", "/api/public/" + R["token"])[1])
check("shared page has no model and no picture", R["public"] and "Secret-9000" not in view and fp not in view)
for x in (pid, fp):
    os.utime(os.path.join(tmp2, "photos", x), (0, 0))
open(os.path.join(tmp2, "photos", "b" * 32), "w").close()
os.utime(os.path.join(tmp2, "photos", "b" * 32), (0, 0))
again = st.Store(tmp2)
check("tidy keeps used photos and deletes the others", again.has_photo(pid) and again.has_photo(fp) and not again.has_photo("b" * 32))
print("-- backup")
z = req(m, "GET", "/api/backup", raw=True)[1]
before = m.store.state["racks"]
req(m, "DELETE", "/api/racks/" + R["id"])
check("rack deleted", not m.store.state["racks"])
for x in (pid, fp):
    os.remove(os.path.join(tmp2, "photos", x))
check("restore", m.store.has_photo(fp) is False and req(m, "POST", "/api/restore", z)[0] == 200 and m.store.state["racks"] == before and m.store.has_photo(fp) and m.store.has_photo(pid))


def zipped(**files):
    f = io.BytesIO()
    with zipfile.ZipFile(f, "w", zipfile.ZIP_DEFLATED) as out:
        for n, b_ in files.items():
            out.writestr(n.replace("__", "/"), b_)
    return f.getvalue()


for label, body in (("not a zip", b"hello"), ("empty zip", zipped()), ("path outside", zipped(**{"rackview.json": '{"racks":{}}', "photos/../../x": PNG})),
                    ("bomb", zipped(**{"rackview.json": b" " * 30_000_000})), ("wrong JSON", zipped(**{"rackview.json": '{"racks":[1]}'})),
                    ("bad rack", zipped(**{"rackview.json": '{"racks":{"a":{"name":"x","u":0}}}'})), ("rack is a number", zipped(**{"rackview.json": '{"racks":{"a":4}}'}))):
    check("restore refuses " + label, req(m, "POST", "/api/restore", body)[0] == 400 and m.store.state["racks"] == before)

print("-- who may use the main port")
clock = [0.0]
names = {"proxy": {"10.21.0.5"}}
g = guard.Source("proxy", "10.21.0.1", lambda h: names[h], lambda: clock[0])
check("gateway (umbrelOS 2) allowed", g.allowed("10.21.0.1"))
check("proxy (umbrelOS 1) allowed", g.allowed("::ffff:10.21.0.5"))
check("another app refused", not g.allowed("10.21.0.44"))
names["proxy"] = {"10.21.0.6"}
clock[0] = 3
check("proxy with a new address allowed", g.allowed("10.21.0.6"))
check("its old address refused", not g.allowed("10.21.0.5"))
m.source = guard.Source("", "10.9.9.9")
m.source.allowed = lambda a: False
check("a refused source reads nothing", req(m, "GET", "/api/state")[0] == 403 and req(m, "GET", "/")[0] == 403)

print("-- too many connections")
socks = []
for _ in range(80):
    c = socket.create_connection(p.server_address, 5)
    socks.append(c)
for c in socks:
    c.close()
import time                                             # noqa: E402
time.sleep(0.5)
check("label port still answers after 80 idle connections", req(p, "GET", "/icon.svg", raw=True)[0] == 200)
print(f"\n{ok} passed, {fail} failed")
sys.exit(bool(fail))
