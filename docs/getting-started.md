# dev-rover — Getting started

dev-rover porta un task dal tuo tracker fino al merge su main: sviluppo in un worktree, check,
review indipendente, rework, merge, CI e chiusura del task. Gira come plugin di **OpenCode V2**.

Non scrivi config a mano: la genera `/dev-rover init`, la verifica `/dev-rover doctor` e la mette
alla prova un task vero, prima ancora del primo run.

> Documento di design: [design.md](design.md). Questa guida descrive il comportamento previsto
> della v1.

---

## Prerequisiti

- OpenCode V2.
- `git` con accesso in push ai repo su cui lavori.
- Un modo per raggiungere il tuo tracker e la tua CI da OpenCode: un server MCP oppure una CLI
  autenticata (es. `gh`). dev-rover non chiede né salva credenziali.

---

## Il primo setup (circa 5 minuti, una volta per progetto)

### 1. Installa il plugin

Per tutti i tuoi progetti:

```sh
opencode plugin add dev-rover
```

Oppure solo per questo progetto, nell'`opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["dev-rover"]
}
```

OpenCode ricarica i plugin da solo dopo il salvataggio.

### 2. Collega tracker e CI a OpenCode

Le credenziali restano nel posto in cui OpenCode e le CLI le tengono già. Alcuni esempi:

| Sistema | Come collegarlo |
|---|---|
| Jira Cloud | `opencode mcp add atlassian --global --url <url MCP Atlassian>`, poi `/mcps` → login |
| GitHub Issues / Actions | `gh auth login` |
| GitLab | `glab auth login` |
| Jenkins | server MCP Jenkins, oppure token in una variabile d'ambiente |
| Nessun tracker | niente: usa i task in markdown locale (`local-md`) |

### 3. Lancia la configurazione guidata

Apri OpenCode nella root del progetto e scrivi:

```
/dev-rover init
```

La procedura guarda cosa hai già (server MCP, CLI installate, remote git, file della CI) e propone
una configurazione. Tu confermi o correggi. Un esempio con Jira e GitHub Actions:

```
dev-rover  Ho trovato: MCP "atlassian" (autenticato), CLI gh, remote github.com/acme/billing,
           .github/workflows/ci.yml.

           Tracker      jira  (via MCP "atlassian")          [ok / cambia]
           Progetto     ABC — Billing                        [scegli tra 4 progetti]
           Forge        github                               [ok / cambia]
           CI           github-actions, workflow ci.yml      [ok / cambia]

dev-rover  Ho letto il workflow del progetto ABC. Propongo:
             ready        ← "Ready for Development"
             in_progress  ← "In Progress"
             in_review    ← "Code Review"
             done         ← "Done"
             blocked      ← (nessuna transizione, solo commento)
           Va bene?

tu         in_review è "Peer Review"

dev-rover  Dammi l'ID di un task reale per provare l'integrazione.

tu         ABC-118

dev-rover  ABC-118 · "Export fatture in CSV" · Story · Ready for Development
           Acceptance criteria: non trovati nella descrizione.
           Dove li scrivete?  [sezione della descrizione / campo custom / checklist]

tu         sezione "Criteri di accettazione"

dev-rover  Trovati 4 acceptance criteria. ✓

           Check del repo (letti da ci.yml):
             build   npm run build
             test    npm test
             lint    npm run lint
           Va bene?

           Policy (default):
             human-review-point  before-merge
             review-gate         must-fix
             max-dev-turns       3
             drive               manual (ogni ruolo usa il modello di questa sessione)

           I worktree dei task li creo in ../worktrees: aggiungo
           "worktree": { "directory": "../worktrees" } al tuo opencode.jsonc?   [sì / altra cartella]

tu         sì

