# Issue SonarQube: attività

Per ogni file: valutare tutte le issue aperte, aggiungere test per le modifiche
comportamentali, correggere quelle valide e registrare le eccezioni motivate.
Verifica: test pertinenti e `npm run typecheck`; ai checkpoint anche `npm test`,
`npm run lint` e `npm run build`.

## Critiche
- [ ] `src/plugin/notify.ts`
- [ ] `src/index.ts`
- [ ] Checkpoint: verifiche complete

  Le sei segnalazioni critiche sono state affrontate localmente; conferma
  SonarQube ancora necessaria. Restano altre issue nei due file.

## Adattatori
- [ ] `src/adapters/ci-ops.ts`

  Membri immutabili marcati `readonly`; restano le altre segnalazioni nel file.
- [ ] `src/adapters/operations.ts`
- [ ] `src/adapters/git.ts`
- [ ] `src/adapters/github-issues.ts`
- [ ] `src/adapters/invokers.ts`
- [ ] `src/adapters/release.ts`
- [ ] `src/adapters/tracker-ops.ts`
- [ ] `src/adapters/checks.ts`
- [ ] `src/adapters/local-md.ts`
- [ ] Checkpoint: verifiche complete

## Engine
- [ ] `src/engine/engine.ts`
- [ ] `src/engine/types.ts`
- [ ] `src/engine/ledger.ts`
- [ ] `src/engine/plan.ts`
- [ ] `src/engine/capture.ts`
- [ ] `src/engine/container.ts`
- [ ] `src/engine/board.ts`
- [ ] `src/engine/explore.ts`
- [ ] Checkpoint: verifiche complete

## Plugin
- [ ] `src/plugin/doctor.ts`
- [ ] `src/plugin/setup.ts`
- [ ] `src/plugin/worker.ts`
- [ ] `src/plugin/runtime.ts`
- [ ] `src/plugin/tools.ts`
- [ ] `src/plugin/watchdog.ts`
- [ ] `src/plugin/check-replay.ts`
- [ ] `src/plugin/init.ts`
- [ ] `src/plugin/gate.ts`
- [ ] `src/plugin/run-status.ts`
- [ ] `src/plugin/router.ts`
- [ ] `src/plugin/store.ts`
- [ ] Checkpoint: verifiche complete

## Altri file
- [ ] `src/config/redact.ts`
- [ ] `src/config/validate.ts`
- [ ] `src/config/migrate.ts`
- [ ] `src/repos/scan.ts`
- [ ] `src/repos/match.ts`
- [ ] `src/template/route.ts`
- [ ] `scripts/setup-screens.ts`
- [ ] `scripts/test-changed.ts`
- [ ] `scripts/test-suite.ts`
- [ ] `test/support/fakes.ts`
- [ ] `.github/workflows/ci.yml`
- [ ] `.github/workflows/release.yml`
- [ ] Checkpoint: verifiche complete e nuova analisi SonarQube
