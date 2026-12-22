"""Asks a torrent's swarm itself who is there: run INSIDE qBittorrent's container, never by bankai directly.

Standard library only: ``torrent/swarm.py`` hands this file's text to the container's python, so every packet
goes out through the VPN tunnel (gluetun lets nothing past it). Reads one JSON object from stdin
(``{"torrents": [{"hash", "trackers"}], "seconds", "at_once"}``) and prints one JSON line per torrent.

A site's seeder number is a count somebody kept once; here the peers named by the trackers and the DHT are
connected to and asked what they hold. A peer holding every piece is a seed that is really there. Peers that hold
everything only between them count as well (``whole``: the pieces they hold together, 0..1). No piece of the
torrent is asked for, and no port is offered: a seed that cannot be connected to from outside stays unseen, so
"nobody answered" alone does not prove a torrent dead -- the caller weighs it over several checks.
"""

import asyncio
import json
import os
import random
import socket
import struct
import sys
import time
import urllib.parse
import urllib.request

TRACKERS = [
    "udp://tracker.opentrackr.org:1337/announce",
    "udp://open.stealth.si:80/announce",
    "udp://tracker.torrent.eu.org:451/announce",
    "udp://exodus.desync.com:6969/announce",
    "udp://open.demonii.com:1337/announce",
    "udp://tracker.qu.ax:6969/announce",
    "http://nyaa.tracker.wf:7777/announce",
]
ROUTERS = [("router.bittorrent.com", 6881), ("dht.transmissionbt.com", 6881), ("router.utorrent.com", 6881), ("dht.libtorrent.org", 25401)]
PEER_ID = b"-BK0100-" + bytes(random.choices(b"0123456789abcdefghijklmnopqrstuvwxyz", k=12))
NODE_ID = os.urandom(20)
ENOUGH_SEEDS = 3
PEERS_ASKED = 80
CONNECT_AT_ONCE = 25


# --- bencode ---------------------------------------------------------------

def bencode(value):
    if isinstance(value, int):
        return b"i%de" % value
    if isinstance(value, bytes):
        return b"%d:%s" % (len(value), value)
    if isinstance(value, list):
        return b"l" + b"".join(map(bencode, value)) + b"e"
    return b"d" + b"".join(bencode(key) + bencode(value[key]) for key in sorted(value)) + b"e"


def bdecode(data):
    def read(at, depth):
        if depth > 20:
            raise ValueError("nested too deep")
        kind = data[at:at + 1]
        if kind == b"i":
            end = data.index(b"e", at)
            return int(data[at + 1:end]), end + 1
        if kind == b"l":
            out, at = [], at + 1
            while data[at:at + 1] != b"e":
                item, at = read(at, depth + 1)
                out.append(item)
            return out, at + 1
        if kind == b"d":
            found, at = {}, at + 1
            while data[at:at + 1] != b"e":
                key, at = read(at, depth + 1)
                found[key], at = read(at, depth + 1)
            return found, at + 1
        colon = data.index(b":", at)
        size = int(data[at:colon])
        if size < 0 or colon + 1 + size > len(data):
            raise ValueError("cut short")
        return data[colon + 1:colon + 1 + size], colon + 1 + size

    return read(0, 0)[0]


def compact(raw):
    return {(socket.inet_ntoa(raw[at:at + 4]), struct.unpack(">H", raw[at + 4:at + 6])[0]) for at in range(0, len(raw) - 5, 6)}


# --- one UDP socket for the trackers and the DHT ---------------------------

class Udp(asyncio.DatagramProtocol):
    def __init__(self):
        self.waiting = {}

    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, addr):
        if data[:1] == b"d":
            try:
                message = bdecode(data)
                key = ("dht", message.get(b"t"))
            except Exception:
                return
            answer = message
        elif len(data) >= 8:
            key, answer = ("tracker", data[4:8]), data
        else:
            return
        future = self.waiting.pop(key, None)
        if future and not future.done():
            future.set_result(answer)

    def error_received(self, exc):
        pass

    async def ask(self, key, data, addr, timeout):
        future = asyncio.get_running_loop().create_future()
        self.waiting[key] = future
        try:
            self.transport.sendto(data, addr)
            return await asyncio.wait_for(future, timeout)
        except Exception:
            return None
        finally:
            self.waiting.pop(key, None)


NAMES = {}


async def resolve(host, port):
    if host not in NAMES:
        NAMES[host] = asyncio.ensure_future(_resolve(host))
    address = await asyncio.shield(NAMES[host])
    return (address, port) if address else None


