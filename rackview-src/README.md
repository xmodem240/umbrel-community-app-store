# RackView

A 3D record of a network rack or shelf. Tap a port to see where its cable goes.

| Folder | Content |
|---|---|
| `server/` | Python, standard library only: storage, checks, discovery, both web ports |
| `web/` | The page. `model.js` is the rack logic, `scene.js` the 3D view, `ui.js` the panel. No build step |
| `web/vendor/` | three.js, QR code generator and font, stored here so that the app works offline |
| `test/` | Tests. Not in the image |

## Two ports
- **8795** (8080 in the container): the app, behind Umbrel's login. `server/guard.py` refuses other apps
  on the Docker network, with the same limits as Bitcoin Cash Lab.
- **8796** (8081 in the container): the page behind a QR label. No login, read only. It answers only for
  racks with sharing switched on, by a random 16-character code. It never sends IP or MAC addresses,
  models, notes, photos or front pictures.

## Discovery
It runs only when the user starts it, and only on private IPv4 networks that the user entered (/22 or smaller).
- **Scan**: ping, a few TCP ports, and names from the router's DNS, mDNS and NetBIOS.
- **Managed switches and firewalls**: read-only SNMP **v2c** (BRIDGE-MIB, Q-BRIDGE-MIB, IF-MIB and the ARP
  table). SNMP v3 is not supported. The community is stored in `state.json` (mode 600). It is never sent to
  the browser and is not in a backup.
- A port with more than one device behind it leads to another switch, so RackView makes no suggestion for it.
- For a stack, add one entry for each member. Ports such as `2:5` belong to member 2.

Tested against net-snmp and simulated switches. **Not tested yet** on real Extreme Networks or FortiGate equipment.

## Model list
`web/models.js` comes from the [NetBox device type library](https://github.com/netbox-community/devicetype-library)
(CC0-1.0), by `test/make_models.py`. It has names, heights and ports only. The community maintains that data, so
compare the ports with the real device. The app contains no manufacturer pictures; users add their own.

## Data
`/data/state.json`, one older copy (`.bak`), the copy from before the last restore, and `photos/`.

## Tests
    python3 test/test_server.py
    python3 test/test_discovery.py
    node --test test/test_model.mjs
