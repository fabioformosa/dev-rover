# dev-rover — Getting started

dev-rover porta il lavoro da un'idea fino al merge su main. Per registrare rapidamente una richiesta
puoi usare **capture** (facoltativo); le tre fasi successive sono separate:

- **explore** (facoltativa): con te, dà forma a un'idea o a un work item troppo grande: lo scarta,
  ne fa un work item, oppure un contenitore con più work item in bozza e il loro ordine;
- **plan** (obbligatoria prima dello sviluppo): con te, rifinisce un work item secondo un template
  e lo lascia pronto per lo sviluppo;
- **run**: sviluppo in un worktree, check, review indipendente, rework, merge, CI e chiusura.

Gira come plugin di **OpenCode 2.6.4 o superiore** (versione minima supportata: 2.6.4).

`/dev-rover setup` crea o aggiorna la configurazione, ti fa provare la lettura di un task vero
e lancia `doctor`, prima ancora del primo run. Vedi anche il [documento di design](design.md).

---

## Prerequisiti

- OpenCode 2.6.4 o superiore (versione minima supportata). Le versioni precedenti non sono supportate.
- `git` con accesso in push ai repo su cui lavori, e un remote `origin`: dev-rover fa il merge
  pushando su main.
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

**I gate vanno dichiarati: senza regola nessun gate chiede conferma.** Le approvazioni di dev-rover
(capture, explore, plan, directions, run, pr, publish, reply, merge, push) sono normali permessi di OpenCode: con
una regola `allow`, o senza alcuna regola, passano senza prompt; `ask` apre il prompt; `deny` rifiuta
senza prompt. Per un progetto nuovo aggiungi al suo `opencode.jsonc` le dieci regole `ask`, che
riproducono il comportamento chiesto da ogni gate:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["dev-rover"],
  "permissions": [
    { "action": "dev-rover.capture", "resource": "*", "effect": "ask" },
    { "action": "dev-rover.explore", "resource": "*", "effect": "ask" },
    { "action": "dev-rover.plan",    "resource": "*", "effect": "ask" },
    { "action": "dev-rover.directions", "resource": "*", "effect": "ask" },
    { "action": "dev-rover.run",     "resource": "*", "effect": "ask" },
    { "action": "dev-rover.pr",      "resource": "*", "effect": "ask" },
    { "action": "dev-rover.publish", "resource": "*", "effect": "ask" },
    { "action": "dev-rover.reply",   "resource": "*", "effect": "ask" },
    { "action": "dev-rover.merge",   "resource": "*", "effect": "ask" },
    { "action": "dev-rover.push",    "resource": "*", "effect": "ask" }
  ]
}
```

Togli una riga per lasciare quel gate libero, o metti `deny` al posto di `ask` per vietarlo. La
risposta **always** al prompt salva l'azione per ogni risorsa; il significato di ogni azione e della
sua risorsa è nella [reference](reference.md#permissions). `doctor` segnala quando né il progetto né
la configurazione globale dichiarano un permesso `dev-rover.*`.

Finché il pacchetto non è pubblicato, al posto del nome va il percorso della cartella di dev-rover
(es. `"C:/repos/github/dev-rover"`), dopo un `npm install` lì dentro.

OpenCode ricarica i plugin da solo dopo il salvataggio.

### 2. Collega tracker e CI a OpenCode

Per le integrazioni incluse e le relative opzioni, vedi il [catalogo dei preset](integration-presets.md).

Le credenziali restano nel posto in cui OpenCode e le CLI le tengono già. Alcuni esempi:

| Sistema | Come collegarlo |
|---|---|
| Jira Cloud | `opencode mcp add atlassian --global --url <url MCP Atlassian>`, poi `/mcps` → login |
| GitHub Issues / Actions | Server MCP GitHub: abilita i toolset `issues` o `actions` e, per Issues, la feature `issue_dependencies` |
| GitLab | `glab auth login` |
| Jenkins | server MCP Jenkins, oppure token in una variabile d'ambiente |
| Nessun tracker | niente: usa i task in markdown locale (`local-md`) |

**Jira e Jenkins sono già pronti** (preset `jira` e `jenkins`): con i due server MCP collegati basta
dire a dev-rover sito, progetto, stati e job.

```jsonc
// .dev-rover/config.jsonc
{
  "tracker": {
    "adapter": "jira",
    "options": { "cloudId": "acme.atlassian.net", "project": "ABC", "site": "acme.atlassian.net" },
    "states": { "ready": "Ready for Development", "in_progress": "In Progress", "in_review": "Developer review", "done": "Ready to Test" },
    "finished_states": ["Accepted"],
    "hierarchy": { "container_types": ["Epic"] }
  },
  "ci": { "adapter": "jenkins", "options": { "pipelines": ["Team/{repo}"] } }   // {repo}: il nome di ogni repository; eccezioni nel suo repo.jsonc
}
```

### 3. Lancia la configurazione guidata

Apri OpenCode nella root del progetto e scrivi:

```
/dev-rover setup
```

Non serve eseguire `init` prima. Se manca `.dev-rover/config.jsonc`, il wizard parte da work item
Markdown in `tasks/`, CI disattivata, branch di destinazione e check rilevati nel repo.
Il wizard fa le domande in chat, una alla volta: scegli un'opzione numerata o scrivi il valore con
`/dev-rover setup answer #1` (o con il numero o il valore richiesto). Il wizard di setup resta in
chat, così ogni domanda è una normale risposta del comando e compare sempre; `capture` invece usa il
modulo nativo di OpenCode 2.6.4 quando il tracker dichiara `capture.fields`. Per ripetere la domanda
corrente usa `/dev-rover setup chat`; per annullare `/dev-rover setup cancel`.
La prima opzione, **Full setup: all options (Recommended)** (`#1` in chat), ti guida attraverso
tutte le sezioni. Puoi anche sceglierne una sola o passare direttamente al riepilogo.
In **Repository → Task branch name** puoi cambiare il formato del branch di sviluppo
(`dev-rover/{id}-{slug}` di default), senza cambiare il branch su cui viene fatto il merge.

