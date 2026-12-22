"""RackView - which addresses may use the main port.

On Umbrel every app joins the same Docker network, so another installed app could reach this
port directly, past Umbrel's login. Requests are taken only from where Umbrel's own proxy
connects from, or from inside this container. Same rule and same limits as Bitcoin Cash Lab
(bch-lab-src/src/lib/write-source.js, which has the measurements):
  umbrelOS 2.x  the proxy arrives from the Docker network's gateway
  umbrelOS 1.x  the app's own app_proxy container, named by TRUSTED_PROXY_HOST
Not covered: apps on the host's own network also arrive from the gateway.
"""
import socket
import threading
import time


def read_gateway(path="/proc/net/route"):
    try:
        with open(path, encoding="ascii") as f:
            for line in f.read().splitlines()[1:]:
                p = line.split()
                if p[1] == "00000000" and p[2] != "00000000":
                    return ".".join(str(b) for b in bytes.fromhex(p[2])[::-1])
    except (OSError, IndexError, ValueError):
        pass
    return None


class Source:
    def __init__(self, host="", gateway=None, lookup=None, clock=time.monotonic):
        self.host, self.gateway, self.clock = host, gateway, clock
        self.lookup = lookup or (lambda h: {a[4][0] for a in socket.getaddrinfo(h, None, socket.AF_INET)})
        self.lock, self.cache = threading.Lock(), None

    def _addresses(self, max_age):
        with self.lock:
            if self.cache is None or self.clock() - self.cache[0] >= max_age:
                try:
                    got = self.lookup(self.host)
                except OSError:
                    got = set()                         # on 2.x the name never resolves
                self.cache = (self.clock(), got)
            return self.cache[1]

    def allowed(self, addr):
        addr = addr.removeprefix("::ffff:")
        if addr == "::1" or addr.startswith("127.") or (self.gateway and addr == self.gateway):
            return True
        if not self.host:
            return False
        return addr in self._addresses(60) or addr in self._addresses(2)
