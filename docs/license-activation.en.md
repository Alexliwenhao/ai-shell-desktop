# License activation and issuance

AI Shell Desktop activation is **offline and machine-bound**. The application embeds a public key, the vendor keeps the matching private key, and each customer sends the machine code shown by the app to receive a signed activation code. No network request is involved.

> **The issuance tool is separate.** The License Admin console is its own `license-admin` project. It is not part of this repository, and it is never packaged with or installed alongside the application. This repository keeps only the application-side verification, activation window, and documentation. `license-admin/` below refers to that independent project.

## Design

- **Per-machine codes**: the machine code comes from the operating-system installation identity (Windows `MachineGuid`, macOS `IOPlatformUUID`, Linux `/etc/machine-id`), not a random file inside the app data directory. Resetting Desktop data does not change it.
- **Cannot be forged**: an activation code is an Ed25519-signed claim containing the machine code, license identifier, and expiry. The app only accepts codes signed by its embedded public key.
- **Offline**: no activation server is required, which suits private networks, offline customers, and overseas deployments.
- **Renewable**: when a code expires, the activation window returns; the customer sends the machine code again and you issue a new code.
- **Short codes**: a 12-character machine code without separators and an activation code around 119 characters.

## What the customer sees

A packaged build shows the activation window before the main application mounts:

1. The window displays the **machine code** (for example `DJTKJGW1AAV2`) with a copy button.
2. The customer sends that machine code to you.
3. You issue an activation code (`ASL2.…`) with the separate tool, choosing a number of days, a fixed expiry date, or perpetual.
4. The customer pastes the code and selects **Activate**.
5. The app verifies the signature, machine binding, expiry, and clock, then starts normally.

Closing the window or selecting **Quit** exits the app. An unlicensed process never reaches the Host or the main window.

## Separate issuance tool (license-admin project)

The tool lives in its own directory with its own `package.json`, source, UI, keys, and ledger. It does not import application source and is not part of the application package.

### Start

In the `license-admin` directory, double-click `start.cmd`, or run:

```bash
node src/admin-server.ts
```

The tool:

- reads `license-keys/private-key.pem` and `license-keys/ledger.json` in its own directory;
- binds to `127.0.0.1` only;
- prints a URL with a one-session token and opens the browser;
- prints the key fingerprint, public SPKI value, and ledger path.

### First-time keys

If no keys exist, run this in the `license-admin` directory:

```bash
node src/cli.ts keygen --out license-keys
```

This creates:

- `license-keys/private-key.pem`: **the signing key. Keep it offline and never commit or ship it.**
- `license-keys/public-key.pem`: PEM form for inspection.
- `license-keys/public-key.txt`: base64 SPKI value embedded in the app.

`license-admin/license-keys/` is ignored by that project's `.gitignore`. Back up the private key on offline media. If it is lost, existing licenses still verify (the embedded public key is unchanged), but no new codes can be signed.

Put the contents of `public-key.txt` into `DESKTOP_LICENSE_PUBLIC_KEY_SPKI` in the application source `shell-desktop/src/desktop-license-public-key.ts` (use the same value in `shell-desktop-beta`) and rebuild. The current application already embeds a pair with fingerprint `9339fafc99615dfb`.

### Console features

- **Issue codes**: paste the customer's machine code, enter customer/order and note, choose a validity mode (days, fixed date, or perpetual), and generate. The code is written to the local ledger before it is shown; a ledger write failure never hands you an unrecorded code.
- **Issuance records**: search by customer/machine/license ID, see active/expired/perpetual status, copy codes, and export JSON/CSV.
- **Verify codes**: check a machine code and activation code offline.
- **Key and ledger**: inspect the key fingerprint, public key, and ledger path, and reload the private key.

Options:

```bash
node src/admin-server.ts \
  --key license-keys/private-key.pem \
  --ledger license-keys/ledger.json \
  --port 0 \
  --no-open
```

| Option | Meaning |
| --- | --- |
| `--key <file>` | Private key path, default `license-keys/private-key.pem` |
| `--ledger <file>` | Ledger path, default `license-keys/ledger.json` |
| `--port <n>` | Port, default an available local port |
| `--no-open` | Do not open the browser |

### Command-line issuance

In the `license-admin` directory:

