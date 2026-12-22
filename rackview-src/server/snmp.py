"""RackView - a small read-only SNMP v2c client (GetBulk walks), standard library only."""
import secrets
import socket


class SnmpError(Exception):
    pass


def _len(n):
    if n < 128:
        return bytes([n])
    b = n.to_bytes((n.bit_length() + 7) // 8, "big")
    return bytes([0x80 | len(b)]) + b


def tlv(tag, body):
    return bytes([tag]) + _len(len(body)) + body


def enc_int(v):
    return tlv(2, v.to_bytes(v.bit_length() // 8 + 1, "big", signed=True))


def enc_oid(oid):
    out = bytearray([oid[0] * 40 + oid[1]])
    for n in oid[2:]:
        part = [n & 127]
        while n := n >> 7:
            part.append(n & 127 | 128)
        out += bytes(reversed(part))
    return tlv(6, bytes(out))


def read(b, i):
    """One TLV at i: (tag, value, next). Every length is checked against the packet."""
    if i + 2 > len(b):
        raise SnmpError("short packet")
    tag, n, i = b[i], b[i + 1], i + 2
    if n & 128:
        k = n & 127
        if not 0 < k < 5 or i + k > len(b):
            raise SnmpError("bad length")
        n, i = int.from_bytes(b[i:i + k], "big"), i + k
    if i + n > len(b):
        raise SnmpError("short packet")
    return tag, b[i:i + n], i + n


def dec_oid(v):
    if not v:
        raise SnmpError("empty OID")
    out, n = [], 0
    for c in v:
        n = n << 7 | c & 127
        if not c & 128:
            out.append(n)
            n = 0
    first = min(out[0] // 40, 2)
    return (first, out[0] - first * 40, *out[1:])


def dec_value(tag, v):
    if tag in (0x02, 0x41, 0x42, 0x43, 0x46):
        return int.from_bytes(v, "big", signed=tag == 2)
    if tag in (0x04, 0x40):
        return bytes(v)
    if tag == 6:
        return dec_oid(v)
    return None                                         # null, noSuchObject, endOfMibView


def parse(packet, want):
    tag, msg, _ = read(packet, 0)
    if tag != 0x30:
        raise SnmpError("not SNMP")
    _, _, i = read(msg, 0)
    _, _, i = read(msg, i)
    tag, pdu, _ = read(msg, i)
    if tag != 0xA2:
        raise SnmpError("not a response")
    _, rid, i = read(pdu, 0)
    if int.from_bytes(rid, "big", signed=True) != want:
        return None                                     # a late answer to an earlier question
    _, err, i = read(pdu, i)
    if int.from_bytes(err, "big"):
        raise SnmpError("the switch refused the request")
    _, _, i = read(pdu, i)
    _, binds, _ = read(pdu, i)
    out, i = [], 0
    while i < len(binds):
        _, vb, i = read(binds, i)
        _, oid, j = read(vb, 0)
        tag, val, _ = read(vb, j)
        out.append((dec_oid(oid), tag, dec_value(tag, val)))
    return out


class Client:
    def __init__(self, host, community, port=161, timeout=1.5, tries=3):
        self.community, self.tries = community.encode(), tries
        self.s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.s.settimeout(timeout)
        self.s.connect((host, port))                    # answers from any other address are dropped

    def close(self):
        self.s.close()

    def bulk(self, oid, count=25):
        rid = secrets.randbelow(2 ** 31 - 2) + 1
        pdu = tlv(0xA5, enc_int(rid) + enc_int(0) + enc_int(count) + tlv(0x30, tlv(0x30, enc_oid(oid) + b"\x05\x00")))
        msg = tlv(0x30, enc_int(1) + tlv(4, self.community) + pdu)
        for _ in range(self.tries):
            try:
                self.s.send(msg)
                while True:
                    try:
                        got = parse(self.s.recv(65535), rid)
                    except IndexError:
                        raise SnmpError("damaged answer") from None
                    if got is not None:
                        return got
            except (TimeoutError, ConnectionRefusedError):
                continue
        raise SnmpError("no answer. Check the address, the community and that SNMP v2c is on")

    def walk(self, base, limit=20000):
        """{index tuple: value} below `base`."""
        out, at = {}, base
        while len(out) < limit:
            got = self.bulk(at)
            if not got:
                return out
            for oid, tag, val in got:
                if oid[:len(base)] != base or tag == 0x82:
                    return out
                if oid <= at:
                    raise SnmpError("the switch repeats its answers")
                out[oid[len(base):]] = val
                at = oid
        return out