dev-rover  Scrivo .dev-rover/config.jsonc ed eseguo doctor.
```

Il passo del **task di prova** è quello che conta: vedi subito, su un dato vero, se dev-rover legge
il task come ti aspetti.

### 4. Verifica

`init` esegue `doctor` alla fine; puoi rilanciarlo quando vuoi:

```
/dev-rover doctor
```

```
✓ config        .dev-rover/config.jsonc valido
✓ tracker       jira via MCP "atlassian" · fetch ABC-118 ok · 5 stati mappati
✓ forge         github · push consentito su master
✓ ci            github-actions · ultima run su master trovata
✓ checks        build, test, lint eseguibili
✓ skills        agent-skills (Addy Osmani) installate · reviewer: code, security, test
✓ models        drive "manual": eredita il modello della sessione
```

Se manca qualcosa, `doctor` dice cosa fare (es. *"MCP `atlassian` non autenticato: apri `/mcps` e
fai login"*). Se mancano le skill di Addy Osmani, propone di installarle.

### 5. Committa la configurazione

```sh
git add .dev-rover/config.jsonc
git commit -m "chore: configure dev-rover"
```

`.dev-rover/config.local.jsonc` (i tuoi override personali) è già in `.gitignore`.

### 6. Il primo run

```
/dev-rover ABC-118
```

1. dev-rover mostra il task (titolo, stato, acceptance criteria) e la **tabella della config
   effettiva**, con la fonte di ogni valore. Aspetta la tua conferma: se l'ID è sbagliato te ne
   accorgi qui.
2. Lavora da solo: worktree, sviluppo, check, review, eventuali turni di rework. Nella sessione vedi
   una status board aggiornata a ogni passaggio, con i link ai commenti sul tracker e alle run CI.
3. Con i default **si ferma prima del merge** e ti chiede l'approvazione.
4. Dopo il tuo sì: merge, push, attesa della CI, task in `done`, pulizia di worktree e branch.

Se si ferma per un motivo qualunque, scrive il perché sul task e nella sessione. Per riprendere
basta scrivere "riprendi" nella stessa sessione, oppure `/dev-rover resume ABC-118` altrove.

---

## Per i colleghi del team

La configurazione è nel repo, quindi un collega fa solo:

1. installare il plugin (passo 1);
2. collegare il tracker al **proprio** OpenCode (passo 2);
3. `/dev-rover doctor`.

Niente `init`.

---

## Personalizzare (opzionale)

| Cosa | Dove | Esempio |
|---|---|---|
| Un parametro per un solo run | flag | `/dev-rover ABC-118 --human-review-point=never` |
| I tuoi default sul progetto | `.dev-rover/config.local.jsonc` | `{ "policy": { "drive": "eco" } }` |
| I modelli dei drive mode | `~/.config/dev-rover/config.jsonc` | vedi [design §5.6](design.md#56-esempi-completi) |
| I comandi di check di un repo | `<repo>/.dev-rover/repo.jsonc` | `/dev-rover init --repo <path>` |

Per sapere da dove arriva un valore: `/dev-rover config <chiave>`. Il team può vietare alcuni valori
(es. `never` sul gate umano): un flag fuori limite dà errore.

---

## Il tuo tracker non è tra quelli pronti?

Nella config scrivi sempre e solo `"adapter": "<nome>"`. Cambia solo quanto lavoro serve la prima
volta, dal più semplice al più impegnativo.

### a. Ha un server MCP

Configura il server in OpenCode e lancia `/dev-rover init`. La procedura elenca i tool del server e
propone quale usare per ogni operazione (leggere il task, cambiare stato, commentare). Il
collegamento viene provato sul task di prova e salvato come configurazione: l'LLM aiuta solo
durante `init`, i run successivi non ne hanno bisogno.

```jsonc
"tracker": {
  "adapter": "mcp",
  "options": {
    "server": "youtrack",
    "operations": {
      "fetch":      { "tool": "get_issue", "args": { "issueId": "{id}" },
                      "map": { "title": "summary", "status": "customFields.State.name" } },
      "transition": { "tool": "update_issue", "args": { "issueId": "{id}", "State": "{state}" } },
      "comment":    { "tool": "add_comment", "args": { "issueId": "{id}", "text": "{body}" } }
    }
  }
}
```

### b. Ha una CLI

Stesso percorso con l'adapter `command`: per ogni operazione un comando che restituisce JSON.

```jsonc
"tracker": {
  "adapter": "command",
  "options": {
    "fetch":      { "run": "yt issue get {id} --json", "map": { "title": "summary" } },
    "transition": { "run": "yt issue set {id} State \"{state}\"" },
    "comment":    { "run": "yt issue comment {id} --stdin", "stdin": "{body}" }
  }
}
```

### c. Non ha né MCP né CLI

```
/dev-rover init adapter --port tracker --name youtrack
```

Crea `.dev-rover/adapters/youtrack/` con un modulo TypeScript e il contratto della porta già
tipizzato. `/dev-rover doctor` esegue la suite di test del contratto sul tuo adapter.

### Condividerlo

Una configurazione dei casi a o b si salva come **preset con un nome**:

```
/dev-rover init adapter --save-preset youtrack
```

Da lì in poi basta `"adapter": "youtrack"`. Un preset è una cartella: puoi tenerla nel repo,
copiarla in altri progetti o pubblicarla come pacchetto npm.

---

## Problemi comuni

| Sintomo | Causa probabile | Cosa fare |
|---|---|---|
| `doctor`: tracker non raggiungibile | MCP non autenticato o CLI senza login | `/mcps` → login, oppure `gh auth login` |
| Il task viene letto ma senza acceptance criteria | dev-rover non sa dove stanno | `/dev-rover init` → passo del task di prova |
| Il run si ferma all'avvio con "stato non ammesso" | il task non è in uno degli `entry_states` | sposta il task, o rivedi `tracker.entry_states` |
| I check falliscono subito anche senza modifiche | comando sbagliato o main già rosso | `/dev-rover init --repo <path>`, oppure sistema main |
| Il push su main viene rifiutato | branch protection | `vcs.merge.mode: "pull-request"` in `repo.jsonc` |
| Un modello non esiste | nome sbagliato nei drive mode | `/dev-rover doctor` elenca quelli disponibili |
