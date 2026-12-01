# Passkey authentication

Passkey ceremonies run at the origin configured by `BETTER_AUTH_URL`, with its
hostname as RP ID. Registration and authentication request user verification
(UV), and server hooks reject an assertion or registration without UV. The
central site's RP ID is never shared with a consumer's local session or DPoP key.

## Registration and sign-in

The login page offers discoverable Passkey sign-in. When an email address or password challenge selects an account, the server checks that the credential belongs to that account. A verified Passkey can satisfy both login steps in one ceremony.

The first Passkey on a new account requires a verified registration application in the browser that started it. On an existing account, adding, renaming or removing a key requires personal sudo. Key creation uses a one-time server challenge bound to the application or session. The server writes the first credential, account and ordinary session together.

## Managing credentials

Personal sudo lasts 15 minutes from successful verification. A new assertion at `/security/passkey/options` and `/security/passkey/complete` binds elevation to the current user, session and purpose. Sensitive administrative operations use their own five-minute proof.

- First strong factor. Rotate all central sessions and OAuth renewal credentials, issue an ordinary session to the current browser and show the initial recovery codes once.
- Additional strong factor or normal TOTP replacement. Keep sessions, OAuth renewal credentials and the existing recovery codes. Verify the new TOTP enrollment before replacing the current secret.
- Password management. A verified Passkey in sudo allows setting a first password or changing an existing one. Passwords must contain at least 15 characters and pass the breach check. Password sign-in then requires a second factor. An ordinary user can also remove the password after Passkey verification.
- Factor removal. Rotate old credentials and return the current browser to an ordinary session. A password-only downgrade requires an explicit confirmation from an ordinary user with an existing strong factor. An account without a password must retain a Passkey.

## Lost authenticators

A password holder can present one recovery code at the second step to enter personal sudo and replace the lost authenticator. A Passkey-only account verifies its current email address and redeems one recovery code for a 15-minute grant to bind a replacement. Successful binding revokes the original keys, sessions, renewal credentials and previous code group. The first login using the new key delivers fresh recovery codes.

Recovery codes are individually salted and hashed. Each code is consumed once. The security page shows the remaining count and offers regeneration. Assisted recovery is described in the [administrator recovery guide](account-recovery.md).
