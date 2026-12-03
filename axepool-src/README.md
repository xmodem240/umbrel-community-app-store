# AxePool

A self-hosted **Bitcoin Cash (BCH) solo-mining Stratum server** for Umbrel, built for Bitaxe,
NerdQaxe and other Stratum V1 home miners. It mines to your own node, the official Umbrel
**Bitcoin Cash Node** app, and pays a found block's whole reward to your address.

```
ASIC miner (Stratum V1)  →  AxePool  →  Bitcoin Cash Node app (JSON-RPC + ZMQ)  →  BCH network
```

AxePool is a fork of the MIT-licensed [SoloBCH Forge](https://github.com/DanCreatesStuff/SoloBCHForge)
by DanCreatesStuff, forked at upstream commit `3b4d7cf` (release 1.1.3, 2026-09-25). Upstream's
license is kept in [LICENSE](LICENSE). Internal names (the `SOLOBCH_*` settings variables, log
names and `solobch_*` Prometheus metrics) are deliberately unchanged so upstream fixes stay easy
to merge.

## Install

1. In Umbrel: **App Store → … → Community App Stores**, add
   `https://github.com/xmodem240/umbrel-community-app-store`.
2. Install the official **Bitcoin Cash Node** app (a dependency) and let it sync fully. Until it
   has, AxePool runs in a safe mock mode and never submits anything.
3. Install **AxePool**.

## Point your miners at it

- **URL:** `stratum+tcp://<your-umbrel-ip>:3344`
- **Username:** your BCH address, optionally with a worker name: `bitcoincash:qxxxx….rig1`.
  A legacy `1…` or `3…` address also works (`1xxxx….rig1`); it pays the same coinbase script as
  its CashAddr form, which the log shows when the miner connects.
- **Password:** anything (ignored).

Bitcoin `bc1…` addresses and testnet addresses are rejected. A legacy `1…` address looks the same
on Bitcoin and Bitcoin Cash: make sure the wallet behind it can spend BCH. Give each miner its own
worker name so they show as separate rows.

## Ports

| Host port | Purpose | Exposure |
|---|---|---|
| `3344` | Stratum (container port 3334) | Your LAN |
| `8793` | Dashboard + settings (container port 3335) | Umbrel app UI, behind Umbrel's login |

The node's RPC and ZMQ stay on Umbrel's internal network.

## Solo mining is a lottery

A small miner may go a very long time without finding a block. Share difficulty does not change
your odds; only hashrate does. Run this for sovereignty, learning and the ticket, not as income.

## Development

- Tests: `python3 -I server/test_pipeline.py`, `python3 server/test_metrics_store.py`,
  `python3 server/test_miner_poller.py`, `python3 server/test_vardiff_seed.py`,
  `python3 server/test_configure.py` and `python3 server/test_asic_floor.py` (standard library
  only). CI runs the full list in `.github/workflows/build-axepool.yml`.
- Firmware check: `server/firmware_check.py` compares each polled miner's firmware version with
  the newest stable release on GitHub (AxeOS: bitaxeorg/esp-miner, NerdQaxe:
  shufps/ESP-Miner-NerdQAxePlus), at most every 6 hours, cached in `firmware.json`. Read-only:
  it never contacts or updates a miner. Switch: Settings, Miner monitoring.
- Difficulty seeding: with vardiff on, a newly connected miner whose own API reports its
  hashrate gets the difficulty for the target share rate within seconds
  (difficulty = hashrate x 60 / (target shares/min x 2^32), from the 10-minute average), instead
  of vardiff working it out over several minutes. One shot per connection, clamped to the vardiff
  limits, never for a paused/stopped/overheating miner. The share-rate loop stays in charge
  afterwards, and now only counts shares mined at the current difficulty.
- ASIC difficulty floor: when a miner's API reports `asicDifficulty` (newer AxeOS), vardiff,
  seeding and `mining.suggest_difficulty` never set that miner below it, since AxeOS warns when
  the pool difficulty is lower. The Settings maximum still wins; miners without the field are
  unaffected.
- Coinbase tag: the text written into every block found (default `/AxePool/`) is a setting
  (Settings, Coinbase tag). Up to 64 printable ASCII characters; blank means none. It applies to
  new work within about 30 seconds; each connection remembers the tag every job went out with,
  so a block found on earlier work is rebuilt byte-exact. Test: `server/test_coinbase_tag.py`.
- Version rolling (BIP310): `mining.configure` grants the pool mask `1fffe000` ANDed with the
  mask the miner asks for, and shares are rebuilt with the granted mask. A miner that sends no
  mask gets `1fffe000`; with no common bit, version rolling is refused.
- Miner monitoring: `server/miner_poller.py` reads each miner's own `GET /api/system/info`
  (AxeOS and NerdQaxe firmware) every 10 seconds, read-only. Miners are found from their Stratum
  connection; extra private LAN addresses can be listed in Settings. Results are at
  `GET /devices` and in the `/series` points (`reported_ghs`, `power_w`, `chip_temp_c`,
  `vr_temp_c`). Wi-Fi name, MAC address and pool passwords from the miner are never stored.
- Logs card: `server/log_store.py` also saves INFO and higher log lines to `logs/axepool.log` in
  the data folder (UTC time, rotated at 1 MB with one old copy kept, so about 2 MB at most), and
  the dashboard's Logs card reads them from `GET /logs?level=info|warning|error&q=&limit=`.
  Per-share ACCEPT lines stay in the container log only, and URL paths and passwords are cut from
  saved lines. Miner monitoring logs a miner that stops or starts answering, a summary every 5
  minutes, and a watchdog warning naming the step and miner if a round is stuck for over 60 s.
  Test: `server/test_logs.py`.
- Docker-forwarded logins: after an Umbrel reboot miners can arrive through Docker's own
  forwarding with the gateway address (10.21.0.1) instead of their own. `miner_poller.py` finds
  the gateway addresses from `/proc/net/route` and never reads them, and remembers each login's
  last LAN address in `miner_addresses.json` in the data folder; a reading from a remembered
  address is linked only when the miner reports that same login. `stratum.py` disconnects such
  logins once per app start (`miner_reconnect_docker`, on by default) and logs whether it helped.
  Test: `server/test_docker_addr.py`.
- Metrics: `server/metrics_store.py` keeps `metrics.sqlite` in the data folder: 10-second
  samples for 24 hours, 1-minute rollups for 30 days, 1-hour rollups for a year. It writes once
  a minute in a single transaction. Read it at `GET /series?range=1h|6h|24h|7d|30d|1y` with
  optional `miner=<username>` and `since=<unix time>` (for cheap incremental refreshes), and
  `GET /series/miners`.
- Real miner API responses used by tests live in `server/fixtures/`, with personal identifiers
  redacted.
- Upstream's architecture notes: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).
- The image is built by `.github/workflows/build-axepool.yml` at the repo root.

## Disclaimer

Provided as is, without warranty. You are responsible for your node, miners and funds, and for
the laws and taxes that apply to mining where you live.

## License

[MIT](LICENSE): © 2026 DanCreatesStuff (SoloBCH Forge). AxePool changes are released under the
same license.
