"""RackView - what a rack may contain. Every rack is checked here before it is saved.

A rack document:
  devices  equipment, placed at unit `u` (0 = bottom), `h` units high, with named ports
  links    one cable between two ports in this rack
  ends     what is at the far end of a port: wall jack, room, device (or the internet line)

A patch panel port may have a cable (front) and an end (rear). Any other port has one or
the other, never both.
"""
import ipaddress
import re

KINDS = ("panel", "switch", "mini", "router", "firewall", "fwsmall", "modem", "box", "server", "ups", "blank")
COLORS = ("blue", "white", "yellow", "red", "green", "grey", "purple", "orange", "black")
MAX_RACKS, MAX_DEVICES, MAX_PORTS, MAX_PHOTOS = 50, 60, 104, 8
ID = re.compile(r"[a-z0-9]{1,16}")
PHOTO_ID = re.compile(r"[0-9a-f]{32}")
MAC = re.compile(r"([0-9a-f]{2}:){5}[0-9a-f]{2}")


class Invalid(ValueError):
    """The message is shown to the user."""


def text(v, name, limit, required=False):
    if v is None:
        v = ""
    if not isinstance(v, str):
        raise Invalid(f"{name} must be text.")
    # Control characters have no use in a label; notes keep their line breaks.
    v = "".join(c for c in v if c == "\n" or (c.isprintable())).strip()
    if name != "Notes":
        v = v.replace("\n", " ")
    if len(v) > limit:
        raise Invalid(f"{name} is too long. The limit is {limit} characters.")
    if required and not v:
        raise Invalid(f"{name} is empty.")
    return v


def whole(v, name, lo, hi):
    if isinstance(v, bool) or not isinstance(v, int) or not lo <= v <= hi:
        raise Invalid(f"{name} must be a whole number from {lo} to {hi}.")
    return v


def items(v, name, limit):
    if v is None:
        return []
    if not isinstance(v, list):
        raise Invalid(f"{name} must be a list.")
    if len(v) > limit:
        raise Invalid(f"Too many {name}. The limit is {limit}.")
    return v


def obj(v, name):
    if not isinstance(v, dict):
        raise Invalid(f"{name} is not valid.")
    return v


def ip(v):
    v = text(v, "IP address", 45)
    if v:
        try:
            v = str(ipaddress.ip_address(v))
        except ValueError:
            raise Invalid(f"{v} is not an IP address.") from None
    return v


def mac(v):
    v = text(v, "MAC address", 17).lower().replace("-", ":")
    if v and not MAC.fullmatch(v):
        raise Invalid(f"{v} is not a MAC address.")
    return v


def front(v, plist, photo_exists, name):
    """The picture on the front of a device and where each port is on it (0 to 1, from the top left)."""
    if v is None:
        return None
    v = obj(v, "Front picture")
    pid, at = v.get("photo"), obj(v.get("at"), "Port positions")
    if not isinstance(pid, str) or not PHOTO_ID.fullmatch(pid) or not photo_exists(pid):
        raise Invalid(f"The front picture of {name} is missing.")
    out = {}
    for p, xy in at.items():
        if (p not in plist or not isinstance(xy, list) or len(xy) != 2
                or not all(isinstance(n, (int, float)) and not isinstance(n, bool) and 0 <= n <= 1 for n in xy)):
            raise Invalid(f"A port position on the picture of {name} is not valid.")
        out[p] = [round(float(n), 4) for n in xy]
    return {"photo": pid, "at": out}


