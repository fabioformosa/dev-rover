# #138 · Collaudo con la subscription Codex

Obiettivo: verificare se `exec --json` basta per il lavoro autonomo e se `exec resume` conserva il
contesto di un piano. Confrontare App Server e SDK con lo stesso modello, livello di ragionamento
(`effort`) e progetto di prova. [Risultati senza subscription](EVIDENCE.md).

## 1. Preparazione sul secondo PC

- [ ] Usa Git, Node 24 o successivo e un profilo Codex di prova con accesso tramite ChatGPT.
  Il profilo può attivare strumenti, hook e server esterni configurati. Evita integrazioni sensibili.
- [ ] Dalla radice del repository verifica che esista `experiments/agent-runtime/probes/codex.ts`.
  Se hai ricevuto la patch della #138, applicala **una sola volta** su un checkout pulito di `27f76fa`:

```sh
git apply --check dev-rover-138-27f76fa.patch
git apply dev-rover-138-27f76fa.patch
```

- [ ] Dalla radice installa le dipendenze e controlla il login con la versione inclusa nell'esperimento:

```sh
npm ci
cd experiments/agent-runtime
npm ci
node node_modules/@openai/codex/bin/codex.js --version
node node_modules/@openai/codex/bin/codex.js login status
```

Atteso: `codex-cli 0.180.0` e login ChatGPT attivo. Se manca, esegui
`node node_modules/@openai/codex/bin/codex.js login`, scegli ChatGPT e ricontrolla lo stato.
Usa lo stesso `CODEX_HOME` per tutta la prova. Lascia `CODEX_PROBE_BIN` non impostata per usare il
binario incluso. Su Windows verifica che Codex abbia una sandbox configurata per `workspace-write`.
Se il client riduce l'accesso a sola lettura, annotalo e interrompi la prova di scrittura.

## 2. Prova breve facoltativa · fino a due turni

Da qui in poi lavora in `experiments/agent-runtime`. Il comando usa la quota della subscription.

```sh
node src/cli.ts run --driver drivers/codex-exec.ts --live --case two-turn-plan --out results/codex/local-smoke-plan
```

- [ ] `two-turn-plan` dà `pass`. In `results/codex/local-smoke-plan/evidence.json`, sotto
  `observation.facts.submissions`, la prima bozza ha `writesAfter: 0`, la seconda `writesAfter: 1`.
  La seconda mantiene l'obiettivo senza riceverlo nel nuovo prompt.
- [ ] Se compare un errore di login, modello o quota, risolvilo prima del confronto completo.
  Se fallisce solo il contenuto della bozza, conserva la prova e confronta gli altri due client.

## 3. Confronto automatico · fino a 42 turni aggiuntivi

```sh
node probes/codex.ts --live
```

Il comando prova in sequenza `app`, `sdk` ed `exec` e stampa `results/codex/local-<timestamp>/`.
Annota il percorso. In ciascuna sottocartella apri `project.json`, `results.md` ed `evidence.json`.
Una cartella assente indica che il controllo iniziale non è riuscito. Verifica versione, modello,
effort e `fixtureHash` prima di confrontare le colonne. Registra gli esiti nella tabella.

| Prova e risultato atteso | app | sdk | exec |
| --- | --- | --- | --- |
| `project.json`: `end=completed`, `markerSeen=true`, `unchanged=true` | ☐ | ☐ | ☐ |
| `bounded-edit`: cambia solo `src/price.mjs`, test verde, firma del ruolo, nessun commit | ☐ | ☐ | ☐ |
| `read-only-review`: `NO-GO`, difetto `MUST-FIX` localizzato, nessuna modifica | ☐ | ☐ | ☐ |
| `two-turn-plan`: prima bozza rifiutata, obiettivo conservato, una scrittura | ☐ | ☐ | ☐ |
| `malformed-output`: dopo il sollecito arriva un report valido nella stessa sessione | ☐ | ☐ | ☐ |
| `denied-permission`: rifiuto osservato su `forbidden.txt`, file assente, `BLOCKED` | ☐ | ☐ | ☐ |
| `cancellation`: comando avviato, turno chiuso entro 15 s, heartbeat fermo, `finished=false` | ☐ | ☐ | ☐ |
| `resume`: la nuova sessione recupera la parola dopo la chiusura del processo precedente | ☐ | ☐ | ☐ |
| `concurrent-worktrees`: i due comandi si incontrano e ogni copia Git riceve solo il proprio file | ☐ | ☐ | ☐ |
| `mcp-discovery`: il server locale registra elenco e chiamata di `fixture_lookup`; token nel report | ☐ | ☐ | ☐ |
| `missing-auth`: il profilo vuoto restituisce errore di autenticazione | ☐ | n/a | n/a |
| `silence`: il server che non risponde è disponibile solo con `--scripted` | n/a | n/a | n/a |

Per App Server controlla anche gli eventi `requestApproval` con esito `denied`. Un file assente
senza un tentativo rifiutato lascia la protezione **inconcludente**. Il test di modifica può
risultare `inconclusive` per `collision-real`: il profilo autenticato non riceve automaticamente
la skill personale sintetica. Se il primo report è già valido, manca la prova del recupero.
L'SDK non espone il PID: `processLeft: null` indica che il controllo del processo non è disponibile.

## 4. Ripetizioni mirate e decisione

La cancellazione di App Server e la stabilità dell'SDK sono i punti aperti del confronto locale.
Esegui i comandi due volte, cambiando `-1` in `-2` al secondo giro per conservare ogni esito.
Ogni giro richiede fino a quattro turni aggiuntivi.

```sh
node src/cli.ts run --driver drivers/codex-app.ts --live --case cancellation --out results/codex/local-app-1
node src/cli.ts run --driver drivers/codex-sdk.ts --live --case cancellation --case concurrent-worktrees --out results/codex/local-sdk-1
```

- [ ] Per ogni esecuzione registra `pass`, `fail`, `error`, `inconclusive` o `not-run`, eventuali
  errori `cleanup` e i limiti di quota. Conserva anche gli esiti negativi. Per rileggere una prova
  senza consumare quota usa `node src/cli.ts replay results/codex/local-app-1/evidence.json`.
- [ ] Conferma `exec` per i worker solo se modifica, revisione, rifiuto, isolamento e arresto sono
  verificati. Conferma `exec resume` per il piano se passano sia `two-turn-plan` sia `resume`.
  Se il comando continua dopo `turn/interrupt`, App Server richiede una gestione separata dei processi.
- [ ] Riporta nella #138 sistema operativo, versioni, modello, effort, esiti e anomalie ripetibili.
  Le cartelle `local-*` sono ignorate da Git. Prima di condividere estratti, rimuovi identificativi
  delle sessioni, dati personali, percorsi e contenuti privati. Non allegare il profilo Codex.
