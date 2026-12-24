# OnSpot wire protocol · version 2

Every OnSpot client, Android or Windows, speaks this protocol. Version 2 adds mutual TLS and
device pairing on top of the original framing, so a third-party client is still a small amount of
work: one TLS socket per message and a handful of message types.

> Version 1 (plain TCP, no `fp` in discovery) is no longer accepted. Clients show such devices as
> *needs update* and refuse to connect to them.

## 1. Identity

Each installation creates, on first run, an **EC P-256 key pair and a self-signed X.509
certificate**. It is stored privately (`identity.json` in the app-data folder on Windows,
no-backup storage on Android) and never leaves the device.

```
fingerprint (fp) = lower-case hex SHA-256 of the DER-encoded certificate   // 64 chars
```

The fingerprint *is* the device identity. Names and IP addresses are display hints only.

## 2. Discovery

Clients advertise and browse in two ways at once and merge the results by fingerprint.

### mDNS / DNS-SD

| Field             | Value                                                   |
|-------------------|---------------------------------------------------------|
| Service type      | `_onspot._tcp`                                          |
| Service name      | `OnSpot_<device name>`                                  |
| Port              | TCP port the device accepts TLS connections on          |
| TXT `v`           | `2`                                                     |
| TXT `fp`          | certificate fingerprint                                 |
| TXT `avatarIndex` | built-in avatar, `1`–`11`                               |
| TXT `ah`          | *(optional)* id of a custom profile photo, see `AVATAR` |

TXT records are updated in place when the profile changes, so listen for TXT updates and not only
for new services.

### UDP fallback · port 45454

Many routers and phone hotspots drop multicast, so devices also exchange JSON datagrams
(≤ 1 KB) on UDP **45454**:

```json
{ "app": "onspot", "v": 2, "t": "probe", "id": "…", "name": "Pixel 8",
  "avatar": 5, "port": 50123, "fp": "3f9c…", "ah": "" }
```

| `t`        | Meaning                                                                 |
|------------|-------------------------------------------------------------------------|
| `probe`    | “Who’s there?” Broadcast to the subnet and swept across its hosts.      |
| `announce` | Unicast reply to a probe, with the sender’s details.                    |
| `bye`      | The sender is leaving; drop it now instead of waiting for it to expire. |

Ignore packets whose `app` is not `"onspot"`. A device not heard from for 26 s is offline.

## 3. Transport

Each message is sent on **its own TLS 1.2/1.3 connection** to the receiver’s port.

- Both sides present their certificate (mutual TLS). Certificates are self-signed, so chain
  validation is replaced by **fingerprint pinning**.
- The sender pins the `fp` it learned from discovery. If the receiver presents a different
  certificate, the handshake is aborted before any data is written.
- The receiver identifies the sender by the fingerprint of its client certificate.
- The receiver closes the connection once it has read the whole message.
- Connections idle for **30 s** are dropped and partial files deleted.

## 4. Framing

Inside the TLS stream, all integers are big-endian. Strings use Java’s
`DataOutputStream.writeUTF`: a `uint16` byte length followed by *modified* UTF-8 (NUL as `C0 80`,
supplementary characters as two 3-byte surrogates).

```
int32   type
…       payload
```

| type | Name                 | Payload                                        | Accepted from    |
|-----:|----------------------|------------------------------------------------|------------------|
| 0    | `FILE`               | `UTF name`, `int64 size`, `size` raw bytes     | paired devices   |
| 1    | `TEXT`               | `UTF text`                                     | paired devices   |
| 2    | `CLIPBOARD`          | `UTF text`                                     | paired + sync on |
| 3    | `CLIPBOARD_REQUEST`  | `UTF "request"`                                | paired devices   |
| 4    | `CLIPBOARD_RESPONSE` | `UTF "true"` \| `UTF "false"`                  | paired devices   |
| 5    | `PAIR_REQUEST`       | `UTF sender name`                              | anyone           |
| 6    | `PAIR_RESPONSE`      | `UTF "true"` \| `UTF "false"`                  | anyone           |
| 7    | `UNPAIR`             | `UTF` (ignored)                                | paired devices   |
| 8    | `AVATAR`             | `UTF id`, `int64 size`, JPEG bytes (≤ 256 KB)  | paired devices   |

`writeUTF` limits text and clipboard payloads to **65,535 encoded bytes**. `AVATAR` is only sent
to peers that announce an `ah` field; receivers must skip unknown types rather than fail.

## 5. Pairing

```
A ──PAIR_REQUEST("Laptop")──▶ B        both screens show the same 6-digit code
A ◀──PAIR_RESPONSE("true")─── B        B's user confirmed that the codes match
```

The code is derived from both fingerprints, so a machine-in-the-middle cannot reproduce it:

```
a, b   = sort([fpA, fpB])                         // lower-case hex strings
digest = SHA-256(UTF-8(a + b))
code   = uint32_be(digest[0..4]) mod 1 000 000    // zero-padded to 6 digits
```

After pairing, both devices store each other’s fingerprint. Anything other than `PAIR_REQUEST` /
`PAIR_RESPONSE` from an unpaired fingerprint is rejected. `UNPAIR` removes the stored peer and
turns clipboard sync off.

## 6. Clipboard sync

```
A ──CLIPBOARD_REQUEST──▶ B        B asks its user
A ◀─CLIPBOARD_RESPONSE── B        "true" enables sync for this pair
A ◀──────CLIPBOARD──────▶ B       each side sends its clipboard when it changes
```

Approval is bound to the fingerprint it was granted to. Either side may stop at any time by no
longer sending and ignoring incoming `CLIPBOARD` messages.

## 7. Receiving files safely

Not part of the wire format, but every OnSpot client enforces it:

- Strip any path from the file name and rename reserved Windows names (`CON`, `NUL`, …).
- Never overwrite: `photo.jpg` becomes `photo (1).jpg`.
- Refuse a file that would leave less than 256 MB free on the target disk.
- Ask before opening executables and scripts (`.exe`, `.bat`, `.ps1`, `.lnk`, …).

---

OnSpot Desk (the phone desktop over adb) uses a separate protocol, **ODP/1**, described in
[DESK.md](DESK.md).