```bash
node src/cli.ts issue --key license-keys/private-key.pem \
  --machine "DJTKJGW1AAV2" \
  --customer "Example Customer" \
  --days 365
```

Use `--expires 2027-12-31` for a fixed expiry or `--perpetual` for no expiry. `--customer` is recorded in your ledger/output only and is not embedded in the signed code, which keeps the code short.

Verify offline:

```bash
node src/cli.ts verify --key license-keys/public-key.pem \
  --machine "DJTKJGW1AAV2" \
  --code "ASL2...."
```

### Tests

```bash
node --test test/admin-server.test.mjs
```

## Activation code format

A code looks like:

```text
ASL2.<base64url(payload || signature)>
```

- `payload` is 21 bytes: 1 byte version, 8 bytes machine code, 8 bytes license ID, 4 bytes expiry (Unix seconds; 0 means perpetual).
- `signature` is 64 bytes: Ed25519 over a fixed ASCII prefix and the payload.
- The whole code is around 119 characters. Customer details and issue time stay in the separate tool's local ledger and are not part of the signed payload.
- The license ID is 16 lowercase hexadecimal characters and can be aligned with your order system.
- The code can be pasted as one block; spaces and line breaks are ignored during normalization.

## Runtime behavior

- Packaged builds (`app.isPackaged === true`) always require a valid code.
- Development builds skip the window unless explicitly enabled:

  ```powershell
  $env:DSH_DESKTOP_LICENSE_ENFORCE = "1"; corepack yarn dev
  ```

- The code is stored under Electron's userData directory:
  - Windows: `%APPDATA%\AI Shell Desktop\license\activation.key`
  - macOS: `~/Library/Application Support/AI Shell Desktop/license/activation.key`
  - Linux: `~/.config/AI Shell Desktop/license/activation.key`
- `last-seen.json` next to it detects clock rollback. Normal clock corrections within 24 hours are allowed; larger rollbacks are rejected until the clock is corrected.
- Every startup revalidates. Reinstalling the app or clearing Desktop data does not bypass the check.
- If the operating-system machine identity cannot be read, the app shows an error and exits instead of displaying a fallback code that might change.

## Security boundaries

This is **offline copy protection**, not unbreakable DRM:

- It prevents copying a code to another machine and prevents editing the signed claims.
- It cannot stop someone from patching the Electron front-end to skip the check; every offline desktop license has this limitation.
- It cannot revoke an already-issued perpetual code. For stronger control, issue shorter terms (for example 90 or 365 days) and keep a customer ledger.
- The machine code depends on the OS installation identity. Reinstalling or cloning the OS, or replacing the mainboard, can change it and require a new code.
- Clock-rollback detection is best-effort: deleting `last-seen.json` bypasses that check, but the signature and expiry still apply.

## Troubleshooting

**The customer says the code is invalid**

- Confirm the complete single-line `ASL2.…` code was sent without truncation.
- Confirm the machine code matches the one in the customer's window (input is case-insensitive, but the signed value is canonical).
- Check it in the separate tool's Verify page or with `node src/cli.ts verify …`. `machine-mismatch` means the code was issued for another machine; `expired` means the term has ended.

**The customer changed computers**

Open the app on the new machine, copy the new machine code, and issue a new code. The old code will not work there.

**Need to change the customer or term**

The code is signed and cannot be edited. Issue a new code; customer details only affect your ledger.

**Rotating keys**

Run `keygen --force` in the separate tool, update the application's `desktop-license-public-key.ts`, rebuild, and reissue every active license with the new private key. Older app versions still trust only the old public key.

## Code map

| Path | Purpose |
| --- | --- |
| `shell-desktop/src/desktop-license-codec.ts` | ASL2 format and Ed25519 verification on the application side |
| `shell-desktop/src/desktop-machine-code.ts` | OS machine identity collection with retries and fail-closed behavior |
| `shell-desktop/src/desktop-license.ts` | Local state, expiry and clock guard, enforcement policy |
| `shell-desktop/src/license-window.ts` | Pre-startup activation window |
| `shell-desktop/src/native-ui/license/` | React activation surface |
| `license-admin/` (separate project, not in this repository) | GUI console, CLI, private key, ledger |

The separate project's `src/license-codec.ts` is the signing-side copy of the application codec. When the format changes, update both sides and cross-verify.
