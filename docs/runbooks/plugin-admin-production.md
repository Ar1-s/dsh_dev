# Production integration runbook: plugin administration

Status: pre-deployment runbook for the v1 intranet server. This document does
not deploy anything by itself. It is executed by an operator with host access
during a maintenance window, after the release has passed local acceptance.

Scope: integrate `@local/dsh-plugin-admin` into the production image and
profile, verify the admin API, token, audit, client sync, and seed refresh, and
roll back if needed. Runtime install/remove, bundle-level operations, per-user
policy, and SSO stay out of scope (spec §20.1). Authoritative contracts:
`docs/specs/v1-intranet-server.md` §5.2, §5.3, §11.2-§11.5, §20;
`plugins/dsh-plugin-admin/README.md`; local evidence in
`docs/acceptance/plugin-admin-t6.md`.

## 0. What changes

- The production image installs `plugins/dsh-plugin-admin` at build time into
  the `web` profile seed. The package is `@local/dsh-plugin-admin@0.1.0`, with
  a bundle patch row `id: plugin-admin`.
- The image seed fingerprint changes. On first boot the entrypoint backs up the
  old profile, copies the new seed, restores the user `cordis.patch.yml`, and
  drops privileges to uid/gid 1000.
- DSH gains `GET /api/admin/plugins` and
  `POST /api/admin/plugins/toggle`, owner-authenticated plus
  `X-Admin-Token`, and an append-only JSONL audit file.
- No bundle install/remove endpoint and no runtime package installation are
  added.

## 1. Preconditions

Do not start the window until every item is true.

- [ ] Host is Linux x86_64 with Docker Engine and Compose v2.20+.
- [ ] Caddy is configured per spec §5.4; only Caddy publishes 80/443; DSH
      publishes no host port.
- [ ] `dsh-home`, `dsh-workspace`, and `caddy-data` exist with the spec §11.2
      ownership; the container root filesystem is read-only.
- [ ] `DEEPSEEK_API_KEY` and `DSH_PLUGIN_ADMIN_TOKEN` are available from a
      secret source, not from a committed file. The token is at least 32
      characters; production uses `openssl rand -hex 32`.
- [ ] `.env` (or the secret template) is mode `0600`, owned by the deploy
      operator, ignored by git, and not printed into shared logs.
- [ ] `/srv/dsh/backups` is mounted, has room for three volumes plus the
      retention set, and the last restore drill is within one quarter.
- [ ] The release commit passed `node deploy/sandbox/sandbox.mjs verify` on the
      same source; the acceptance log is attached to the change record.
- [ ] The candidate image was built from that commit, tagged
      `<DSH_VERSION>-<git short rev>`, and its OCI revision label matches.
- [ ] At least the previous image tag is still present locally, and a rollback
      volume snapshot will be taken before the switch (section 3).
- [ ] The maintenance window, owner, and rollback decision-maker are named;
      users have been told about the short service interruption.
- [ ] Docker access is restricted to the operator group. Anyone who can run
      `docker inspect` or `docker exec` can read the token and the volumes.

## 2. Build the image (before the window)

In the release build, on top of spec §5.2:

1. Copy the plugin and install it at build time, pinned to the local path:

   ```dockerfile
   COPY plugins/dsh-plugin-admin /opt/plugins/dsh-plugin-admin
   RUN dsh plugin --profile web add file:/opt/plugins/dsh-plugin-admin --save-exact
   ```

2. Keep the plaintext guard over `/opt/plugins`, and extend the
   floating-version assertion so it covers `@local/dsh-plugin-admin` as well
   as the other local plugins.
3. Ensure the seed fingerprint includes the build revision or the plugin file
   hashes. The spec requires `BUILD_REVISION` for exactly this reason; a
   rebuild with changed plugin bytes but an unchanged fingerprint would leave
   the old profile on the volume.