Le domande dipendono dalle risposte: se scegli `local-md`, ti chiede la directory dei Markdown e il
prefisso degli ID; se scegli Jira, ti chiede sito, progetto e mappatura degli stati. **Keep current**
mostra il valore che stai mantenendo; quando devi scrivere un valore, trovi un esempio.
Puoi inserire l'ID di un **task di prova** per vedere stato e numero di criteri di accettazione
letti, senza modificare il task.

Per i check locali non devi inventarti il comando: dev-rover propone quelli riconoscibili dai file
di build, per esempio `./gradlew check` (`gradlew.bat check` su Windows). Inserisci un comando
solo se non ne viene rilevato uno o se il team usa task, moduli o flag diversi.

Il wizard mostra cosa cambierà e scrive i file solo dopo **Save and run doctor**. Rilancia
`setup` quando vuoi per rivedere tutto, cambiare una sola sezione o partire dai warning di `doctor`.
Gli override locali e per repository restano intatti. Per uno scheletro senza domande, usa
`/dev-rover init`.

### 4. Verifica

`setup` lancia `doctor` automaticamente. Per ripetere la verifica senza cambiare nulla:

```
/dev-rover doctor
```

```
✓ config        /project/.dev-rover/config.jsonc
✓ tracker       local-md in tasks
✓ repository    /project · main main · checks: build, lint, test
✓ ci            none
✓ models        default drive mode "manual": every role uses the model of the session
✓ router        off: drive mode "manual" gives every role the model of the session
```

Se manca qualcosa, sotto al report `doctor` il messaggio chiude con **What do I do now?**: una riga
numerata per ogni problema da risolvere, con l'icona della gravità (⚠️ warning, 🟥 errore) e come
risolverlo (es. *"MCP `atlassian` non disponibile: apri `/mcps` e fai login"*). Ogni messaggio
formattato dal plugin nella sessione principale segue `<glifo> dev-rover▸ <titolo> - <fatto>`:
scheda e blocchi usano il glifo di stato o un glifo monocromatico, con il corpo invariato sotto la
prima riga, e le azioni usano la stessa tavolozza monocromatica (`▸` come ripiego).
Elenca le skill di Addy Osmani che le fasi e i ruoli del run useranno e, se ne manca
qualcuna, il comando per installarle (`npx skills add addyosmani/agent-skills`). Gli agent di Osmani
(`code-reviewer`, …) non servono: dev-rover dà ai reviewer le stesse skill.

