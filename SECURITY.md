# Security

Do not post credentials or personal camera data in public issues or pull requests.
Remove tokens, account email addresses, camera/device identifiers, private addresses,
pairing keys, cookies, and media URLs from logs before sharing them.

Use GitHub's private vulnerability reporting feature when it is available on this
repository. If it is unavailable, open an issue asking for a private reporting route
without including the vulnerability details or any secrets.

If a real credential has been shared publicly, revoke its access in the corresponding
service. Deleting a file or rewriting Git history does not revoke a credential.

Tests generate temporary TLS material and mock credentials at runtime. Do not commit
private keys or credential-shaped test values.