4. Approve the native install scripts (`koffi`, `node-pty`,
   `@deepseek-ai/dsh-subprocess-local`, `protobufjs`) and verify they load;
   do not treat the npm warning as a pass (§5.2).
5. Do not bake the token, the API key, or any `.env` value into the image.

Build-time acceptance: the image starts in staging and lists the admin row.
The build machine's registry access is not part of the running container.

## 3. Pre-flight: snapshot and staging

Run in the deployment directory (Compose project `dsh-intranet`; confirm the
actual volume names with `docker volume ls | grep dsh-intranet`).

1. Record the current state:

   ```sh
   docker compose ps
   docker image inspect "$(docker compose config --images | grep dsh)" \
     --format '{{.RepoTags}} {{index .Config.Labels "org.opencontainers.image.revision"}}'
   docker volume ls | grep dsh-intranet
   ```

2. Copy the deploy directory and `.env` to a timestamped operator directory
   (mode `0700`) so the compose file, Caddyfile, and current image tag are
   recoverable. Do not put the token into the change record.
3. Take a full pre-upgrade snapshot of `dsh-home`, `dsh-workspace`, and
   `caddy-data` using the §11.5 command. Record the timestamp and verify the
   archive is non-empty and readable:

   ```sh
   ts=$(date -u +%Y%m%dT%H%M%SZ)
   docker run --rm \
     -v dsh-intranet_dsh-home:/src/home:ro \
     -v dsh-intranet_dsh-workspace:/src/ws:ro \
     -v dsh-intranet_caddy-data:/src/caddy:ro \
     -v /srv/dsh/backups:/dst \
     alpine:3.20 sh -c "cd /src && tar czf /dst/dsh-${ts}.tgz home ws caddy"
   ls -lh "/srv/dsh/backups/dsh-${ts}.tgz"
   ```

4. Staging: start the same Compose stack against snapshot copies (or a staging
   host) with the candidate image. Run the §12 assembly, login, upload, and
   download smoke, then the plugin checks in section 6. Proceed only if staging
   is green.

## 4. Deploy the image and seed refresh

1. Announce the start of the window and stop accepting new critical work.
2. Load or pull the candidate image. Verify its digest matches staging.
3. Point `.env` at the new tag:
   `DSH_IMAGE=dsh-intranet:<DSH_VERSION>-<git short rev>`. Keep the old value
   in the operator copy.
4. Recreate:

   ```sh
   docker compose up -d --wait
   docker compose logs --since 10m dsh | grep -E 'profile seed refreshed|binding dsh|missing|skipping profile bundle|startup failed'
   ```

   Expected: no `missing` / `skipping profile bundle` / `startup failed`;
   `profile seed refreshed (<ts>)` appears when the fingerprint changed;
   `binding dsh to <ip>:3080` appears once.
5. Verify the seed layer and the preserved user patch:

   ```sh
   docker compose exec dsh sh -c 'cat /data/dsh-home/profiles/web/.seed-id; ls -1dt /data/dsh-home/profiles/web.bak-* 2>/dev/null | head -5'
   docker compose exec dsh sh -c 'stat -c "%a %u:%g" /data/dsh-home/profiles/web/cordis.patch.yml'
   docker compose exec dsh sh -c 'cat /data/dsh-home/profiles/web/cordis.patch.yml'
   ```

   Requirements: at most three `web.bak-*` directories; the patch file is
   present and owned by `1000:1000`; the toggles that were off before the
   upgrade are still off. The entrypoint does not recursively chown user
   files, so do not "fix" ownership recursively.

6. If the seed refresh does not appear although the image is new, stop and
   check the fingerprint (`BUILD_REVISION` / plugin hashes). Do not hand-edit
   the profile on the volume; that defeats the seed contract.

## 5. Token generation, injection, and rotation

First deployment:

1. Generate a token on the host (do not paste it into a shell history that is
   logged):

   ```sh
   install -d -m 0700 /srv/dsh/secrets
   openssl rand -hex 32 > /srv/dsh/secrets/dsh-plugin-admin-token
   chmod 600 /srv/dsh/secrets/dsh-plugin-admin-token
   ```

