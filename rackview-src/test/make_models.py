#!/usr/bin/env python3
"""Writes web/models.js from the NetBox device type library (CC0-1.0):
  git clone https://github.com/netbox-community/devicetype-library
  python3 test/make_models.py devicetype-library
Only names, heights and ports are used. No pictures. Needs PyYAML; not part of the image."""
import glob
import json
import os
import re
import sys

import yaml

root, out, skipped = sys.argv[1], [], []
NUMBER = re.compile(r"(?:port|internal|gigabitethernet|ethernet )?(?:[01]/)?(\d+)", re.I)


def port(name):
    m = NUMBER.fullmatch(name)
    if m:
        return int(m[1])
    name = re.sub(r"(?i)^management ?|^mgmt-(oob|port)-?", "MGMT", name)
    name = re.sub(r"(?i)^gigabitwan", "WAN", name)
    return re.sub(r"(?i)^gbesfpdmzinerface", "DMZ", name).upper()[:16]


for vendor, keep in (("Extreme Networks", r"(\d{4}|X\d|VSP|BR-SLX)"), ("Fortinet", r"(FG|FGR|FS)-")):
    for f in sorted(glob.glob(os.path.join(root, "device-types", vendor, "*.y*ml"))):
        base = os.path.basename(f).rsplit(".", 1)[0]
        if not re.match(keep, base) or base.endswith("-FabricEngine"):
            continue
        with open(f, encoding="utf-8") as fh:
            d = yaml.safe_load(fh)
        ps = list(dict.fromkeys(port(i["name"]) for i in d.get("interfaces") or []
                                if i["type"] not in ("virtual", "lag") and i["name"].lower() != "wwan"))
        nums, count = {p for p in ps if isinstance(p, int)}, 0
        while count + 1 in nums:
            count += 1
        named = [p for p in ps if isinstance(p, str)] + [f"P{p}" for p in sorted(nums) if p > count or p == 0]
        name = d["model"] if vendor == "Fortinet" else "Extreme " + d["model"]
        name = re.sub(r"^FG-", "FortiGate ", re.sub(r"^FS-", "FortiSwitch ", name))
        if len(ps) < 4 or count > 80 or len(named) > 24:
            skipped.append(f"{name} ({count}+{len(named)})")
            continue
        small = vendor == "Fortinet" and re.match(r"FGR?-[3-9]0[A-Z]|FGR?-[3-9]1[A-Z]", base)
        kind = "fwsmall" if small else "firewall" if base.startswith("FG") else "mini" if re.match(r"FS-108", base) else "switch"
        out.append([name, kind, max(1, int(d.get("u_height") or 1)), count, named])
out.sort(key=lambda m: m[0].lower())
assert len({m[0] for m in out}) == len(out)
here = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(here, "..", "web", "models.js"), "w", encoding="utf-8") as fh:
    fh.write("// Made by test/make_models.py from the NetBox device type library (CC0-1.0). Do not edit.\n"
             "// [model, kind, height, numbered ports, named ports]\nexport const MODELS=[\n"
             + ",\n".join(json.dumps(m, ensure_ascii=False, separators=(",", ":")) for m in out) + "\n];\n")
print(len(out), "models; skipped:", skipped)