async def _resolve(host):
    try:
        found = await asyncio.wait_for(asyncio.get_running_loop().getaddrinfo(host, None, family=socket.AF_INET), 6)
        return found[0][4][0]
    except Exception:
        return None


# --- trackers --------------------------------------------------------------

async def udp_tracker(udp, url, info_hash):
    parts = urllib.parse.urlsplit(url)
    addr = await resolve(parts.hostname, parts.port or 80)
    if not addr:
        return None

    async def ask(build, timeout=4):
        for _ in range(2):
            transaction = os.urandom(4)
            answer = await udp.ask(("tracker", transaction), build(transaction), addr, timeout)
            if answer:
                return answer
        return None

    hello = await ask(lambda t: struct.pack(">QI", 0x41727101980, 0) + t)
    if not hello or len(hello) < 16 or hello[:4] != b"\0\0\0\0":
        return None
    connection = hello[8:16]
    answer = await ask(lambda t: connection + struct.pack(">I", 1) + t + info_hash + PEER_ID
                       + struct.pack(">QQQIIIiH", 0, 1 << 30, 0, 0, 0, random.getrandbits(32), 100, 1))
    if not answer or len(answer) < 20 or answer[:4] != b"\0\0\0\1":
        return None
    leechers, seeders = struct.unpack(">II", answer[12:20])
    return seeders, leechers, compact(answer[20:])


async def http_tracker(url, info_hash):
    query = urllib.parse.urlencode({"info_hash": info_hash, "peer_id": PEER_ID, "port": 1, "uploaded": 0, "downloaded": 0,
                                    "left": 1 << 30, "compact": 1, "numwant": 100})

    def get():
        request = urllib.request.Request(url + ("&" if "?" in url else "?") + query, headers={"User-Agent": "bankai"})
        with urllib.request.urlopen(request, timeout=6) as answer:
            return answer.read(200_000)

    try:
        found = bdecode(await asyncio.wait_for(asyncio.to_thread(get), 8))
        if b"failure reason" in found:
            return None
        peers = found.get(b"peers") or b""
        return int(found.get(b"complete") or 0), int(found.get(b"incomplete") or 0), compact(peers) if isinstance(peers, bytes) else set()
    except Exception:
        return None


async def tracker(udp, url, info_hash):
    try:
        return await (udp_tracker(udp, url, info_hash) if url.startswith("udp:") else http_tracker(url, info_hash))
    except Exception:
        return None


# --- DHT -------------------------------------------------------------------

class Dht:
    def __init__(self, udp):
        self.udp, self.nodes, self.count = udp, {}, 0

    async def ask(self, name, arguments, addr):
        self.count += 1
        transaction = struct.pack(">I", self.count & 0xFFFFFFFF)
        answer = await self.udp.ask(("dht", transaction), bencode(
            {b"t": transaction, b"y": b"q", b"q": name, b"a": {b"id": NODE_ID, **arguments}}), addr, 2.5)
        body = answer.get(b"r") if answer else None
        return body if isinstance(body, dict) else None

    def learn(self, body):
        raw = body.get(b"nodes") or b""
        fresh = {}
        for at in range(0, len(raw) - 25, 26):
            port = struct.unpack(">H", raw[at + 24:at + 26])[0]
            if port:
                fresh[(socket.inet_ntoa(raw[at + 20:at + 24]), port)] = raw[at:at + 20]
        return fresh

    async def start(self):
        addresses = [addr for addr in await asyncio.gather(*(resolve(*router) for router in ROUTERS)) if addr]
        for target in (NODE_ID, os.urandom(20), os.urandom(20), os.urandom(20)):
            asked = list(self.nodes)[-40:] + addresses
            for body in await asyncio.gather(*(self.ask(b"find_node", {b"target": target}, addr) for addr in asked)):
                if body:
                    self.nodes.update(self.learn(body))

    async def peers(self, info_hash):
        wanted = int.from_bytes(info_hash, "big")
        far = lambda node: int.from_bytes(node, "big") ^ wanted  # noqa: E731
        known, asked, peers, answered = dict(self.nodes), set(), set(), 0
        for _ in range(9):
            nearest = [addr for addr in sorted(known, key=lambda one: far(known[one]))[:24] if addr not in asked][:12]
            if not nearest:
                break
            asked.update(nearest)
            for body in await asyncio.gather(*(self.ask(b"get_peers", {b"info_hash": info_hash}, addr) for addr in nearest)):
                if not body:
                    continue
                answered += 1
                fresh = self.learn(body)
                known.update(fresh)
                if len(self.nodes) < 3000:
                    self.nodes.update(fresh)
                for value in body.get(b"values") or []:
                    if isinstance(value, bytes) and len(value) == 6:
                        peers |= compact(value)
        return peers, answered


