#!/usr/bin/env python3
"""RackView - discovery against small fake devices on loopback.
Standard library only:   python3 test/test_discovery.py"""
import os
import random
import socket
import struct
import sys
import threading
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "server"))
import discovery as d                                   # noqa: E402
import snmp                                             # noqa: E402

ok = fail = 0


def check(label, cond):
    global ok, fail
    ok, fail = ok + bool(cond), fail + (not cond)
    print(("PASS  " if cond else "FAIL  ") + label)


def serve(fn):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(("127.0.0.1", 0))

    def loop():
        while True:
            q, a = s.recvfrom(4096)
            for r in fn(q):
                s.sendto(r, a)
    threading.Thread(target=loop, daemon=True).start()
    return s.getsockname()[1]


print("-- SNMP numbers")
for v in (0, 1, 127, 128, 255, 256, 2 ** 31 - 1, -1, -129):
    t, b, _ = snmp.read(snmp.enc_int(v), 0)
    check(f"integer {v}", snmp.dec_value(t, b) == v)
for o in ((1, 3, 6, 1), (1, 3, 127, 128, 16384, 4294967295), (1, 0, 8802, 1)):
    check(f"OID {o}", snmp.dec_oid(snmp.read(snmp.enc_oid(o), 0)[1]) == o)

# A switch: PC on port 5, two devices behind port 24, ports named only in ifDescr.
PC, X, Y = (0, 17, 34, 51, 68, 85), (2, 0, 0, 0, 0, 1), (2, 0, 0, 0, 0, 2)
TREE = {d.T_SYSNAME + (0,): b"core-sw"}
for i in range(1, 25):
    TREE[d.T_BASE + (i,)] = 10100 + i
    TREE[d.T_IFDESCR + (10100 + i,)] = f"GigabitEthernet1/0/{i}".encode()
for mac, port in ((PC, 5), (X, 24), (Y, 24)):
    TREE[d.T_QFDB + (1,) + mac] = port
TREE[d.T_ARP + (1, 192, 168, 9, 50)] = bytes(PC)
KEYS = sorted(TREE)


def agent(mode="good"):
    def answer(q):
        _, msg, _ = snmp.read(q, 0)
        _, _, i = snmp.read(msg, 0)
        _, com, i = snmp.read(msg, i)
        if com != b"public":
            return
        _, pdu, _ = snmp.read(msg, i)
        _, rid, i = snmp.read(pdu, 0)
        _, _, i = snmp.read(pdu, i)
        _, n, i = snmp.read(pdu, i)
        _, vbs, _ = snmp.read(pdu, i)
        oid = snmp.dec_oid(snmp.read(snmp.read(vbs, 0)[1], 0)[1])
        after = [k for k in KEYS if k > oid][:int.from_bytes(n, "big")]
        if mode == "loop":
            after = [oid]
        body = b"".join(snmp.tlv(0x30, snmp.enc_oid(k) + (snmp.enc_int(TREE.get(k, 0)) if isinstance(TREE.get(k, 0), int) else snmp.tlv(4, TREE[k]))) for k in after)
        body = body or snmp.tlv(0x30, snmp.enc_oid(oid) + b"\x82\0")
        good = snmp.tlv(0x30, snmp.enc_int(1) + snmp.tlv(4, com) + snmp.tlv(0xA2, snmp.tlv(2, rid) + snmp.enc_int(0) + snmp.enc_int(0) + snmp.tlv(0x30, body)))
        if mode == "late":                              # an answer to another question comes first
            yield snmp.tlv(0x30, snmp.enc_int(1) + snmp.tlv(4, com) + snmp.tlv(0xA2, snmp.enc_int(7) + snmp.enc_int(0) + snmp.enc_int(0) + snmp.tlv(0x30, b"")))
        yield good
    return serve(answer)


print("-- a managed switch")
for mode in ("good", "late"):
    t = d.read_switch("127.0.0.1", "public", agent(mode))
    check(f"{mode}: name and ports", t["name"] == "core-sw" and t["ports"]["00:11:22:33:44:55"] == "GigabitEthernet1/0/5")
    check(f"{mode}: two devices behind port 24", t["count"]["GigabitEthernet1/0/24"] == 2)
    check(f"{mode}: MAC to IP", t["arp"] == {"00:11:22:33:44:55": "192.168.9.50"})


