# Bitcoin Cash differences, and what is still unverified

This app was written for Bitcoin Core. The rest of the documentation in `docs/`
still describes Core's behaviour, with "Core" replaced by "BCHN" mechanically.
Treat those passages as the design intent, not as verified BCHN facts.

## Upstream sync

Merged from upstream Bitcoin Lab up to 2.5.0 (8 November 2026), plus the fixes of 2.6.0 (11 November 2026) that do not depend on its Slot Fill, which needs Bitcoin Core's `getrawaddrman` and the segwit service bit and so cannot work on BCHN. The Bitcoin mining-pool name list is not taken over. Not taken over as is: upstream's rule that two
matching peers are *not* credited (`unclear`) applies only to nodes that report `last_block`; on BCHN's byte
counters ties are normal and all tied peers are credited ("shared"). The rotation's safety catch counts a block
as attributed when someone was credited. Peer Map links are off unless `PEERMAP_LINK_PORT` is set; there is no
Bitcoin Cash Peer Map.

## What was changed

| Area | Bitcoin Lab | Bitcoin Cash Lab |
|---|---|---|
| Node | Bitcoin Core, ZMQ 28334 | BCHN-compatible, ZMQ hashblock 28332, chosen on the dashboard (Node card) |
| Probed listening ports for inbound peers | 8333, 9333 | 8333 |
| Network port table | main/test/testnet4/signet/regtest | mainnet 8333, testnet3 18333, testnet4 28333, scalenet 38333, chipnet 48333, regtest 18444 |
| `getblocktemplate` | `{rules: ['segwit']}` | `{}` (BCH has no segwit) |
| Default Stratum Race pools | 8 Bitcoin solo pools | 2Miners Solo BCH (EU, US), Kryptex BCH (EU, US) |
| Local pool detection | GoBrrr, Bassin, Public Pool, DATUM, Pogolo | LoneStrike Cash (`sslabs-solostrike-cash`), AxeBCH (`willitmod-dev-bch_ckpool_1:3333`), AxePool (`kyle-axepool_server_1:3334`) |
| Pool attribution list | bitcoin-data/mining-pools | empty (see MINING-POOLS.md) |
| Database file | `bitcoinlab.db` | `bchlab.db` |

## Verified against BCHN v29 source

Read from `rpc/net.cpp`, not yet observed on a live node.

- **`getpeerinfo` has no `last_block`, `connection_type`, `network` or `servicesnames`.**
  BCHN keeps the last-block time internally (`nLastBlockTime`) and never reports it. The app
  therefore (a) derives `connection_type` (`addnode` -> manual, else inbound/outbound),
  `network` and `servicesnames` itself (`lib/peer-compat.js`), and (b) credits **First** from
  `bytesrecv_per_msg` - peers whose `cmpctblock`+`block` bytes grew since a baseline taken
  ~20 s after the previous block (`lib/delivery-bytes.js`). It uses `last_block` instead if a
  node ever reports it.
- **Consequences of the byte method:** peers whose copies land within BCHN's block-acceptance
  time of each other are all credited (more ties than Core); a stale/competing block relayed in
  between can be credited to the next block; the first block after a start is not counted;
  `nearest_delta_ms` is empty.
- **`addnode` cap is 8** (`MAX_ADDNODE_CONNECTIONS`), matching `MAX_MANUAL_PEERS=8`.
- BCHN peers announce `(EB32.0)` in their user agent; this is no sign of another chain.

## Still unverified

Run `node scripts/check-node.js` against your node to see which method it will use.

1. **`getblocktemplate` with `{}`.** Should work on BCHN; the template-timing number is
   non-critical and logs a warning on failure.
2. **Stratum.** Pools are timed on `mining.notify`. The authorize username is a burn address
   tried in legacy and CashAddr form alternately (2Miners needs CashAddr, Kryptex takes legacy).
   Override with `STRATUM_AUTHORIZE_ADDRESS`.