def clean_rack(raw, photo_exists=lambda pid: True):
    """The rack with only known fields, or Invalid. id, token and rev belong to the store."""
    raw = obj(raw, "Rack")
    rack = {
        "name": text(raw.get("name"), "Rack name", 60, True),
        "u": whole(raw.get("u"), "Rack height", 1, 60),
        "frame": raw.get("frame") if raw.get("frame") in ("rack", "shelf") else "rack",
        "public": raw.get("public") is True,
        "devices": [], "links": [], "ends": [],
    }
    ports, kinds, taken = {}, {}, {}
    for d in items(raw.get("devices"), "devices", MAX_DEVICES):
        d = obj(d, "Device")
        did, kind, name = d.get("id"), d.get("kind"), text(d.get("name"), "Device name", 60, True)
        if not isinstance(did, str) or not ID.fullmatch(did) or did in ports:
            raise Invalid(f"{name} has a bad or repeated id.")
        if kind not in KINDS:
            raise Invalid(f"{name} has an unknown type.")
        h = whole(d.get("h"), f"Height of {name}", 1, 12)
        u = whole(d.get("u"), f"Position of {name}", 0, 59)
        if u + h > rack["u"]:
            raise Invalid(f"{name} does not fit. The rack has {rack['u']} units.")
        for n in range(u, u + h):
            if n in taken:
                raise Invalid(f"{name} and {taken[n]} use the same position.")
            taken[n] = name
        plist = [text(p, "Port name", 16, True) for p in items(d.get("ports"), "ports", MAX_PORTS)]
        if len(set(plist)) != len(plist):
            raise Invalid(f"{name} has two ports with the same name.")
        photos = items(d.get("photos"), "photos", MAX_PHOTOS)
        for p in photos:
            if not isinstance(p, str) or not PHOTO_ID.fullmatch(p) or not photo_exists(p):
                raise Invalid(f"A photo of {name} is missing.")
        ports[did], kinds[did] = set(plist), kind
        rack["devices"].append({
            "id": did, "name": name, "kind": kind, "u": u, "h": h, "ports": plist,
            "model": text(d.get("model"), "Model", 60), "ip": ip(d.get("ip")), "mac": mac(d.get("mac")),
            "notes": text(d.get("notes"), "Notes", 2000), "photos": list(photos),
            "front": front(d.get("front"), plist, photo_exists, name)})
    names = {d["id"]: d["name"] for d in rack["devices"]}

    def port(v):
        if (not isinstance(v, list) or len(v) != 2 or not all(isinstance(x, str) for x in v)
                or v[1] not in ports.get(v[0], ())):
            raise Invalid("A cable points to a port that does not exist.")
        return [v[0], v[1]]

    used = set()
    for l in items(raw.get("links"), "cables", 2000):
        l = obj(l, "Cable")
        a, b = port(l.get("a")), port(l.get("b"))
        if a == b:
            raise Invalid("A cable cannot connect a port to itself.")
        for p in (a, b):
            if tuple(p) in used:
                raise Invalid(f"{names[p[0]]} port {p[1]} already has a cable.")
            used.add(tuple(p))
        rack["links"].append({"a": a, "b": b,
                              "color": l.get("color") if l.get("color") in COLORS else "blue",
                              "label": text(l.get("label"), "Cable label", 40)})
    seen = set()
    for e in items(raw.get("ends"), "far ends", 4000):
        e = obj(e, "Far end")
        p = tuple(port([e.get("dev"), e.get("port")]))
        if p in seen:
            raise Invalid(f"{names[p[0]]} port {p[1]} has two far ends.")
        if p in used and kinds[p[0]] != "panel":
            raise Invalid(f"{names[p[0]]} port {p[1]} already has a cable in this rack.")
        seen.add(p)
        rack["ends"].append({
            "dev": p[0], "port": p[1], "net": e.get("net") is True,
            "room": text(e.get("room"), "Room", 60), "jack": text(e.get("jack"), "Wall jack", 20),
            "name": text(e.get("name"), "Device name", 60), "ip": ip(e.get("ip")),
            "mac": mac(e.get("mac")), "notes": text(e.get("notes"), "Notes", 2000)})
    return rack


def public_view(rack):
    """What a scanned QR code shows: names, ports and cables. Never addresses, models, notes or photos."""
    return {
        "name": rack["name"], "u": rack["u"], "frame": rack["frame"],
        "devices": [{k: d[k] for k in ("id", "name", "kind", "u", "h", "ports")} for d in rack["devices"]],
        "links": [{k: l[k] for k in ("a", "b", "color", "label")} for l in rack["links"]],
        "ends": [{k: e[k] for k in ("dev", "port", "net", "room", "jack", "name")} for e in rack["ends"]],
    }


def private_net(v):
    """An IPv4 network in a private range. RackView never scans public addresses."""
    v = text(v, "Network", 18, True)
    try:
        n = ipaddress.IPv4Network(v, strict=False)
    except ValueError:
        raise Invalid(f"{v} is not a network. Example: 192.168.50.0/24") from None
    if not any(n.subnet_of(ipaddress.IPv4Network(r)) for r in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")):
        raise Invalid(f"{v} is not a private network. RackView scans private networks only.")
    if n.prefixlen < 22:
        raise Invalid(f"{v} is too large. The largest network is /22 (1024 addresses).")
    return str(n)


def private_host(v, name):
    v = text(v, name, 15)
    if v:
        try:
            private_net(v + "/32")
        except Invalid:
            raise Invalid(f"{name}: {v} is not a private IPv4 address.") from None
    return v


def clean_settings(raw, old, racks):
    """`community` is write-only: when it is left out, the saved one stays."""
    raw = obj(raw, "Settings")
    out = {"networks": [], "dns": private_host(raw.get("dns"), "Router address"), "switches": []}
    for n in items(raw.get("networks"), "networks", 8):
        n = private_net(n)
        if n not in out["networks"]:
            out["networks"].append(n)
    saved = {s["id"]: s for s in old["switches"]}
    for s in items(raw.get("switches"), "managed switches", 20):
        s = obj(s, "Switch")
        sid = s.get("id")
        if not isinstance(sid, str) or not ID.fullmatch(sid) or sid in {x["id"] for x in out["switches"]}:
            raise Invalid("A managed switch has a bad or repeated id.")
        host = private_host(s.get("host"), "Switch address")
        if not host:
            raise Invalid("Switch address is empty.")
        com = s.get("community")
        if com in (None, ""):
            # A saved community goes only to the address it was entered for.
            com = saved[sid]["community"] if sid in saved and saved[sid]["host"] == host else ""
        com = text(com, "SNMP community", 64)
        if not com:
            raise Invalid(f"Enter the SNMP community for {host}.")
        rid, did = s.get("rack") or "", s.get("dev") or ""
        if not (rid in racks and any(d["id"] == did for d in racks[rid]["devices"])):
            rid = did = ""
        out["switches"].append({"id": sid, "host": host, "community": com, "rack": rid, "dev": did,
                                "slot": whole(s.get("slot", 1), "Stack member", 1, 16)})
    return out