# --- peers -----------------------------------------------------------------

def complete(bits):
    """Every piece there: all ones, the last byte's spare bits zero (how many pieces there are is not known)."""
    return bool(bits) and all(byte == 255 for byte in bits[:-1]) and bits[-1] in (128, 192, 224, 240, 248, 252, 254, 255)


async def peer(addr, info_hash):
    """What a peer holds: "seed", its bitfield, b"" for nothing yet; None when it does not answer for this torrent."""
    writer = None
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_connection(*addr), 6)
        reserved = b"\0\0\0\0\0\0\0\x04"  # the fast extension: a seed says "have all"
        writer.write(b"\x13BitTorrent protocol" + reserved + info_hash + PEER_ID)
        hello = await asyncio.wait_for(reader.readexactly(68), 7)
        if hello[28:48] != info_hash:
            return None
        held = b""
        end = time.monotonic() + 5
        while time.monotonic() < end:
            size = struct.unpack(">I", await asyncio.wait_for(reader.readexactly(4), 5))[0]
            if size == 0:
                continue
            if size > 300_000:
                break
            message = await asyncio.wait_for(reader.readexactly(size), 6)
            if message[0] == 14:
                return "seed"
            if message[0] == 15:
                return b""
            if message[0] == 5:
                return "seed" if complete(message[1:]) else message[1:]
        return held
    except (TimeoutError, asyncio.IncompleteReadError, OSError):
        # Shook hands and then said nothing: there, holding nothing it told of.
        return b"" if "held" in locals() else None
    except Exception:
        return None
    finally:
        if writer:
            writer.close()


async def torrent(udp, dht, row, budget):
    info_hash = bytes.fromhex(row["hash"])
    began = time.monotonic()
    urls = list(dict.fromkeys([url for url in row.get("trackers") or [] if url.startswith(("udp://", "http://", "https://"))][:12] + TRACKERS))
    answers, (peers, nodes) = await asyncio.gather(
        asyncio.gather(*(tracker(udp, url, info_hash) for url in urls)), dht.peers(info_hash))
    answers = [answer for answer in answers if answer]
    for _, _, found in answers:
        peers |= found
    peers = [addr for addr in peers if addr[1] > 1 and not addr[0].startswith(("0.", "10.", "127.", "192.168."))]
    random.shuffle(peers)
    asked = peers[:PEERS_ASKED]
    seeds, reached, held, queue = 0, 0, [], list(asked)

    async def work():
        nonlocal seeds, reached
        while queue and seeds < ENOUGH_SEEDS and time.monotonic() - began < budget:
            found = await peer(queue.pop(), info_hash)
            if found is None:
                continue
            reached += 1
            if found == "seed":
                seeds += 1
            elif found:
                held.append(found)

    await asyncio.gather(*(work() for _ in range(CONNECT_AT_ONCE)))
    whole = 0.0
    if held:
        size = max(map(len, held))
        union = bytearray(size)
        for bits in held:
            if len(bits) == size:
                for at, byte in enumerate(bits):
                    union[at] |= byte
        whole = 1.0 if complete(union) else min(0.999, sum(bin(byte).count("1") for byte in union) / (size * 8))
    return {
        "hash": row["hash"], "seeds": seeds, "reached": reached, "asked": len(asked) - len(queue), "peers": len(peers),
        "whole": 1.0 if seeds else round(whole, 3), "trackers": len(answers), "dht": nodes,
        "listed_seeds": max((answer[0] for answer in answers), default=None),
        "listed_leechers": max((answer[1] for answer in answers), default=None),
        "took": round(time.monotonic() - began, 1),
    }


async def main():
    wanted = json.load(sys.stdin)
    loop = asyncio.get_running_loop()
    _, udp = await loop.create_datagram_endpoint(Udp, local_addr=("0.0.0.0", 0))
    dht = Dht(udp)
    await dht.start()
    gate = asyncio.Semaphore(int(wanted.get("at_once") or 8))

    async def one(row):
        async with gate:
            try:
                out = await torrent(udp, dht, row, 40)
            except Exception as exc:
                out = {"hash": row["hash"], "error": f"{type(exc).__name__}: {exc}"}
            print(json.dumps(out), flush=True)

    # Ends by itself: a process in the container outlives the docker command that started it.
    await asyncio.wait([asyncio.ensure_future(one(row)) for row in wanted["torrents"]], timeout=float(wanted.get("seconds") or 600))
    sys.stdout.flush()
    os._exit(0)


if __name__ == "__main__":
    asyncio.run(main())
