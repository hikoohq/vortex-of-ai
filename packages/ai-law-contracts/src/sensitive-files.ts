const sensitiveNames = new Set([
  "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "id_ecdsa_sk", "id_ed25519_sk",
  ".npmrc", ".pypirc", ".netrc", ".git-credentials",
]);

export function isSensitiveTransferFilename(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (/^\.env(?:\..+)?$/.test(lower)) return !/^\.env\.(?:example|sample|template|defaults|dist)$/.test(lower);
  return sensitiveNames.has(lower) || /\.(?:pem|key|p12|pfx|p8|ppk|jks|keystore)$/.test(lower);
}
