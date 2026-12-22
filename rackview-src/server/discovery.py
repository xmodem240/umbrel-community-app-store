"""RackView - finds devices on the networks the user entered. Runs only when the user starts it.

What each step can know:
  scan           which addresses answer, their names, and a hint from open ports
  managed switch which switch port each MAC address is behind (SNMP v2c, read only)
Without a managed switch nothing on the network can tell which port a cable uses.
"""
import concurrent.futures as cf
import errno
import ipaddress
import logging
import os
import re
import select
import socket
import struct
import threading
import time

import snmp

log = logging.getLogger("rackview.discovery")
PORTS = {80: "", 443: "", 22: "", 445: "Computer or storage", 554: "Camera", 9100: "Printer", 631: "Printer",
         62078: "Apple device", 8009: "Cast device or TV", 8080: "", 53: ""}
WORKERS = 64


def checksum(b):
    s = sum(struct.unpack(f"!{len(b) // 2}H", b))
    s = (s >> 16) + (s & 0xFFFF)
    return ~(s + (s >> 16)) & 0xFFFF


def ping(ip, timeout=0.8):
    """An unprivileged ICMP echo. None when this system does not allow it."""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_ICMP)
    except OSError:
        return None
    with s:
        body = struct.pack("!BBHHH", 8, 0, 0, 0, 1) + b"rackview"
        body = body[:2] + struct.pack("!H", checksum(body)) + body[4:]
        s.settimeout(timeout)
        try:
            s.connect((ip, 0))
            for _ in range(2):
                s.send(body)
                try:
                    if s.recv(256)[:1] == b"\0":
                        return True
                except TimeoutError:
                    pass
        except OSError:
            pass
        return False


def tcp(ip, timeout=0.7):
    """(alive, open ports). A refused connection also proves that the address is in use."""
    alive, opened, waiting = False, [], {}
    for port in PORTS:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.setblocking(False)
        s.connect_ex((ip, port))
        waiting[s] = port
    end = time.monotonic() + timeout
    try:
        while waiting and (left := end - time.monotonic()) > 0:
            _, w, _ = select.select([], list(waiting), [], left)
            for s in w:
                port, e = waiting.pop(s), s.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
                s.close()
                if e == 0:
                    alive = True
                    opened.append(port)
                elif e == errno.ECONNREFUSED:
                    alive = True
    finally:
        for s in waiting:
            s.close()
    return alive, sorted(opened)


def clean_name(b):
    s = "".join(c for c in (b.decode("utf-8", "replace") if isinstance(b, bytes) else b) if c.isprintable())
    return s.strip().strip(".")[:60]


def ptr_name(server, port, ip, timeout=0.8):
    """Ask one DNS server (or the device itself, by mDNS on 5353) for the name of an address."""
    q = b"".join(bytes([len(p)]) + p.encode() for p in ip.split(".")[::-1]) + b"\x07in-addr\x04arpa\0"
    qid = os.urandom(2)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.settimeout(timeout)
        try:
            s.connect((server, port))
            s.send(qid + (b"\1\0" if port == 53 else b"\0\0") + b"\0\1\0\0\0\0\0\0" + q + b"\0\x0c\0\1")
            r = s.recv(4096)
        except OSError:
            return ""
    try:
        if r[:2] != qid or not struct.unpack("!H", r[6:8])[0]:
            return ""
        i = 12
        for _ in range(struct.unpack("!H", r[4:6])[0]):
            i = _skip(r, i) + 4
        for _ in range(struct.unpack("!H", r[6:8])[0]):
            i = _skip(r, i)
            kind, n = struct.unpack("!H", r[i:i + 2])[0], struct.unpack("!H", r[i + 8:i + 10])[0]
            if kind == 12:
                return clean_name(_name(r, i + 10))
            i += 10 + n
    except (IndexError, struct.error):
        pass
    return ""


def _skip(r, i):
    while r[i]:
        if r[i] & 0xC0:
            return i + 2
        i += r[i] + 1
    return i + 1


def _name(r, i):
    out, hops = [], 0
    while r[i]:
        if r[i] & 0xC0:
            hops += 1
            if hops > 10:
                return ""
            i = (r[i] & 0x3F) << 8 | r[i + 1]
            continue
        out.append(r[i + 1:i + 1 + r[i]].decode("utf-8", "replace"))
        i += r[i] + 1
    return ".".join(out)