### 5. Committa la configurazione

```sh
git add .dev-rover/config.jsonc
git commit -m "chore: configure dev-rover"
```

`.dev-rover/config.local.jsonc` (i tuoi override personali) è già in `.gitignore`.

### 6. Registra una richiesta: capture (facoltativo)

Se vuoi solo tracciare una modifica e rifinirla più avanti:

```
/dev-rover capture Export delle fatture per la contabilità
```

Il modello selezionato nella sessione OpenCode prepara un titolo breve e riformula fedelmente la
richiesta nella lingua `tracker.language` (predefinita: `en`). La descrizione si apre con un avviso,
nella stessa lingua, che il work item è una bozza non ancora pianificata. Il modello non aggiunge
requisiti e il work item non contiene una copia separata del testo originale.

dev-rover mostra il titolo e la descrizione esatti prima di chiedere l'approvazione. Se rifiuti o la
preparazione fallisce, non crea nulla. Se approvi, crea un solo work item nello stato del tracker
corrispondente a `explore.target_state` e ne restituisce l'ID e il link, se disponibile. Se il
cambio di stato fallisce dopo la creazione, correggi lo stato del work item indicato senza ripetere
`capture`.

Se la richiesta emerge durante il lavoro — in mezzo a un piano o a una conversazione di explore —
scrivi solo `/dev-rover capture`, senza descrizione: dev-rover legge la conversazione della
sessione, riassume le richieste espresse e non ancora registrate, e propone un titolo (al massimo
120 caratteri) e una descrizione, nella lingua `tracker.language` e con l'avviso che il work item è
una bozza non ancora pianificata. Lascia fuori le risposte del rover, le notifiche dei run, il
codice e ciò che è già scritto in un work item, e non aggiunge requisiti che la conversazione non
ha espresso. Se la conversazione non contiene nulla di utile chiede una sola domanda («cosa devo
registrare?»); se contiene due richieste indipendenti chiede quale registrare. Crea un solo work
item, solo dopo che approvi il testo esatto mostrato dal gate: un rifiuto non crea nulla e il rover
corregge il riassunto prima di riproporlo. Questa forma non vincola la sessione a una fase e lascia
intatto il playbook di un piano già in corso.

Se il tracker dichiara `capture.fields`, sia `/dev-rover capture` sia la forma con descrizione aprono
un modulo nativo di OpenCode 2.6.4 con un campo per ogni dichiarazione, prima del gate di
approvazione. Annullare il modulo non crea nulla e non apre alcun gate.

Puoi poi usare `plan <ID>` per sostituire la bozza con la specifica, oppure `explore <ID>` se serve
chiarirla o suddividerla. `capture` non vincola la sessione a una fase; le fasi explore, plan e run
richiedono ciascuna una sessione separata.

### 7. Da un'idea: explore (facoltativo)

Anche i titoli e le descrizioni dei nuovi contenitori e work item creati da `explore` usano
`tracker.language`.

Se parti da un'idea, o da un work item troppo grande per un solo sviluppo:

```
/dev-rover explore new Export delle fatture per la contabilità
/dev-rover explore ABC-120
```

1. dev-rover ripete l'idea come l'ha capita (o mostra il work item), poi ti intervista una domanda
   alla volta. Può anche concludere che l'idea non vale la pena: è un esito legittimo.
