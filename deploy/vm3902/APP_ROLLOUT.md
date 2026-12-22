# App-only (image-only) rollout on the existing VM3902 stack

Use this to move the running bot to a new reviewed image, for example the current
`pr66-d94d0530` image to the PR #67 candidate. The rollout changes nothing else:
- the live Compose chain stays as it is: base plus every existing overlay (runtime, support development, gateway,
  board, workspace);
- the existing systemd drop-ins and their checks stay;
- all mounts (owner-read module, workspace binding, durable nonce, development credential and certificate), Mongo,
  networks and private listeners stay;
- no ingress, ports, paths or credentials are added.

This is code plus a procedure. It does not authorize a live change. Production activation stays behind the
owner/dispatcher gates.

Precondition: the candidate and the running build must share the same deploy contract. For `d94d053 → 194d0e8`,
`git diff --stat d94d053 194d0e8 -- deploy docker Dockerfile package-lock.json` is empty. If deploy files differ,
this procedure does not apply.

## Pieces

| File | Role |
|---|---|
| `compose.app-image.yaml` | Layer appended **last**. It sets only `services.supportbot.image: ${SUPPORTBOT_APP_IMAGE:?}`. |
| `app-rollout.cjs` | Offline proof and read-only checks. It uses only Node built-ins, so it runs from any deployed tree. |
| `app-rollout.manifest.example.json` | Schema example with synthetic paths. The real manifest is operator-owned and lives outside the repository. |

### Operator manifest

The manifest is root-owned and must not be group- or other-writable. It contains no secrets:
- `compose_global_args`: the exact live `--project-name` plus the ordered `--file` chain, copied from
  `systemctl show -p ExecStart`;
- `up_args` / `stop_args`: the live tails, which must include `--no-build --no-deps`;
- `environment`: the non-secret interpolation values that the live drop-ins set with `Environment=`, such as paths
  and origins. Credentials stay in the existing `.env` and secret files. Keys like `*PASSWORD*`, `MONGO_URI` and
  `*_TOKEN` are rejected;
- `current_image` and `candidate_image`: `{ref, id}`, where the id is the local `sha256:` image ID. The current
  image is the rollback image;
- `mounts`: the exact effective mounts of the running container, as `{type, source, target, read_only}`.

### What `app-rollout.cjs` proves

- **`plan` / `verify`:** it renders the live chain and the live chain plus the layer with `docker compose config`
  and checks:
  - the two models differ **only** in `services.supportbot.image`;
  - both models resolve exactly the manifest mounts, counting bind volumes and file-backed secrets/configs;
  - the live chain renders the manifest's original image;
  - both image refs resolve to the pinned IDs, so the rollback image must still exist;
  - errors name key paths only and never print values. Docker and parse errors print no details;
  - `plan` also inspects the running container, read-only: exactly one container, the original image ID, and the
    manifest mounts;
  - `verify` is the drop-in's `ExecStartPre`. It also requires the unit environment to equal the manifest's.
- **`render-dropin`:** prints an *additive* drop-in:
  - `Environment=SUPPORTBOT_APP_IMAGE=<candidate ref>`;
  - an appended `ExecStartPre` (existing checks are not reset);
  - `ExecStart` and `ExecStop` set to the identical live commands with one extra `--file` layer.
- **`check-unit current|candidate`:** reads `systemctl show most-support-bot.service -p ExecStartPre -p ExecStart -p Environment -p DropInPaths` from stdin. All four properties must be present.
  - `current`: ExecStart is exactly the live command, and no candidate-only setting is loaded: no `app-rollout.cjs`
    ExecStartPre, no `SUPPORTBOT_APP_IMAGE`, no `68-app-image.conf`.
  - `candidate`: ExecStart is the live command plus the layer, the drop-in is loaded, the image variable equals the
    manifest, and the verify ExecStartPre is appended last.
  - Run it after every `daemon-reload`.
- **`postcheck current|candidate`:** read-only `docker ps`/`inspect`. It checks one service container, the expected
  image ID and exactly the manifest mounts, and re-checks that both image refs still resolve to their pinned IDs.
- **Tag race:** no tag, retag, pull, load or image removal is allowed during the window. IDs are verified before
  (`plan`, `verify`) and after (`postcheck`). There are no new image paths or secrets.

## Procedure (operator, approved window; root; `cd /opt/most-support-bot`)

```sh
set -eu   # stop at the first failed check
umask 077
D=/root/most-support-bot-app-rollout; install -d -m 0700 "$D"
# 0. Candidate image: built and reviewed from the exact candidate SHA elsewhere, loaded with `docker load`.
#    Record both IDs; never remove or retag the current image.
docker inspect --format '{{.Image}}' most-support-bot-supportbot-1
docker image inspect --format '{{.Id}}' <current-ref> <candidate-ref>
# 1. Capture the live unit (non-secret) and write $D/manifest.json (root 0600) from it and from `docker inspect` Mounts.
systemctl show most-support-bot.service -p ExecStartPre -p ExecStart -p Environment -p DropInPaths > "$D/unit.before"
systemctl show most-support-bot.service -p Environment --value      # copy only non-secret interpolation values
systemctl show most-support-bot.service -p DropInPaths --value > "$D/dropins.before"
# 2. Add the two new files to the live tree (additive; no existing file changes).
install -m 0644 <reviewed-tree>/deploy/vm3902/app-rollout.cjs deploy/vm3902/app-rollout.cjs
install -m 0644 <reviewed-tree>/deploy/vm3902/compose.app-image.yaml deploy/vm3902/compose.app-image.yaml
# 3. Read-only proofs.
node deploy/vm3902/app-rollout.cjs check-unit "$D/manifest.json" current < "$D/unit.before"
node deploy/vm3902/app-rollout.cjs plan "$D/manifest.json"
node deploy/vm3902/app-rollout.cjs render-dropin "$D/manifest.json" > "$D/68-app-image.conf"
# 4. Switch (separately approved). The name must sort after every existing drop-in (65/66/67).
install -m 0644 "$D/68-app-image.conf" /etc/systemd/system/most-support-bot.service.d/68-app-image.conf
systemctl daemon-reload
systemctl show most-support-bot.service -p ExecStartPre -p ExecStart -p Environment -p DropInPaths | node deploy/vm3902/app-rollout.cjs check-unit "$D/manifest.json" candidate
systemctl restart most-support-bot.service       # existing ExecStartPre checks + app-rollout verify run first
node deploy/vm3902/app-rollout.cjs postcheck "$D/manifest.json" candidate
```

After the switch, run the bounded smoke checks without client notifications:
- health;
- owner-read `/internal/v1`;
- dev-test path;
- board origin;
- private listeners unchanged;
- one poller;
- no new published ports.

## Rollback (original image, standard mechanism)

```sh
set -eu   # do not restart if check-unit current fails
rm /etc/systemd/system/most-support-bot.service.d/68-app-image.conf
systemctl daemon-reload
# Mandatory: proves that no candidate-only ExecStartPre, image variable or drop-in survived the reload.
systemctl show most-support-bot.service -p ExecStartPre -p ExecStart -p Environment -p DropInPaths | node deploy/vm3902/app-rollout.cjs check-unit "$D/manifest.json" current
systemctl restart most-support-bot.service
node deploy/vm3902/app-rollout.cjs postcheck "$D/manifest.json" current   # mandatory, read-only
```

- Removing the drop-in restores the exact previous ExecStart. The chain then renders the original image ref, which
  `plan`/`verify` pinned to its ID.
- The two additive files may stay. They are inert without the drop-in.
- Keep the candidate image, Mongo data, the nonce store and `ainok_ticket_operations` for investigation.