def netbios(ip, timeout=0.8):
    """(name, MAC) from a Windows or Samba device."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.settimeout(timeout)
        try:
            s.connect((ip, 137))
            s.send(os.urandom(2) + b"\0\0\0\1\0\0\0\0\0\0\x20CK" + b"A" * 30 + b"\0\0\x21\0\1")
            r = s.recv(1024)
        except OSError:
            return "", ""
    try:
        n, name = r[56], ""
        for k in range(n):
            e = r[57 + 18 * k:75 + 18 * k]
            if e[15] == 0 and not e[16] & 0x80:
                name = clean_name(e[:15])
                break
        m = r[57 + 18 * n:63 + 18 * n]
        return name, mac_text(m) if len(m) == 6 and any(m) else ""
    except IndexError:
        return "", ""


def mac_text(b):
    return ":".join(f"{x:02x}" for x in b)


def short(name):
    """`printer.lan` -> `printer`: the part people use."""
    return name.split(".")[0] if re.search(r"[a-z]", name, re.I) else ""


def probe(ip, dns):
    up = ping(ip)
    alive, opened = tcp(ip)
    if not (up or alive):
        return None
    nb, mac = netbios(ip)
    name = (dns and short(ptr_name(dns, 53, ip))) or short(ptr_name(ip, 5353, ip)) or nb
    return {"ip": ip, "name": name, "mac": mac, "hint": next((PORTS[p] for p in opened if PORTS[p]), ""), "at": []}


# Standard tables: which MAC is behind which port, port names, neighbours, and IP to MAC.
BRIDGE = (1, 3, 6, 1, 2, 1, 17)
T_BASE, T_FDB, T_QFDB = BRIDGE + (1, 4, 1, 2), BRIDGE + (4, 3, 1, 2), BRIDGE + (7, 1, 2, 2, 1, 2)
T_IFNAME, T_IFDESCR = (1, 3, 6, 1, 2, 1, 31, 1, 1, 1, 1), (1, 3, 6, 1, 2, 1, 2, 2, 1, 2)
T_ARP, T_SYSNAME = (1, 3, 6, 1, 2, 1, 4, 22, 1, 2), (1, 3, 6, 1, 2, 1, 1, 5)


def read_switch(host, community, port=161):
    """{name, ports: {mac: port name}, count: {port name: MACs}, arp: {mac: ip}}"""
    c = snmp.Client(host, community, port)
    try:
        sysname = c.walk(T_SYSNAME)
        ifname = {k[-1]: clean_name(v) for k, v in c.walk(T_IFNAME).items() if isinstance(v, bytes)}
        for k, v in c.walk(T_IFDESCR).items():
            if isinstance(v, bytes) and not ifname.get(k[-1]):
                ifname[k[-1]] = clean_name(v)
        base = {k[-1]: v for k, v in c.walk(T_BASE).items()}
        fdb = c.walk(T_QFDB) or c.walk(T_FDB)
        macs, count = {}, {}
        for k, bp in fdb.items():
            if len(k) < 6 or not bp or any(x > 255 for x in k[-6:]):
                continue
            m, name = mac_text(k[-6:]), ifname.get(base.get(bp, bp)) or str(bp)
            if m not in macs:
                macs[m] = name
                count[name] = count.get(name, 0) + 1
        arp = {}
        for k, v in c.walk(T_ARP).items():
            if isinstance(v, bytes) and len(v) == 6 and len(k) == 5:
                arp[mac_text(v)] = ".".join(map(str, k[-4:]))
        return {"name": clean_name(next(iter(sysname.values()), b"") or b""), "ports": macs, "count": count, "arp": arp}
    finally:
        c.close()


class Scanner:
    def __init__(self):
        self.lock = threading.Lock()
        self.stop = threading.Event()
        self.state = {"running": False, "done": 0, "total": 0, "found": [], "problems": [], "at": 0}

    def status(self):
        with self.lock:
            return dict(self.state)

    def _set(self, **kw):
        with self.lock:
            self.state.update(kw)

    def start(self, settings):
        """False when a scan is already running."""
        with self.lock:
            if self.state["running"]:
                return False
            self.stop.clear()
            self.state = {"running": True, "done": 0, "total": 0, "found": [], "problems": [], "at": 0}
        threading.Thread(target=self._run, args=(settings,), daemon=True, name="scan").start()
        return True

    def _run(self, settings):
        try:
            self._scan(settings)
        except Exception:                               # noqa: BLE001
            log.exception("scan failed")
            self._set(problems=["The scan stopped because of an error. The app log has the details."])
        finally:
            self._set(running=False, at=int(time.time()))

    def _scan(self, settings):
        ips = sorted({ip for n in settings["networks"] for ip in ipaddress.IPv4Network(n).hosts()})
        self._set(total=len(ips) + len(settings["switches"]))
        hosts, problems, done = {}, [], 0
        pool = cf.ThreadPoolExecutor(WORKERS, "probe")
        try:
            jobs = [pool.submit(probe, str(ip), settings["dns"]) for ip in ips]
            for j in cf.as_completed(jobs):
                if self.stop.is_set():
                    break
                try:
                    h = j.result()
                except OSError as e:
                    log.warning("probe failed: %s", e)
                    h = None
                if h:
                    hosts[h["ip"]] = h
                done += 1
                self._set(done=done, found=self._sorted(hosts.values()))
        finally:
            pool.shutdown(wait=True, cancel_futures=True)
        tables = []
        for s in settings["switches"]:
            if self.stop.is_set():
                break
            try:
                tables.append((s, read_switch(s["host"], s["community"])))
            except (snmp.SnmpError, OSError) as e:
                problems.append(f"{s['host']}: {e}.")
            done += 1
            self._set(done=done, problems=list(problems))
        self._set(found=self._sorted(merge(hosts, tables)))

    @staticmethod
    def _sorted(hs):
        return sorted(hs, key=lambda h: (not h["ip"], ipaddress.ip_address(h["ip"] or "0.0.0.0"), h["mac"]))


def merge(hosts, tables):
    """Join scanned addresses with what the switches know. A device can be seen by several
    switches; the port with the fewest devices behind it is the nearest."""
    ip_of = {}
    for _, t in tables:
        ip_of.update(t["arp"])
    out = {ip: {**h, "at": []} for ip, h in hosts.items()}
    by_mac = {h["mac"]: h for h in out.values() if h["mac"]}
    for m, ip in ip_of.items():
        if ip in out:
            out[ip]["mac"] = m
            by_mac[m] = out[ip]
    rest = []
    for s, t in tables:
        for m, port in t["ports"].items():
            h = by_mac.get(m)
            if not h:
                h = by_mac[m] = {"ip": ip_of.get(m, ""), "name": "", "mac": m, "hint": "", "at": []}
                rest.append(h)
            h["at"].append({"switch": s["id"], "name": t["name"] or s["host"], "port": port, "behind": t["count"][port]})
    for h in by_mac.values():
        h["at"].sort(key=lambda a: a["behind"])
    return list(out.values()) + rest