2. **Prima di scrivere** concorda con te la forma: un solo work item, oppure un contenitore (es.
   un'Epic) con più work item e il loro ordine.
3. Scrive il contenitore (obiettivo, decisioni, rischi, cosa resta fuori) e i work item come
   **bozze**: cosa consegna ognuno e dove finisce. Ti mostra tutto e chiede l'approvazione.
4. Dopo il tuo sì crea tutto, collega le dipendenze, porta i work item in bozza e lascia il commento
   `[dev-rover] Explored` con l'indice.

Ogni work item in bozza va poi pianificato con il suo plan, **ognuno in una nuova sessione**.

Se il work item esiste già ed è della misura giusta, salta questo passo.

### 8. Il plan

Su un work item che esiste già, in una **nuova sessione**:

```
/dev-rover plan ABC-118
```

1. dev-rover mostra il work item (titolo, tipo, stato) e cosa gli manca rispetto al template, così
   se l'ID è sbagliato te ne accorgi subito. Se il work item sta in un contenitore, ne legge le
   decisioni; se è bloccato da altri work item, te lo dice.
2. Ti intervista, **una domanda alla volta**, finché non ha chiaro cosa vuoi davvero: obiettivo,
   confini, casi limite, come si verifica. Guarda il codice coinvolto, ma non lo modifica. Se il
   work item si rivela troppo grande per un solo sviluppo, ti propone `explore`.
3. Scrive il work item nelle sezioni del template e te lo mostra. Quando ti va bene, ti chiede
   l'approvazione con **il testo esatto** che scriverà sul tracker.
4. Dopo il tuo sì: aggiorna il work item, lo porta nello stato da cui parte lo sviluppo e lascia il
   commento `[dev-rover] Planned`.

Il plan è **obbligatorio**: il run rifiuta un work item che non ci è passato. Un contenitore non si
pianifica: si esplora, e si pianificano i suoi work item.

### 9. Il primo run, in una nuova sessione

Apri una **nuova sessione** e scrivi:

```
/dev-rover run ABC-118
```

> **Perché una nuova sessione, ogni volta?** Per gestire bene il contesto. Ogni fase parte da ciò
> che la precedente ha scritto nel tracker e da nient'altro: quello che hai deciso in una
> conversazione ma non è finito nel work item emerge subito come domanda, invece di restare nascosto
> nella memoria della conversazione (che i worker non vedono comunque, e che un collega su un'altra
> macchina non avrebbe). E la conversazione precedente non pesa sui passi successivi. Per questo
> dev-rover rifiuta explore, plan e run in una sessione già usata da un'altra fase.

1. Prima dell'autorizzazione di OpenCode, dev-rover mostra **in chat** ID e titolo del task,
   i parametri effettivi con i nomi dei flag (es. `--max-dev-turns=3`) e la fonte di ogni valore,
   anche per i default. Nel riepilogo trovi anche stato e acceptance criteria del work item.
   Se l'ID è sbagliato te ne accorgi qui. Se il work item non è passato dal plan, o è bloccato da
   altri work item non ancora chiusi, si ferma e te lo dice.
2. Lavora da solo: worktree, sviluppo, check, review, eventuali turni di rework. Nella sessione vedi
   una status board aggiornata a ogni passaggio, con i link ai commenti sul tracker e alle run CI.
3. Con i default **si ferma prima del merge** e ti chiede l'approvazione.
4. Dopo il tuo sì: merge, push, attesa della CI, task in `done`, pulizia di worktree e branch.

Se si ferma per un motivo qualunque, scrive il perché sul task e nella sessione. Per riprendere:
`/dev-rover resume ABC-118`, nella stessa sessione o altrove, anche su un'altra macchina: il punto
da cui ripartire sta nei commenti del work item. ("riprendi" in linguaggio naturale arriverà dopo.)

Se si è fermato per una decisione che mancava nel work item, sistemalo con
`/dev-rover plan ABC-118` in un'altra sessione: il plan diventa un **emendamento** (commento
`[dev-rover] Plan amendment`). Poi riprendi: il run fa un turno di sviluppo sull'emendamento, che
non conta tra i turni di rework.

**Mentre un run lavora.** Il run parte staccato dal comando e riferisce nella sessione senza mai
chiamare il modello:

- il **titolo della sessione** mostra lo stato corrente (`dev-rover · DR-3 · review #1`, `stopped`,
  `done`);
- ogni passo lascia un **messaggio** (worker avviati con l'ID della loro sessione, esiti dei check,
  gate, merge, commenti sul tracker). OpenCode li tiene nella coda della sessione e li mette nella
  cronologia al messaggio successivo;
- i **gate** (conferma di avvio, merge) sono richieste di permesso: le approvi come le altre.
  Arrivano anche se la tua configurazione di OpenCode permette tutto;
