# License key encryption at rest

The `RuntimeConfig` row with `key = api_key` is encrypted with AES-256-GCM before it is stored. The encryption key is a separate, persistent 32-byte value, written as 64 hexadecimal characters in a file readable by the API container. It is never supplied through a Docker build argument or an environment variable. Only the **file path** may be set with `EVOLUTION_LICENSE_ENCRYPTION_KEY_FILE`; the default is `/run/secrets/evolution_license_key`.

## Before deploying this change

1. Back up the database and keep the backup access restricted. Back up the encryption key separately from the database. Never commit the key file, put its contents in `.env`, or paste it into a PR or logs.
2. Generate a random key once using a secret manager or `openssl rand -hex 32`, and mount it read-only at `/run/secrets/evolution_license_key` in every API container. All replicas of one installation must use the same key. Docker Compose secrets can provide this mount. Protect and retain the key for as long as encrypted database backups may need to be restored.
3. Restart the API. Startup requires a valid key file. When an existing plaintext license is read, the application rewrites that row in encrypted form before serving requests. New activations are encrypted when saved. A missing or wrong key stops startup or prevents activation; the API never substitutes an empty key.
4. Verify `/license/status`, authenticated API access, and a restart. Inspect only whether the stored value begins with `enc:v1:`; do not print the value itself.

This migration changes the stored format. An older API image cannot read the encrypted row. To roll back, restore the pre-migration database backup together with the older image, or perform a new manual license activation in a clean database. Keep the encryption key outside the image and document how operators recover it. Historical database backups and PostgreSQL WAL or MySQL binlogs may still contain the old plaintext value; apply your backup retention policy and rotate the license credential if historical exposure is a concern.

Key rotation is not automatic. Rotate by decrypting with the current key and re-encrypting with a new key in a controlled migration, after securing backups and coordinating all replicas. Do not replace the key file in place while the API is running.
