"""RackView - everything the app remembers: one JSON file and a folder of photos."""
import io
import json
import logging
import os
import secrets
import threading
import time
import zipfile

import model
from model import Invalid

log = logging.getLogger("rackview.store")
EMPTY = {"version": 1, "racks": {}, "settings": {"networks": [], "dns": "", "switches": []}}
PHOTO_MAX, PHOTOS_TOTAL, RESTORE_MAX = 3 * 1024 * 1024, 400, 256 * 1024 * 1024


class Conflict(Exception):
    pass


def new_id(n=8):
    return "".join(secrets.choice("abcdefghijkmnpqrstuvwxyz23456789") for _ in range(n))


def image_type(b):
    if b[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if b[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if b[:4] == b"RIFF" and b[8:12] == b"WEBP":
        return "image/webp"
    return None


class Store:
    def __init__(self, data_dir):
        self.dir, self.photos = data_dir, os.path.join(data_dir, "photos")
        self.file = os.path.join(data_dir, "state.json")
        self.lock = threading.RLock()
        self.notice = ""
        os.makedirs(self.photos, exist_ok=True)
        self.state = self._load()
        self._tidy()

    # ---- file ----
    def _load(self):
        for path in (self.file, self.file + ".bak"):
            try:
                with open(path, encoding="utf-8") as f:
                    raw = json.load(f)
                state = self._check(raw, drop_missing=True)
            except FileNotFoundError:
                continue
            except Exception as e:                      # noqa: BLE001 - any damage: try the older copy
                keep = f"{path}.damaged-{int(time.time())}"
                os.replace(path, keep)
                self.notice = "The saved data was damaged. RackView kept the damaged file and loaded an older copy."
                log.error("cannot read %s (%s); kept as %s", path, e, keep)
                continue
            return state
        return json.loads(json.dumps(EMPTY))

    def _check(self, raw, drop_missing=False):
        raw = model.obj(raw, "Data")
        racks = {}
        for rid, r in model.obj(raw.get("racks"), "Racks").items():
            if not model.ID.fullmatch(rid):
                raise Invalid("A rack has a bad id.")
            if drop_missing:                            # a lost photo must not cost the whole rack
                for d in r["devices"]:
                    d["photos"] = [p for p in d["photos"] if self.has_photo(p)]
                    if d.get("front") and not self.has_photo(d["front"]["photo"]):
                        d["front"] = None
            tok, rev = r.get("token"), r.get("rev")
            racks[rid] = {**model.clean_rack(r, self.has_photo), "id": rid,
                          "token": tok if isinstance(tok, str) and model.ID.fullmatch(tok) and len(tok) == 16 else new_id(16),
                          "rev": rev if isinstance(rev, int) and not isinstance(rev, bool) and rev > 0 else 1}
        if len(racks) > model.MAX_RACKS:
            raise Invalid(f"Too many racks. The limit is {model.MAX_RACKS}.")
        old = raw.get("settings") or EMPTY["settings"]
        return {"version": 1, "racks": racks, "settings": model.clean_settings(old, EMPTY["settings"], racks)}

    def _save(self, state):
        tmp = self.file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, separators=(",", ":"))
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        if os.path.exists(self.file):
            os.replace(self.file, self.file + ".bak")
        os.replace(tmp, self.file)
        self.state = state                              # only after the file is safe

    def _with(self, **kw):
        return {**self.state, **kw}

    # ---- racks ----
    def get(self, rid):
        r = self.state["racks"].get(rid)
        if not r:
            raise KeyError("This rack does not exist.")
        return r

    def create(self, raw):
        with self.lock:
            if len(self.state["racks"]) >= model.MAX_RACKS:
                raise Invalid(f"Too many racks. The limit is {model.MAX_RACKS}.")
            rid = new_id()
            rack = {**model.clean_rack(raw, self.has_photo), "id": rid, "token": new_id(16), "rev": 1}
            self._save(self._with(racks={**self.state["racks"], rid: rack}))
            return rack

    def update(self, rid, rev, raw):
        with self.lock:
            old = self.get(rid)
            if rev != old["rev"]:
                raise Conflict("This rack was changed in another window. The newest version is now loaded.")
            rack = {**model.clean_rack(raw, self.has_photo), "id": rid, "token": old["token"], "rev": old["rev"] + 1}
            self._save(self._with(racks={**self.state["racks"], rid: rack}))
            return rack

    def delete(self, rid):
        with self.lock:
            self.get(rid)
            self._save(self._with(racks={k: v for k, v in self.state["racks"].items() if k != rid}))

    def new_token(self, rid):
        with self.lock:
            rack = {**self.get(rid), "token": new_id(16)}
            rack["rev"] += 1
            self._save(self._with(racks={**self.state["racks"], rid: rack}))
            return rack

    def by_token(self, token):
        """The shared rack for a QR code. A wrong code and a rack that is not shared look the same."""
        for r in list(self.state["racks"].values()):
            if secrets.compare_digest(r["token"].encode(), token.encode()) and r["public"]:
                return model.public_view(r)
        return None

    # ---- settings ----
    def set_settings(self, raw):
        with self.lock:
            s = model.clean_settings(raw, self.state["settings"], self.state["racks"])
            self._save(self._with(settings=s))

    def safe_settings(self):
        s = self.state["settings"]
        return {**s, "switches": [{k: v for k, v in x.items() if k != "community"} for x in s["switches"]]}

    # ---- photos ----
    def _photo(self, pid):
        return os.path.join(self.photos, pid)

    def has_photo(self, pid):
        return bool(model.PHOTO_ID.fullmatch(pid)) and os.path.isfile(self._photo(pid))

    def add_photo(self, body):
        if len(body) > PHOTO_MAX:
            raise Invalid("The photo is too large. The limit is 3 MB.")
        if not image_type(body):
            raise Invalid("Use a JPEG, PNG or WebP photo.")
        with self.lock:
            if len(os.listdir(self.photos)) >= PHOTOS_TOTAL:
                raise Invalid(f"Too many photos. The limit is {PHOTOS_TOTAL}.")
            pid = secrets.token_hex(16)
            with open(self._photo(pid), "wb") as f:
                f.write(body)
            return pid

    def read_photo(self, pid):
        if not self.has_photo(pid):
            raise KeyError("This photo does not exist.")
        with open(self._photo(pid), "rb") as f:
            return f.read()

    def _used(self):
        return {p for r in self.state["racks"].values() for d in r["devices"]
                for p in d["photos"] + ([d["front"]["photo"]] if d["front"] else [])}

    def _tidy(self):
        """Delete photos that no device uses. A day's grace keeps Undo and open forms working."""
        used = self._used()
        for pid in os.listdir(self.photos):
            p = self._photo(pid)
            if not self.notice and pid not in used and time.time() - os.path.getmtime(p) > 86400:
                os.remove(p)

    # ---- backup ----
    def backup(self):
        with self.lock:
            racks = self.state["racks"]
            s = {**self.state["settings"], "switches": []}      # no SNMP communities in a file people share
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
                z.writestr("rackview.json", json.dumps({"version": 1, "racks": racks, "settings": s}, ensure_ascii=False, indent=1))
                for pid in sorted(self._used()):
                    if self.has_photo(pid):
                        z.writestr("photos/" + pid, self.read_photo(pid))
            return buf.getvalue()

    def restore(self, body):
        """Replace all racks with a backup. Checked completely before anything changes."""
        try:
            z = zipfile.ZipFile(io.BytesIO(body))
            infos = z.infolist()
            if len(infos) > PHOTOS_TOTAL + 1 or sum(i.file_size for i in infos) > RESTORE_MAX:
                raise Invalid("The backup is too large.")
            head = z.getinfo("rackview.json")
            if head.file_size > 20 * 1024 * 1024:
                raise Invalid("The backup is too large.")
            raw, files = json.loads(z.read(head)), {}
            for i in infos:
                if i.filename == "rackview.json":
                    continue
                pid = i.filename.removeprefix("photos/")
                if not i.filename.startswith("photos/") or not model.PHOTO_ID.fullmatch(pid) or i.file_size > PHOTO_MAX:
                    raise Invalid("The backup holds a file that is not from RackView.")
                files[pid] = z.read(i)
                if not image_type(files[pid]):
                    raise Invalid("The backup holds a photo that cannot be read.")
        except Invalid:
            raise
        except Exception:                               # noqa: BLE001 - zip and JSON errors of every sort
            raise Invalid("This file is not a RackView backup.") from None
        with self.lock:
            fresh = [p for p in files if not self.has_photo(p)]
            try:
                for p in fresh:
                    with open(self._photo(p), "wb") as f:
                        f.write(files[p])
                raw = model.obj(raw, "Backup")
                raw["settings"] = {**(raw.get("settings") or EMPTY["settings"]), "switches": []}
                state = self._check(raw)
                state["settings"]["switches"] = [
                    s if s["rack"] in state["racks"] else {**s, "rack": "", "dev": ""}
                    for s in self.state["settings"]["switches"]]
                with open(self.file + ".before-restore", "w", encoding="utf-8") as f:
                    json.dump(self.state, f)
                os.chmod(self.file + ".before-restore", 0o600)
                self._save(state)
            except Exception as e:                      # noqa: BLE001
                for p in fresh:
                    if self.has_photo(p):
                        os.remove(self._photo(p))
                if isinstance(e, (Invalid, OSError)):
                    raise
                raise Invalid("This backup is damaged.") from None