- `/dev-rover status DR-3` dice dove è arrivato, `/dev-rover stop DR-3` lo ferma al passo
  successivo lasciando tutto com'è.

### 10. Un work item su più repository: le tappe

Se il work item tocca più repository trovati dalla discovery, il plan te lo fa notare e scrive con te la
**route**: le **tappe** in cui verrà sviluppato, in ordine.

```markdown
## Route

1. billing-model [release]: aggiunge la valuta al modello della fattura
2. billing-service, web-portal: mostrano ed esportano la valuta
```

- Repository che si possono mergiare insieme (un backend e il suo frontend) stanno nella stessa
  tappa.
- Una libreria che un altro repository usa va in una tappa prima; `[release]` se le tappe dopo
  hanno bisogno che sia **pubblicata**, non solo mergiata.
- La stessa modifica su più repository può andare una tappa per repository, per rivederli uno alla
  volta.
- Una tappa che ha bisogno solo di alcune tappe precedenti lo dice con `(after …)`:
  `3. web-portal (after 1): …`. Con `--parallel-legs=2` le tappe 2 e 3 vanno insieme, appena la 1
  è chiusa.

Il run fa ogni tappa per intero (sviluppo, review, merge, CI, rilascio) e solo dopo passa alla
successiva. Il work item resta uno solo e arriva a `done` dopo l'ultima tappa.

**Fermarsi a ogni tappa o no.** All'avvio la conferma mostra la route e ti chiede come procedere:

```
/dev-rover run ABC-130 --legs=halt       si ferma prima del merge di ogni tappa per la tua review (default)
/dev-rover run ABC-130 --legs=nonstop    ti chiede il sì una volta, alla prima tappa, poi va avanti da solo
```

Le review automatiche ci sono comunque in ogni tappa: `nonstop` toglie solo le tue soste.

**Snapshot o release?** Dipende dalla tecnologia, e dev-rover non lo decide: chiama la logica di
rilascio del progetto o del repository (`release` nella config, §5.10 del design) e le passa i
parametri che le dai, senza interpretarli:

```
/dev-rover run ABC-130 --release.kind=snapshot
/dev-rover run ABC-130 --release.kind=release --release.bump=minor
```

Quali parametri esistono lo sa chi ha scritto la logica di rilascio del team. Se un rilascio
fallisce il run si ferma e non lo ritenta da solo: controlli cosa è stato pubblicato e riprendi.

