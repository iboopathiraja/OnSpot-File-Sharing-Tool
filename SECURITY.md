# Security policy

## Supported versions

| Component | Version | Supported |
|-----------|---------|-----------|
| Android   | 3.1.x   | ✅        |
| Windows   | 2.4.x   | ✅        |
| Either    | protocol v1 (Android ≤ 2.x, Windows ≤ 2.1) | ❌ unencrypted, no longer accepted |

## Reporting a vulnerability

Please report vulnerabilities privately, not in a public issue. Use GitHub’s
**Report a vulnerability** button on the repository’s *Security* tab, or email the maintainer at
the address on the GitHub profile. Include the affected versions, steps to reproduce and the
impact you observed. You will get an acknowledgement within a few days, and a fix will be
coordinated with you before details are published.

## Threat model

OnSpot is designed for local networks you share with people you do not necessarily trust.

**Protected against**

- *Passive eavesdropping* on the LAN: every message travels inside TLS 1.2/1.3.
- *Impersonation and machine-in-the-middle*: the sender pins the receiver’s certificate
  fingerprint from discovery; pairing compares a 6-digit code derived from both fingerprints.
- *Unsolicited content*: unpaired devices can only send a pairing request.
- *Path traversal and overwrites*: file names are sanitised, reserved Windows names renamed,
  existing files never replaced.
- *Disk exhaustion*: files that would leave less than 256 MB free are refused.
- *Accidental execution*: executables and scripts ask before opening.

**Out of scope**

- A device that is already paired and then compromised can send content until it is unpaired.
- Discovery metadata (device name, avatar, fingerprint) is visible to anyone on the network.
- OnSpot Desk relies on adb. Anyone the phone has authorised for USB or Wireless debugging can
  already control it; OnSpot adds a random 32-byte session token per link and, on Wi-Fi, a TLS link
  pinned to a per-session certificate.