6. **No Peer Map.** The Bitcoin sibling app has no BCH version; the link to it is inert.

## Node selection

Declaring a node app as an Umbrel dependency (to receive its exported `APP_*` login) stopped this
app from starting on Umbrel (0.5.3-0.5.5), so the connection is not wired in the compose file. The Node card on the
dashboard saves the choice in `node-profile.json` (see `docs/configuration.md`). With
nothing saved, the compose file's environment is used, which points at the LoneStrike
Labs app (`sslabs-bitcoin-cash-node`, RPC user/password and container name read from its
own docker-compose.yml, Oct 2026). If that app changes them, pick "Other" and enter them.

The app declares no Umbrel dependency; the official Bitcoin Cash Node app is a choice on the Node card (you enter its RPC login). It will install without a node and show "not connected" until one is chosen.

## AxeBCH (WillItMod)

AxeBCH is WillItMod's Bitcoin Cash node + solo ckpool for Umbrel (app id
`willitmod-dev-bch`, same in their main and dev stores). Its connection details were read
from the compose file and config templates in WillItMod/umbrel-dev-community-store and
WillItMod/AxeSuite (app v0.9.27, Oct 2026):

| | Value |
|---|---|
| Node container | `willitmod-dev-bch_bchn_1` (their `bchn` service, image `ghcr.io/willitmod/bitcoin-cash-node:v29.0.0-wm3`) |
| RPC | port **28332**, user **`bch`**, password = the install's `APP_PASSWORD` |
| ZMQ `hashblock` | port **28334**, published on all interfaces |
| Pool | container `willitmod-dev-bch_ckpool_1`, stratum 3333 inside (4567 on the host) |
| RPC access | `rpcbind=0.0.0.0` with `rpcallowip` for the Umbrel apps subnet, so other apps may connect |

The **password is generated per install**, so the app cannot know it. Read it on the Umbrel:

```
grep rpcpassword ~/umbrel/app-data/willitmod-dev-bch/data/node/bitcoin.conf
```

Choose "AxeBCH (WillItMod)" in the Node card, paste the password, press Test, then Save.

Not checked: that their patched BCHN (`-wm3`) returns the `getpeerinfo` fields listed above,
and that this app's RPC and ZMQ connections coexist with theirs on a running node. Test
and `scripts/check-node.js` answer the first. Note that AxeBCH2 (`willitmod-dev-axebch2`)
is a different chain (Bitcoin Cash II); do not point this app at it.

## Peer Map

`map/` is upstream's Peer Map 2.8.0 (Go, MIT), with the page fixes of Peer Lab 1.0.1 (20 November 2026) and its data tables as of Peer Lab 1.5.0 (14 December 2026), the app upstream merged with Bitcoin Lab into Peer Lab in
November 2026. Changes for Bitcoin Cash, all in `map/bch.go` and marked where they hook in:

- Bitcoin Cash clients are nodes by their own names; `/Satoshi:` (Bitcoin Core, Knots), Bitcoin ABC (eCash)
  and Bitcoin SV are "Other chain". Upstream has it the other way round.
- Off: the checks that hold a peer to Bitcoin Core's release history ("Disguised"), Knots' service bits 27 to
  29, and the list of Bitcoin pools' node addresses. The LinkingLion ranges, wallets, crawlers and research
  scanners are read as upstream reads them; they have not been verified on the Bitcoin Cash network.
- It does not talk to the node. The dashboard starts it on loopback (`src/lib/peer-map.js`), hands it the
  peer list already normalised (`/api/node/peerinfo`, loopback only) and serves its page under `/map/`.
- Geolocation and operators: DB-IP Lite (CC BY 4.0). World map: Natural Earth. Tor exits: the Tor Project.
  See `map/geo/SOURCE.md`, `map/asn/SOURCE.md`, `map/torexit/SOURCE.md`.