**Il riepilogo.** In sessione vedi una tabella con lo stato di ogni tappa all'inizio di ogni tappa,
a ogni richiesta di review, a ogni stop e quando riprendi; la stessa tabella è nei commenti del
work item.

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
| Un parametro per un solo run | flag | `/dev-rover run ABC-118 --human-review-point=never` |
| Cambiare un parametro a run fermo | flag su `resume` | `/dev-rover resume ABC-118 --drive-mode=cruise` (gli altri restano quelli del lancio) |
| Fermarsi a ogni tappa o no | `run.legs` o flag | `--legs=nonstop` |
| Come si rilascia un repository | `release` in `.dev-rover/config.jsonc` o nel `repo.jsonc`: un comando (`command`) o una skill del team (`skill`) | vedi [design §5.10](design.md#510-tappe-e-rilasci) |
| Un parametro del rilascio | `release.params` o flag | `--release.kind=release` |
| Il drive mode di un solo run | flag | `/dev-rover run ABC-118 --drive-mode=cruise` (`manual`: il modello di questa sessione, nessun router) |
| I tuoi default sul progetto | `.dev-rover/config.local.jsonc` | `{ "drive_mode": { "default": "cruise" } }` |
| I modelli dei drive mode | `drive_mode` in `~/.config/dev-rover/config.jsonc`, proposto da `init` | `{ "drive_mode": { "eco": "github-copilot/claude-haiku-5.5#low", "cruise": "…#medium", "expedition": "…#high" } }`, vedi [design §8](design.md#8-drive-mode-e-router-dei-modelli) |
| Il modello del router (drive mode diverso da `manual`) | `router.model` | `{ "router": { "model": "github-copilot/claude-haiku-5.5#medium" } }`; default: il modello del livello mappato più basso |
| Sviluppare insieme i work item di un contenitore | `run.parallel.work_items` o flag | `/dev-rover run EPIC-7 --parallel-work-items=3` |
| Sviluppare insieme le tappe indipendenti | `run.parallel.legs` o flag | `--parallel-legs=2` (la route dice `(after …)`) |
| Una sessione di dev per repository della stessa tappa | `run.parallel.repos` o flag | `--parallel-repos=2` (il plan scrive il contratto tra i repository) |
| Un tracker o una CI che non sono built-in | un preset in `.dev-rover/adapters/<nome>/preset.jsonc` | vedi sotto e [design §5.8](design.md#58-adapter-preset-e-integrazioni-nuove) |
| I comandi di check di un repo | ricavati dai file di build; solo se servono altri: `<repo>/.dev-rover/repo.jsonc` (o `.dev-rover/repos/<repo>.jsonc` nel progetto) | `/dev-rover init --repo <path>` |
| Il [work item template](reference.md#work-item-templates) di `plan` | `.dev-rover/templates/*.md` + `plan.templates` | `{ "plan": { "templates": { "*": "templates/work-item-template.md" } } }` (`*`: qualsiasi tipo senza una voce propria) |
| I work item template di `explore` | `explore.templates` | `{ "explore": { "templates": { "container": "templates/epic.md" } } }` |
| I tipi che contengono altri work item | `tracker.hierarchy.container_types` | `["Epic"]` |
| Gli stati tra le fasi | `explore.target_state`, `plan.entry_states`, `plan.target_state`, `tracker.entry_states` | vedi [design §2](design.md#2-tre-fasi-explore-plan-e-run) |

Per sapere da dove arriva un valore: `/dev-rover config <chiave>`. Il team può vietare alcuni valori
(es. `never` sul gate umano): un flag fuori limite dà errore.

---

## Il tuo tracker non è tra quelli pronti?

Nella config scrivi sempre e solo `"adapter": "<nome>"`. Cambia solo quanto lavoro serve la prima
volta, dal più semplice al più impegnativo.

### a. Ha un server MCP

Configura il server in OpenCode e scrivi per ogni operazione quale tool chiamare e come leggerne la
risposta (espressioni JSONata). I run chiamano i tool direttamente, senza modello: zero token.
*(In arrivo: `/dev-rover init` che elenca i tool del server e propone il mapping, provandolo su un
task reale.)*

```jsonc
"tracker": {
  "adapter": "mcp",
  "options": {
    "server": "youtrack",
    "operations": {
      "fetch":      { "tool": "get_issue", "args": { "issueId": "{id}" },
                      "map": { "title": "summary", "status": "customFields.State.name" } },
      "transition": { "tool": "update_issue", "args": { "issueId": "{id}", "State": "{state}" } },
      "comment":    { "tool": "add_comment", "args": { "issueId": "{id}", "text": "{body}" } },
      "comments":   { "tool": "list_comments", "args": { "issueId": "{id}" }, "select": "comments", "map": { "body": "text" } }
    }
  }
}
```

Lo stesso blocco, con `"port": "tracker"` e `"extends": "mcp"`, salvato in
`.dev-rover/adapters/youtrack/preset.jsonc` diventa un **preset**: da lì basta
`"adapter": "youtrack"`, con nelle `options` solo ciò che è del progetto.

### b. Ha una CLI

Stesso percorso con l'adapter `command`: per ogni operazione un comando che risponde JSON su
stdout. Nella riga di comando entrano solo parole semplici come `{id}`: il resto (titoli, testi,
stati con spazi) arriva come JSON su stdin, o come testo con `stdin`.

```jsonc
"tracker": {
  "adapter": "command",
  "options": {
    "operations": {
      "fetch":      { "run": "yt issue get {id} --json", "map": { "id": "idReadable", "title": "summary", "status": "state", "description": "description" } },
      "transition": { "run": "node .dev-rover/yt-set-state.mjs" },
      "comment":    { "run": "yt issue comment {id} --stdin", "stdin": "{body}" },
      "comments":   { "run": "yt issue comments {id} --json", "map": { "body": "text" } }
    }
  }
}
```

### c. Non ha né MCP né CLI

Un preset `script`: un modulo che esporta la porta.

```jsonc
// .dev-rover/adapters/youtrack/preset.jsonc
{ "port": "tracker", "extends": "script", "options": { "module": "./tracker.ts", "url": "https://yt.acme.com" } }
```

```ts
// .dev-rover/adapters/youtrack/tracker.ts
export default (options, context) => ({
  async fetch(id) { /* … */ },
  async transition(id, state) { /* … */ },
  // children, create, update, link, comment, markers: il contratto della porta tracker (design §6.2)
})
```

`context` offre `callTool(server, tool, args)` per i tool MCP di OpenCode e `shell` per i comandi.

### Condividerlo

Un preset è una cartella: puoi tenerla nel repo, in una cartella condivisa elencata in `adapters`
(`"adapters": ["../team-presets"]`), o in un pacchetto npm con una cartella `presets/`
(`"adapters": ["@acme/dev-rover-presets"]`). *(Da fare: `/dev-rover init` che propone il mapping
leggendo i tool del server MCP.)*

---

## Problemi comuni

| Sintomo | Causa probabile | Cosa fare |
|---|---|---|
| `doctor`: tracker non raggiungibile | MCP non autenticato o CLI senza login | `/mcps` → login, oppure `gh auth login` |
| Il run si ferma all'avvio con "has not been planned" | il work item non è passato dal plan | `/dev-rover plan <ID>`, poi il run in una nuova sessione |
| "start the … in a new session" | due fasi nella stessa sessione | apri una nuova sessione: è voluto, vedi il passo 8 |
| Il plan rifiuta il work item: "holds other work items" | è un contenitore (es. un'Epic) | `/dev-rover explore <ID>`, poi il plan dei suoi work item |
| Il run si ferma con "blocked by work not done yet" | un work item che lo blocca non è chiuso | sviluppa prima quello |
| Il run rifiuta di partire: "the tracker shows an active run" | un run è aperto, forse su un'altra macchina | se è caduto, `/dev-rover resume <ID>` |
| Il plan viene rifiutato con un elenco di problemi | il testo non rispetta il template | il planner lo corregge da solo; se serve una decisione te la chiede |
| Il task viene letto ma senza acceptance criteria | La descrizione non corrisponde al template | `/dev-rover setup` → Tracker per la prova, Templates per configurare il template |
| Il run si ferma all'avvio con "stato non ammesso" | il task non è in uno degli `entry_states` | sposta il task, o rivedi `tracker.entry_states` |
| I check falliscono subito anche senza modifiche | comando sbagliato o main già rosso | `/dev-rover init --repo <path>`, oppure sistema main |
| Il push su main viene rifiutato | branch protection | Imposta `vcs.merge.mode: "pull-request"` e `forge.adapter: "github"`. Un umano esegue il merge; poi usa `/dev-rover resume <ID>`. Vedi [i requisiti del preset](reference.md#branch-ci-and-pull-requests). |
| `doctor` segnala la CI sul branch ma non parte alcuna build | La pipeline non si attiva su `push` per il pattern di `vcs.branch` | Aggiungi il filtro sul branch di lavoro. Se il team vuole monitorare la CI solo dopo il merge, imposta `run.ci.run_on: ["main"]`. |
| Il run si ferma all'avvio: "names repositories that were not found under repos.discovery.roots" | la route nomina un repository che la discovery non ha trovato | correggi la route con `/dev-rover plan <ID>`, clona il repository, o aggiungi la sua cartella a `repos.discovery.roots` |
| Il run si ferma all'avvio: "no release adapter is configured" | una tappa `[release]` su un repository senza logica di rilascio | configura `release` nel `repo.jsonc` di quel repository o nel progetto |
| Il run si ferma all'avvio: "the release logic refuses" | la logica di rilascio non può pubblicare come chiesto (es. niente snapshot su main) | rilancia con altri `--release.*`, come suggerisce il messaggio |
| Il run si ferma con "the release of … failed" | la pubblicazione non è andata | verifica cosa è stato pubblicato, poi `resume`: richiama il rilascio sullo stesso commit |
| Un modello non esiste | nome sbagliato in `drive_mode` | `/dev-rover doctor` dice quale; `ctx.model.list` di OpenCode elenca quelli disponibili |