2. Inject it as `DSH_PLUGIN_ADMIN_TOKEN` through the deployment secret
   mechanism (Compose `env_file` or the secret store used by the host). Do not
   commit it and do not put it on a command line that is visible in the process
   list.
3. Recreate DSH so the environment changes, then run section 6. Missing or
   short token is fail-closed: the admin API answers `503
   admin-token-unconfigured` while DSH itself keeps serving.

Rotation (planned change, short downtime):

1. Generate token B and write it to the secret source. Keep a protected copy
   of token A at `/srv/dsh/secrets/dsh-plugin-admin-token.a` until the rotation
   is verified (the secret source itself now holds only B).
2. Recreate: `docker compose up -d --wait` (an environment change recreates
   the container).
3. Run section 6 step 1 once to establish `/tmp/dsh.cookies`, then verify both
   tokens explicitly:

   ```sh
   TOKEN_A=$(cat /srv/dsh/secrets/dsh-plugin-admin-token.a)
   TOKEN_B=$(cat /srv/dsh/secrets/dsh-plugin-admin-token)
   for t in "$TOKEN_A" "$TOKEN_B"; do
     curl --cacert /etc/ssl/certs/dsh-root.crt -sS -b /tmp/dsh.cookies \
       -o /dev/null -w '%{http_code}\n' \
       -H "X-Admin-Token: $t" https://dsh.lan/api/admin/plugins
   done
   ```

   Expect `401` then `200`; the `200` body still has `protocol: 1` and a
   non-empty `plugins` array. Then check that the audit file appended records
   for token B and still contains the token A records:

   ```sh
   docker compose exec -T dsh sh -c \
     'f=$(ls -1t /data/dsh-home/logs/plugin-admin-audit-*.jsonl | head -1); tail -n 4 "$f"'
   ```

   The newest records carry a different `actor` value from the older ones.
4. Failure-close check: in staging (not production), unset the token, recreate,
   confirm login and the UI still work and the admin API returns `503`.
5. If anything fails: restore token A, recreate, and verify A works again.
   Rotation only appends new audit records; it does not rewrite the old ones.
6. There is no dual-token overlap: rotating is a recreate, so users see a short
   interruption. Do not attempt a hot swap; the plugin reads the environment
   per request, but the container must be recreated for a new value.

## 6. Post-deploy verification

Treat the login URL token from the DSH log as a credential: do not paste it into
the change record or chat. Use a protected cookie jar.

1. Login and TLS:

   ```sh
   url=$(docker compose logs dsh | sed -n 's/.*dsh web:[[:space:]]*\(http[^ ]*token=[^ ]*\).*/\1/p' | tail -1)
   curl --cacert /etc/ssl/certs/dsh-root.crt -sS -c /tmp/dsh.cookies -o /dev/null -w '%{http_code}\n' "$url"
   curl --cacert /etc/ssl/certs/dsh-root.crt -sS -o /dev/null -w '%{http_code}\n' https://dsh.lan/
   ```

   Expect `303` or `200` for login and a normal app/redirect response for the
   root. A `401` is fine for the root before login; a connection/TLS error is
   not.

2. Admin list (replace `$TOKEN` from the protected secret; never echo it):

   ```sh
   curl --cacert /etc/ssl/certs/dsh-root.crt -sS -b /tmp/dsh.cookies \
     -H "X-Admin-Token: $TOKEN" https://dsh.lan/api/admin/plugins \
     | jq '{protocol, plugins: [.plugins[] | {entryId, moduleName, enabled, readOnlyReason}]}'
   ```

   Require `protocol: 1`, a non-empty `plugins` array with the file-bridge and
   laser-report rows, and the admin row. The admin row belongs to `@local/dsh-plugin-admin`; do not toggle it.
   `readOnlyReason` rows are not togglable.

