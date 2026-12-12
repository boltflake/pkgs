# Security

For a packaging or CI vulnerability, report it privately through [GitHub Security Advisories](https://github.com/boltflake/pkgs/security/advisories/new). Include the affected commit, package, and configuration, and redact any personal tokens or credentials.

For a vulnerability in an upstream tool (`boat`, `agent-browser`, `coderabbit`, `freestyle`, `sail`, or `sprite`), report it through the upstream project's security process.

## Release verification keys

`keys/coderabbit-release.pem` pins the ECDSA P-256 public key distributed by `https://cli.coderabbit.ai/install.sh` (SPKI SHA-256: `1dc97df79b7150ffe59efad7486715351fd2b19df2322cc670f013021d3741a5`). The updater refuses any `coderabbit` release whose `SHA256SUMS.sig` does not verify against this key; see `MAINTAINING.md` for key rotation procedures.