def error(label, fn, words):
    try:
        fn()
        check(label, False)
    except snmp.SnmpError as e:
        check(f"{label}: {e}", words in str(e))


error("a switch that repeats itself", lambda: d.read_switch("127.0.0.1", "public", agent("loop")), "repeats")
error("wrong community", lambda: snmp.Client("127.0.0.1", "nope", agent(), timeout=.1).walk((1, 3)), "no answer")
random.seed(5)
crashed = []
sample = bytes(snmp.tlv(0x30, snmp.enc_int(1) + snmp.tlv(4, b"public") + snmp.tlv(0xA2, snmp.enc_int(1) * 3 + snmp.tlv(0x30, snmp.tlv(0x30, snmp.enc_oid((1, 3, 6, 1)) + snmp.enc_int(9))))))
for _ in range(20000):
    b = bytearray(sample)
    for _ in range(random.randint(1, 4)):
        b[random.randrange(len(b))] = random.randrange(256)
    try:
        snmp.parse(bytes(b[:random.randint(0, len(b))]), 1)
    except (snmp.SnmpError, IndexError):
        pass
    except Exception as e:                              # noqa: BLE001
        crashed.append(repr(e))
check(f"20000 damaged packets: no crash {crashed[:1]}", not crashed)

print("-- names")
def dns(kind):
    def answer(q):
        name = b"\x07printer\x03lan\0"
        if kind == "loop":
            name = b"\xc0\x2a"                          # points at itself
        yield q[:2] + b"\x81\x80\0\1\0\1\0\0\0\0" + q[12:] + b"\xc0\x0c\0\x0c\0\1\0\0\0\1" + struct.pack("!H", len(name)) + name
    return serve(answer)


check("name from the router", d.ptr_name("127.0.0.1", dns("good"), "192.168.1.9") == "printer.lan")
start = time.time()
d.ptr_name("127.0.0.1", dns("loop"), "192.168.1.9")
check("a name that points at itself ends", time.time() - start < 1)
check("short name", (d.short("printer.lan"), d.short("192.168.1.9")) == ("printer", ""))

print("-- joining the results")
hosts = {ip: {"ip": ip, "name": n, "mac": "", "hint": "", "at": []} for ip, n in (("192.168.9.50", "pc"), ("192.168.9.60", "wifi-phone"))}
got = d.merge(hosts, [({"id": "s1", "host": "h"}, t)])
pc = next(h for h in got if h["name"] == "pc")
check("the PC has its MAC and its port", pc["mac"] == "00:11:22:33:44:55" and pc["at"][0]["port"] == "GigabitEthernet1/0/5" and pc["at"][0]["behind"] == 1)
check("the phone has no port", not next(h for h in got if h["name"] == "wifi-phone")["at"])
check("devices known only by MAC are listed", sum(not h["ip"] for h in got) == 2)
near = d.merge(hosts, [({"id": "far", "host": "h"}, {**t, "count": {k: 9 for k in t["count"]}}), ({"id": "near", "host": "h"}, t)])
check("the nearest switch is first", next(h for h in near if h["name"] == "pc")["at"][0]["switch"] == "near")

print("-- scan")
srv = socket.create_server(("127.0.0.1", 0))
d.PORTS = {srv.getsockname()[1]: "Camera"}
check("an open port", d.tcp("127.0.0.1") == (True, [srv.getsockname()[1]]))
srv.close()
check("a closed port also proves a device", d.tcp("127.0.0.1") == (True, []))
s = d.Scanner()
cfg = {"networks": ["127.0.0.0/29"], "dns": "", "switches": [{"id": "a", "host": "127.0.0.1", "community": "x"}]}
check("scan starts", s.start(cfg))
check("a second scan is refused", not s.start(cfg))
while s.status()["running"]:
    time.sleep(.05)
st = s.status()
check(f"scan ends with {len(st['found'])} devices, {st['done']} of {st['total']}", len(st["found"]) == 6 and st["done"] == st["total"])
check(f"a switch that does not answer is reported: {st['problems']}", len(st["problems"]) == 1)
print(f"\n{ok} passed, {fail} failed")
sys.exit(bool(fail))