3. Negative checks (same cookie; safe):

   ```sh
   # wrong token -> 401
   curl --cacert /etc/ssl/certs/dsh-root.crt -sS -o /dev/null -w '%{http_code}\n' \
     -b /tmp/dsh.cookies -H 'X-Admin-Token: wrong' https://dsh.lan/api/admin/plugins
   # missing token -> 401
   curl --cacert /etc/ssl/certs/dsh-root.crt -sS -o /dev/null -w '%{http_code}\n' \
     -b /tmp/dsh.cookies https://dsh.lan/api/admin/plugins
   ```

4. Toggle one approved leaf row off and immediately on. Choose a row whose
   temporary disable is acceptable to the owner, with
   `readOnlyReason == null`, and never a core, management, or admin row:

   ```sh
   curl --cacert /etc/ssl/certs/dsh-root.crt -sS -b /tmp/dsh.cookies \
     -H "X-Admin-Token: $TOKEN" -H 'Content-Type: application/json' \
     -d '{"entryId":"<approved-entryId>","enabled":false}' \
     https://dsh.lan/api/admin/plugins/toggle | jq
   # then repeat with "enabled":true
   ```

   Require `ok: true`, `changed: true`, and a known `application`:
   `applied` (HMR page updates without reload) or `restart-required` (schedule
   the restart; do not claim a hot update). A second identical call must return
   `changed: false`. Sibling rows must keep their state.

5. Audit:

   ```sh
   docker compose exec -T dsh sh -c 'f=$(ls -1t /data/dsh-home/logs/plugin-admin-audit-*.jsonl | head -1); stat -c "%a %u:%g" "$f"'
   docker compose exec -T dsh sh -c 'f=$(ls -1t /data/dsh-home/logs/plugin-admin-audit-*.jsonl | head -1); tail -n 1 "$f"' | jq .
   ```

   Require mode `600`, uid:gid `1000:1000`, valid JSONL, one record per
   admitted toggle, an actor fingerprint, and no token anywhere. Rejected
   requests must not add a record.

6. Native page and client sync: open the Plugins page, confirm both local
   packages and their rows, and confirm a UI row toggle from the API removes
   the entry without a full page reload when `application` is `applied`.
   If it reports `restart-required`, plan the restart instead.

7. Caddy/log hygiene: confirm the access log does not contain
   `?token=`, and that the DSH log's startup URL is access-controlled. The
   startup URL is a login credential.

8. Record the results (list rows, toggle entryId, application, audit excerpt
   without secrets, image digest) in the change record.

## 7. Rollback

Rollback is the previous image tag **plus** the pre-upgrade volume snapshot,
not just a tag change (spec §11.4). Files created after the snapshot are not
recovered by the snapshot rollback; recover them individually if needed.

Triggers: health/loop fails; login broken; admin API 500/503 with a valid
token; seed refresh missing or profile corrupt; expected rows missing; UI
broken; audit not writable after repair; Caddy/TLS broken by the change.

Steps:

1. Announce rollback; stop DSH to stop writes:

   ```sh
   docker compose stop dsh
   ```

2. Restore the operator copy of the deploy directory and `.env`, including the
   previous `DSH_IMAGE` tag and the previous token if the rotation is the
   cause.
3. Stop Caddy as well before touching `caddy-data`:

   ```sh
   docker compose stop caddy
   ```

4. Remove the stopped containers and the network so the volumes are no longer
   in use; this keeps the named volumes:

   ```sh
   docker compose down
   ```

5. Restore the three volumes from the pre-upgrade archive. **Delete only the
   named production volumes after verifying their names**; never run
   `docker system prune`, image prune, or volume prune:

   ```sh
   docker volume rm dsh-intranet_dsh-home dsh-intranet_dsh-workspace dsh-intranet_caddy-data
   docker volume create dsh-intranet_dsh-home
   docker volume create dsh-intranet_dsh-workspace
   docker volume create dsh-intranet_caddy-data
   for pair in home:dsh-intranet_dsh-home ws:dsh-intranet_dsh-workspace caddy:dsh-intranet_caddy-data; do
     member=${pair%%:*}
     volume=${pair#*:}
     docker run --rm \
       -v "${volume}:/dst" -v /srv/dsh/backups:/src:ro \
       alpine:3.20 sh -c "tar xzf /src/dsh-${ARCHIVE}.tgz -C /dst --strip-components=1 ${member}"
   done
   ```

   (`ARCHIVE` is the timestamp from section 3; `member` is the directory name
   inside the archive, `volume` is the Docker volume. Confirm the volume names
   with `docker volume ls` and the archive members with
   `tar tzf` before running the loop.)
6. Start the previous image:

   ```sh
   docker compose up -d --wait
   docker compose logs --since 10m dsh | grep -E 'binding dsh|seed refreshed|startup failed'
   ```

   The old image may refresh the seed again (its fingerprint differs from the
   restored profile); that is expected. Its `cordis.patch.yml` is the restored
   user patch, so the toggle states come back.
7. Run the same section 6 verification: login, two local plugins and rows, old
   sessions/files visible, upload/download if file bridge is in scope, admin
   list 200, one approved toggle off/on, audit record, no token in logs.
8. Record rollback reason, image tag, archive timestamp, and verification
   result. Keep the failed image for diagnosis; do not delete the snapshot.

## 8. After the window

- Take a post-upgrade full snapshot of the three volumes and store it with the
  pre-upgrade one.
- Keep at least the previous three image tags; do not prune images or volumes
  on production.
- Backup schedule: daily incremental plus weekly full, 7 days plus 4 weeks;
  upgrade snapshots are extra; restore drill quarterly.
- Monitor volume usage (80% warning), audit file growth, and DSH/Caddy log
  rotation (json-file 10 MB x 5).
- Protect the audit file and backups: they contain session and plugin state;
  encrypt backups and restrict host access.
- Record the image digest, the token rotation record (fingerprint only), the
  verification result, and any residual risk in the change record. If this is
  the last implementation ticket for the spec, the spec owner completes #15
  through the issue UI after the deployment review.

## 9. Failure reference

| Symptom | Likely cause | Action |
| --- | --- | --- |
| `503 admin-token-unconfigured` | token unset, empty, or shorter than 32 chars | set the secret, recreate; DSH itself is fine |
| `401 admin-token-invalid` | wrong header or stale cookie | re-login; read the token from the secret source |
| `409` on toggle | row is read-only (`management-required` / `unaddressable`) | do not bypass; use the native page or another row |
| `404` on toggle | entryId renamed or removed by the new seed | refresh the list; do not guess keys |
| `500` from list/toggle | inventory read failed or native call threw | check DSH logs; roll back if persistent |
| seed refresh not logged on a new image | fingerprint unchanged; build did not include the revision/plugin bytes | rebuild correctly; do not hand-edit the profile |
| startup fails: missing local plugin | image/seed incomplete or `file:` path wrong | roll back; fix the build |
| toggle returns `restart-required` | no HMR or release change | schedule the restart; state is already persisted |
| UI does not update after toggle | page in restart-required state or HMR disabled | reload/restart in the window; do not claim a hot update |
| audit file missing or not growing | permission, disk, or path override | toggle still works (best effort); fix before accepting |
| audit contains a token | contract violation | stop, rotate the token, preserve the file, investigate |
| Caddy access log contains `?token=` | proxy logging misconfigured | fix the access log before exposing the host |

## 10. Explicit non-goals

- No production deployment is performed by T6 or by this document's authoring.
- No runtime install/remove, bundle-level toggle, per-user policy, or SSO.
- No promise of downgrade compatibility: sessions only move forward; a rollback
  uses the snapshot, and credentials require `version: 1` (spec §11.3).
