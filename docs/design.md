# dev-rover — design draft

> Stato: bozza 0.5 — target **OpenCode V2**.
>
> Novità della 0.5: tre fasi, **explore**, **plan** e **run** (§2); gerarchia dei work item con
> contenitori e dipendenze (§2.1, §5.9); stato logico `draft`; resume dal tracker, con lo stato
> locale come cache (§12); `Plan amendment` (§2.2).
>
> Novità della 0.4: la fase plan entra in dev-rover, separata dallo sviluppo; template del work item.
>
> Novità della 0.3: comando unico `/dev-rover` (§4); integrazioni come configurazione, con adapter
> generici e preset (§5.8, §6.1); strategia di test della harness (§14); guida utente in
> [getting-started.md](getting-started.md). API V2 verificate con uno spike locale, esiti nel §4.

---

---

## 2. Tre fasi: explore, plan e run

dev-rover ha tre fasi distaccate, che si lanciano separatamente e **ognuna in una sessione sua**:

| Fase | Comando | Domanda | Chi lavora | Risultato | Obbligatoria? |
|---|---|---|---|---|---|
| **explore** | `/dev-rover explore new [<idea>]` · `/dev-rover explore <ID>` | *cosa, e in che pezzi?* | sessione principale + umano | niente (idea scartata), un work item in bozza, oppure un contenitore con i suoi work item in bozza e il loro ordine — commento `Explored` | no: serve per le idee e per i work item troppo grandi o i contenitori |
| **plan** | `/dev-rover plan <ID>` | *come si fa e come si verifica questo pezzo?* | sessione principale + umano | il work item rifinito secondo il template, pronto per il run — commento `Planned` | **sì**: run rifiuta un work item senza `Planned` |
| **run** | `/dev-rover run <ID>` | — | engine + sessioni worker fresche | codice su main, CI verde, work item chiuso | — |

Ogni fase passa alla successiva **solo ciò che ha scritto nel tracker**: il work item (e il suo
contenitore). Gli stati del work item seguono le fasi; i marker sono la prova che una fase c'è
stata, perché si aggiungono soltanto e nessuno li sposta per sbaglio:

```
              explore                    plan                     run
 idea ──────────────────▶ draft ──────────────────▶ ready ──────────────▶ in_progress → in_review → done
                     marker Explored          marker Planned
```

| Chiave | Default | Significato |
|---|---|---|
| `explore.target_state` | `draft` | dove explore lascia i work item; deve stare in `plan.entry_states` |
| `plan.entry_states` | `draft`, `ready`, `in_progress`, `blocked` | da dove un plan parte (`ready` = re-plan prima del run; `in_progress`/`blocked` = re-plan dopo uno STOP) |
| `plan.target_state` | `ready` | dove plan lascia il work item; deve stare in `tracker.entry_states` |
| `tracker.entry_states` | `ready`, `in_progress` | da dove un run parte |

Il resolver rifiuta una configurazione in cui una fase lascerebbe il work item dove la successiva
non lo accetta. Una fase che trova il work item già in uno stato accettato dalla successiva non lo
sposta.

**Corrispondenza con le skill di Osmani.** In `spec-driven-development` e
`planning-and-task-breakdown` "plan" vuol dire *scomporre in task*: qui lo fa **explore** (scope
check, capability map, spec dell'insieme, grafo delle dipendenze, fette verticali). Il nostro
**plan** è lo Specify del singolo pezzo: criteri di accettazione, testabilità, decisioni. La spec
non finisce in file del repository ma nel tracker (contenitore e work item), come la skill stessa
ammette quando il progetto ha già un sistema di spec.

### Il loop di run

```
 /dev-rover run <TASK-ID>
   │
   ▼
 0 FETCH         tracker.fetch → task normalizzato; echo + tabella config effettiva → conferma
   │             entry check: sessione non usata da un'altra fase, nessun run aperto (qui o sul
   │             tracker), non è un contenitore, stato ammesso, commento "Planned", AC presenti,
   │             nessun blocco non chiuso — altrimenti STOP con l'indicazione di cosa fare
   ▼
 1 SETUP         worktree + branch da origin/<main> aggiornato; tracker → in_progress
   ▼
 2 DEV (turno n) sessione dev: TDD, implementazione incrementale, test mirati
   ▼
 3 CHECKS        compile · test · lint · static analysis — gate completo, impact-based
   │             rosso → check-fixer (budget interno) → ancora rosso → torna a DEV o STOP
   ▼
 4 REVIEW (n)    reviewer selezionati in parallelo (code / security / test) → coordinatore
   ├── il review-gate scatta  &&  n < max_dev_turns ──▶ 2 DEV (n+1)
   ├── il review-gate scatta  &&  n = max_dev_turns ──▶ STOP (blocked)
   ▼ GO
 5 [GATE before-merge]
   ▼
 6 MERGE         fetch; fast-forward o merge commit su <main> (locale) | merge della PR
   ▼
 7 [GATE before-push]   (solo in modalità local-push)
   ▼
 8 PUSH          push di <main> su origin (mai force); commento "Merged"
   ▼
 9 CI            attesa deterministica legata allo SHA — zero token durante l'attesa
   ├── verde ──▶ 10
   ├── rosso  &&  fix rimasti ──▶ FIX (ci-fixer) → CHECKS → REVIEW sul delta → [gate] → PUSH → 9
   └── rosso  &&  budget esaurito ──▶ STOP (main rosso, detto per primo)
   ▼
10 CLOSE         tracker → done; commento di chiusura; cleanup di worktree e branch
```

STOP lascia task, codice e branch coerenti, scrive il motivo sul tracker e indica come riprendere.
`/dev-rover resume <TASK-ID>` riparte, **da qualunque macchina**, dall'ultimo checkpoint scritto
sul tracker, senza mai ripetere merge o push; rilegge il work item e, se nel frattempo è arrivato
un `Plan amendment`, lo fa lavorare (§2.2, §12).

### 2.1 Explore

```
 /dev-rover explore new [<idea>]             /dev-rover explore <ID>
   │                                            │
   ▼                                            ▼
 0 APERTURA      sessione non usata da un'altra fase; nessun run attivo sul work item
   │             echo dell'idea │ del work item (e, se è un contenitore, dei work item che contiene)
   ▼
 1 INTERVISTA    idea-refine (diverge → converge) e interview-me, una domanda alla volta
   ▼
 2 SCOPE CHECK   con l'umano, prima di scrivere contenuti: scartare │ un work item │ contenitore +
   │             work item (capability map: id, responsabilità, dipendenze; ordine di build)
   ▼
 3 STESURA       contenitore (template initiative): obiettivo, capability map, decisioni, rischi,
   │             fuori scope, domande aperte · work item (template draft): fette verticali, ognuna
   │             per un run, con l'ordine come "blocks"
   ▼
 4 CONSEGNA      tool del plugin: { outcome, note?, container?, items[] }
   │             l'engine valida: template, chiavi, riferimenti, cicli ── problemi ──▶ torna a 3
   ▼
 5 [GATE explore] l'umano vede l'albero e il testo esatto ── no ──▶ torna a 3
   ▼
 6 SCRITTURA     contenitore → work item (parent) → link "blocks" → stato draft → "Explored"
   │             sul contenitore, con l'indice; ogni passo salvato, un nuovo invio non duplica
   ▼
 7 FINE          "pianifica ogni work item con /dev-rover plan <ID>, ognuno in una nuova sessione"
```

| Esito | Da un'idea | Da un work item | Da un contenitore |
|---|---|---|---|
| `discard` | non scrive nulla | commento `Explored` con il motivo | commento `Explored` con il motivo |
| `single` | crea il work item in `draft` | solo commento `Explored`: "pianificalo" | non ammesso |
| `split` | crea contenitore + work item | crea il contenitore; il work item può restare come una delle fette (chiave `source`) e passa sotto il contenitore | aggiunge work item al contenitore, anche bloccati da quelli che contiene già |

- **Gerarchia a due livelli**: contenitore → work item. Il contenitore non si sviluppa e non si
  pianifica: contiene la spec dell'insieme. I task dentro un work item restano la sua checklist,
  non diventano work item. I tipi contenitore si configurano (§5.9); senza tipi contenitore lo
  `split` non è disponibile.
- **Dipendenze**: `A blocks B` vuol dire che B si sviluppa solo dopo che A è `done`. Run lo
  verifica all'avvio.
- **Bozze, non work item rifiniti**: explore non scrive testabilità né criteri completi. Ogni work
  item passa poi dal suo plan, in una sessione sua: una sessione che intervista un'iniziativa
  intera e rifinisce tutte le foglie si gonfierebbe, e ogni plan deve partire da ciò che explore
  ha *scritto*.

### 2.2 Plan

```
 /dev-rover plan <TASK-ID>
   │
   ▼
 0 APERTURA      sessione non usata da un'altra fase; nessun run attivo; non un contenitore
   │             (→ explore); stato in plan.entry_states
   │             fetch + confronto col template → echo: rifinito / parziale / vuoto
   │             contesto: contenitore e altri work item, work item che lo bloccano
   │             run fermato sul tracker → il plan è un emendamento, con il motivo dello STOP
   ▼
 1 INTERVISTA    sessione principale + umano: contesto dal codice, una domanda alla volta fino a
   │             ~95% di confidenza, testabilità reversibile, azioni forti solo con un sì esplicito,
   │             autonomy check (decisioni prese, strumenti e accessi, verifica senza umano)
   ▼
 2 CONSEGNA      tool del plugin: { title, sections, amendment? }
   │             l'engine lo valida contro il template ── problemi ──▶ torna a 1 con l'elenco
   ▼
 3 [GATE plan]   l'umano vede esattamente il testo che verrà scritto ── no ──▶ torna a 1
   ▼
 4 SCRITTURA     update del work item
   │             primo plan  → stato plan.target_state (se non è già da run) → "Planned"
   │             emendamento → stato invariato → "Plan amendment" (motivo, decisioni, sezioni cambiate)
   ▼
 5 FINE          "/dev-rover run <ID> in una nuova sessione" │ "/dev-rover resume <ID>"
```

- **Il lavoro di giudizio lo fa la sessione principale**, perché serve l'umano: i playbook sono in
  [`skills/dev-rover/phases/`](../skills/dev-rover/phases/). **Il resto è codice**: apertura,
  validazione contro il template, gate, scrittura, transizioni e traccia. Il planner non chiama mai
  il tracker da sé, e nulla viene scritto prima del gate.
- **Un plan, un work item.** Se il work item si rivela troppo grande per un run, il planner si
  ferma e propone `explore`: spezzare è il mestiere di explore.
- **Autosufficiente.** Il run legge solo il work item, non il contenitore: il plan riporta nel
  Context le decisioni del contenitore che lo riguardano.
- **La prova del plan** è il commento `[dev-rover] Planned`, scritto per ultimo. Sta sul tracker,
  così run lo verifica da qualunque macchina. Si scrive anche con `tracker.comments: "none"`, come
  `Explored` e `Plan amendment`.
- **Plan amendment.** Un run fermato (es. un worker bloccato su una decisione mancante) si
  sistema con un nuovo `/dev-rover plan <ID>`. Visto che lo sviluppo è già iniziato, il plan non
  scrive un nuovo `Planned` ma un **`Plan amendment`**: quale STOP risolve, le decisioni prese, le
  sezioni cambiate. Al `resume`, se l'emendamento è più recente dell'ultimo checkpoint del run:
  - prima del merge, il run torna a DEV con l'emendamento come change request: il worker riceve la
    differenza, non tutto il testo da capo, perché c'è già del codice. Quel turno **non consuma**
    un turno di rework, perché è cambiato il requisito, non la qualità del codice;
  - dopo il merge, il run si ferma: il cambiamento è un work item nuovo.

### 2.3 Perché ogni fase ha una sessione sua

È una questione di **corretta gestione del contesto**:

1. **Il tracker è l'unico passaggio di consegne.** I worker del run nascono in sessioni fresche e
   vedono solo il work item; chi pianifica un work item vede il work item e il suo contenitore. Una
   decisione presa in una conversazione ma non scritta per la fase successiva non esiste. Se la fase
   successiva partisse nella stessa sessione, la sessione principale (che gestisce gate, domande e
   "riprendi") conoscerebbe quella decisione e coprirebbe il buco senza che nessuno se ne accorga.
   Partendo da una sessione nuova, il buco emerge come domanda o come STOP, e si corregge nel
   tracker, dove resta per chi riprende da un'altra macchina.
2. **La conversazione precedente è rumore.** L'esplorazione ampia (alternative scartate, moduli che
   non c'entrano) è rumore per il dettaglio di un work item; l'intervista è rumore per ogni turno
   del run.
3. **Vale anche al contrario.** Un plan o un explore aperti in una sessione che ha ospitato un run
   partirebbero da ciò che il run ha esplorato e tentato, non dal tracker e dall'umano.

Come viene applicato: la prima fase avviata in una sessione la **lega** a sé (`explore`, `plan` o
`run`, salvato in `ctx.storage` con l'ID della sessione). Un comando di un'altra fase in quella
sessione viene rifiutato con questa spiegazione. Una fase rifiutata all'apertura non lega la
sessione. `resume` è run; `status`, `init`, `doctor`, `config` e `help` funzionano ovunque.

---

## 3. Architettura

```
 ┌───────────────────────────── OpenCode V2 server ─────────────────────────────┐
 │                                                                              │
 │  plugin "dev-rover" (server part)                                            │
 │  ┌────────────────────────────────────────────────────────────────────────┐  │
 │  │ config resolver ── layering, schema, sources, freeze per run            │  │
 │  │ engine ─────────── state machine, contatori, gate, resume (codice)      │  │
 │  │ ports ──────────── tracker · forge · ci · checks                        │  │
 │  │   └ adapters ───── built-in + locali (.dev-rover/adapters) + npm        │  │
 │  │ session driver ─── crea le sessioni worker, modello/effort per ruolo,   │  │
 │  │                    permessi limitati al worktree, attende il report     │  │
 │  └────────────────────────────────────────────────────────────────────────┘  │
 │        │ crea/attende                     │ registra                         │
 │        ▼                                  ▼                                  │
 │  sessioni worker (LLM)            comando /dev-rover, agent dev-rover-*,     │
 │  dev · check-fixer · reviewer*    skill dev-rover (playbook + brief)         │
 │  coordinator · ci-fixer           + agent-skills di Addy Osmani              │
 └──────────────────────────────────────────────────────────────────────────────┘
        ▲ status board, gate umani (permission.assert), domande
        │
   sessione principale (TUI / Desktop): quella in cui lanci /dev-rover
```

- **Engine in codice.** Decide il passo successivo, conta i turni, applica le policy, chiama gli
  adapter, apre i gate. La sessione principale non deve "ricordarsi" il processo: mostra la status
  board e raccoglie le decisioni umane.
- **Explore e plan nella sessione principale.** Le uniche fasi in cui l'LLM della sessione
  principale lavora davvero: conduce l'intervista con l'umano e consegna il risultato a un tool del
  plugin. Validazione e scrittura restano all'engine (§2.1, §2.2).
- **Worker LLM.** Una sessione fresca per ogni fase o turno. Ricevono un brief compatto e
  restituiscono un report JSON validato dall'engine: un report malformato vale come BLOCKED.
- **Porte e adapter.** Il core conosce solo le operazioni astratte. Le integrazioni sono moduli
  intercambiabili (§6).

---

## 4. Target OpenCode V2: cosa usa del plugin API

Verificato con lo spike del 2026-11-18 su OpenCode 2.3.2:

| Pezzo di dev-rover | API V2 | Esito |
|---|---|---|
| Comando `/dev-rover` con sottocomandi (vedi sotto) | `ctx.command.transform` | ✅ L'executor viene **atteso**: l'engine parte staccato e il comando ritorna subito |
| Sessioni worker | `ctx.session.create({ location: worktree, model, permissions, metadata })` → `prompt` → `wait` → `context` | ✅ Sessioni **indipendenti**, non figlie: con `parentID` ogni fine turno sveglia l'LLM della sessione principale |
| Modello ed effort per ruolo (drive mode) | `model: { providerID, id, variant }` alla creazione della sessione | ✅ Il variant arriva nella richiesta al provider (es. `reasoning_effort: "high"`) |
| Contesto iniettato nel worker | `ctx.session.instructions.entry.put` | ✅ Il brief arriva nel prompt di sistema |
| Tool ridotti per ruolo | regole `deny` nei `permissions` della sessione | ✅ I tool negati spariscono da quelli offerti al modello |
| Worktree | `ctx.worktree.create({ projectID, name })`, poi `git switch -c <branch>` | ✅ `branch` è il ref di partenza, non il branch da creare; il worktree nasce in detached HEAD |
| Dove nascono i worktree | `worktree.directory` nella config di OpenCode | ⚠️ Senza, finiscono nella cartella dati globale di OpenCode: `init` deve impostarlo |
| Gate umani | `ctx.permission.assert({ action: "dev-rover.merge", resources, metadata })` | ✅ Richiesta visibile con i metadata, risposta `once` sblocca; una regola `deny` blocca subito |
| Gate di explore e plan (`dev-rover.explore`, `dev-rover.plan`) con il testo che verrà scritto | `ctx.permission.assert` con il testo nei metadata | non ancora provato con testi lunghi |
| Tool di consegna di explore e plan, nella sessione principale | tool registrati dal plugin | non ancora provato |
| Legame sessione → fase (explore, plan o run) | ID della sessione nell'executor del comando e nei tool, + `ctx.storage` | non ancora provato |
| Status board | `ctx.session.synthetic({ …, resume: false })` | ✅ Nessuna chiamata al modello (senza `resume: false`, una) |
| Stato del run | `ctx.storage` + commenti con marker sul tracker | ✅ |
| Adapter `mcp` | `ctx.tool.list()` → tool MCP con `execute` → chiamata diretta | ✅ **Nessun LLM**: il plugin chiama i tool MCP direttamente |
| Modelli validi | `ctx.model.list()` in `/dev-rover doctor` | ✅ |
| Skill, agent | `ctx.skill.list()`, `ctx.agent.list()`, `ctx.agent.transform` | non ancora provati |
| Location scaricata durante attese lunghe | `experimental.location_idle_timeout` | ⚠️ Non osservato in 12 s con timeout a 3 s; resta un rischio, coperto dal resume dal tracker (§12) |

### Il comando `/dev-rover`

Un solo comando slash. Il primo argomento è sempre un sottocomando:

```
/dev-rover explore new [<idea>]    da un'idea, la forma del lavoro: scartata, un work item, o contenitore + work item (§2.1)
/dev-rover explore <TASK-ID>       la forma di un work item troppo grande, o di un contenitore (§2.1)
/dev-rover plan <TASK-ID>          rifinisce un work item finché un run può svilupparlo (§2.2)
/dev-rover run <TASK-ID> [flag]    sviluppa un work item pianificato (fetch → conferma → loop)
/dev-rover resume <TASK-ID>        riprende un run fermo dall'ultimo checkpoint, da qualunque macchina
/dev-rover status [<TASK-ID>]      status board del run (o elenco dei run attivi)
/dev-rover stop <TASK-ID>          ferma il run in modo pulito (commento Stopped, niente cleanup)
/dev-rover init [--repo <path>]    wizard di configurazione (progetto o singolo repo)
/dev-rover doctor                  verifica config, adapter, MCP/CLI, check, modelli, skill, template
/dev-rover config [<chiave>]       config effettiva con la fonte di ogni valore
/dev-rover help [<argomento>]      guida
```

- Visto che il sottocomando viene sempre prima, un ID di task può essere qualunque parola. Un ID da
  solo (`/dev-rover ABC-12`) è un errore: dev-rover non indovina la fase e propone i comandi.
- `explore` e `plan` non hanno flag. Dopo `explore new` tutto il testo è l'idea, con o senza
  virgolette; senza idea l'intervista parte chiedendola. `plan` prende sempre un solo work item:
  `plan new` e il testo libero rimandano a `explore new`.
- I flag del run sono le chiavi di policy in kebab-case (`--drive`, `--human-review-point`,
  `--review-gate`, `--max-dev-turns`, …) più `--yes`, che salta la conferma di avvio.
- Valgono i `limits` del team (§5.4): un flag fuori limite è un errore, non viene ignorato in silenzio.
- In linguaggio naturale, nella stessa sessione, "riprendi" o "continua" equivalgono a
  `/dev-rover resume` sul run attivo.

Nomi coerenti in tutto il resto: agent `dev-rover-*`, azioni di permesso `dev-rover.explore` /
`dev-rover.plan` / `dev-rover.merge` / `dev-rover.push`, marker `[dev-rover]` sul tracker, branch
di default `dev-rover/{id}-{slug}`.

Le sessioni worker hanno titolo `dev-rover · <id> · <ruolo> #<turno>` e `metadata.devRover`
(task, ruolo, turno), così si ritrovano nell'elenco delle sessioni. La status board nella sessione
principale ne riporta gli ID.

---

## 5. Configurazione

### 5.1 Il principio: separare per proprietario

La confusione nasce dal mettere tutto in un file solo. Le impostazioni sono di quattro tipi, ognuno
con un proprietario diverso e un ritmo di cambiamento diverso:

| Tipo | Esempi | Chi la decide | Cambia… |
|---|---|---|---|
| **Connessione** | sito Jira, owner/repo GitHub, URL Jenkins, credenziali | chi configura l'ambiente | quasi mai |
| **Mappatura** | stati del tracker, template del work item, job CI, comandi di build/test, nome del branch | team e owner del repo | raramente |
| **Policy** | human-review-point, review-gate, max-dev-turns, reviewer | team, con override per run | a volte |
| **Modelli** | drive mode → modello/effort per ruolo | ogni utente (dipende dal suo abbonamento) | spesso |

Ogni tipo vive nel posto del suo proprietario. Le credenziali **non vivono mai** nei file di
dev-rover: stanno nell'autenticazione MCP/integrazioni di OpenCode o in variabili d'ambiente.

### 5.2 I file

| File | Proprietario | Committato? | Contiene |
|---|---|---|---|
| `~/.config/dev-rover/config.jsonc` | tu | no | drive mode → modelli; tue preferenze di default |
| `<progetto>/.dev-rover/config.jsonc` | team | sì | tracker, forge, CI, stati, plan, catalogo repo, policy del team, limiti |
| `<progetto>/.dev-rover/templates/*.md` | team | sì | template del work item, se il team non usa quelli inclusi (§5.9) |
| `<progetto>/.dev-rover/config.local.jsonc` | tu | no (gitignored) | tuoi override sul progetto |
| `<repo>/.dev-rover/repo.jsonc` | owner del repo | sì, nel repo | comandi dei check, main branch, job CI, regole di merge del repo |
| flag del comando | tu, per un run | — | `/dev-rover run ABC-12 --drive=expedition --human-review-point=never` |

`opencode.json` contiene **solo** ciò che è di OpenCode: il caricamento del plugin, i server MCP
(Jira, Jenkins…) e i permessi. dev-rover non duplica queste cose: un adapter si riferisce al server
MCP per nome.

```jsonc
// opencode.jsonc del progetto
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["dev-rover"],          // nient'altro serve a dev-rover
  "worktree": { "directory": "../worktrees" }
}
```

Perché non mettere tutto nelle `options` del plugin dentro `opencode.json`? Per tre motivi:
- le voci `plugins` dei vari livelli vengono applicate in sequenza, senza un merge per chiave;
- non esiste un livello "repo" separato dal progetto;
- gli owner di un repo non devono toccare `opencode.json` per dichiarare i loro comandi di build.

Formato: **JSONC con `$schema`**, come OpenCode, così l'editor dà autocompletamento e
validazione. Le sostituzioni sono le stesse di OpenCode: `{env:VAR}` e `{file:path}`.

### 5.3 Due topologie

**A. Repo singolo** (il caso più comune: GitHub Issues + Actions). Progetto e repo coincidono:
basta `<repo>/.dev-rover/config.jsonc`, che può contenere anche la sezione `checks`.

**B. Workspace hub** (una cartella da cui lavori su molti repo). Il progetto ha
`config.jsonc` con il **catalogo dei repo** e la regola per capire quali repo tocca un task. Ogni
repo ha il suo `repo.jsonc`.

```jsonc
// .dev-rover/config.jsonc (hub)
"repos": {
  "catalog": {
    "billing-service": { "path": "../repos/billing-service" },
    "web-portal":      { "path": "../repos/web-portal" }
  },
  // come si sceglie il repo di un task, in ordine
  "resolve": [
    { "from": "field",  "field": "components" },  // Jira component == chiave del catalogo
    { "from": "label",  "prefix": "repo:" },      // label "repo:web-portal"
    { "from": "infer" }                           // l'LLM lo deduce dal testo → va confermato
  ]
}
```

In GitHub Issues il repo è implicito (è quello dell'issue) e `resolve` non serve.

### 5.4 Regole di merge tra livelli

Precedenza, dal più basso al più alto:

```
default di dev-rover
  < ~/.config/dev-rover/config.jsonc            (utente)
  < <progetto>/.dev-rover/config.jsonc          (team)
  < <progetto>/.dev-rover/config.local.jsonc    (utente sul progetto)
  < <repo>/.dev-rover/repo.jsonc                (repo: solo le chiavi che riguardano il repo)
  < flag del comando                            (run)
```

- Gli oggetti si fondono per chiave; **array e scalari sostituiscono**; `null` azzera.
- Le `options` di un adapter si fondono solo se l'adapter è lo stesso. Se un livello cambia
  `adapter`, le opzioni ereditate vengono scartate.
- **Limiti del team**: il team può restringere i valori ammessi ai livelli superiori. Un utente o
  un flag non può superarli.

```jsonc
"limits": {
  "policy.human_review_point": ["before-merge", "before-push"],   // "never" vietato in questo progetto
  "policy.drive": ["manual", "eco", "cruise"],                    // niente expedition
  "policy.max_dev_turns": { "max": 3 }                           // anche limiti numerici
}
```

- Un repo può solo **irrigidire** le regole di merge (es. `merge.mode: "pull-request"` perché ha
  la branch protection), mai allentarle.
- A inizio run la config effettiva viene **congelata** nello stato del run. Modificare i file a run
  in corso vale solo per il run successivo.

### 5.5 Config di un adapter

Ogni porta ha la stessa forma: quale adapter usare e le sue opzioni. Lo schema delle `options`
lo porta l'adapter stesso e il resolver lo valida.

```jsonc
"tracker": {
  "adapter": "jira",
  "options": {
    "mcp": "atlassian-jira",          // connessione: nome del server MCP in opencode.json
    "site": "acme.atlassian.net",
    "project": "ABC"
  },
  "states": {                         // mappatura: stato logico → stato reale
    "draft":       "Draft",
    "ready":       "Ready for Development",
    "in_progress": "In Progress",
    "in_review":   "In Review",
    "done":        "Done",
    "blocked":     null               // null = non transitare, solo commento
  },
  "hierarchy": { "container_types": ["Epic"] }
}
```

Gli **stati logici** (`draft`, `ready`, `in_progress`, `in_review`, `done`, `blocked`) sono il
vocabolario fisso di dev-rover. Ogni adapter sa come tradurre "vai allo stato X" nel suo sistema:
- Jira → transizione (id risolto a runtime);
- GitHub Issues → label (`status:in-progress`) o campo Status di un Project; `done` può chiudere
  l'issue;
- local-md → campo `status:` nel frontmatter.

### 5.6 Esempi completi

**Scenario A — repo singolo, GitHub Issues + GitHub Actions.** Un file solo, committato:

```jsonc
// my-app/.dev-rover/config.jsonc
{
  "$schema": "https://dev-rover.dev/config.schema.json",
  "tracker": {
    "adapter": "github-issues",
    "states": { "in_progress": "label:status/in-progress", "in_review": "label:status/review", "done": "close" }
  },
  "forge": { "adapter": "github" },
  "ci":    { "adapter": "github-actions", "options": { "workflow": "ci.yml" } },
  "checks": [
    { "id": "build", "run": "npm run build" },
    { "id": "test",  "run": "npm test", "targeted": "npm test -- {files}" },
    { "id": "lint",  "run": "npm run lint" }
  ],
  "policy": { "human_review_point": "before-merge" }
}
```

Tutto il resto (review-gate, max-dev-turns, convenzioni dei branch…) usa i default.

**Scenario B — workspace hub, Jira + Jenkins + molti repo.**

```jsonc
// hub/.dev-rover/config.jsonc   (team)
{
  "$schema": "https://dev-rover.dev/config.schema.json",
  "tracker": {
    "adapter": "jira",
    "options": { "mcp": "atlassian-jira", "site": "acme.atlassian.net", "project": "ABC" },
    "states": { "ready": "Ready for Development", "in_progress": "In Progress",
                "in_review": "Developer review", "done": "Ready to Test", "blocked": null },
    "entry_states": ["ready", "in_progress"],
    "require_acceptance_criteria": true,
    "comments": "summary",
    "language": "en"
  },
  "forge": { "adapter": "bitbucket", "options": { "base_url": "https://bitbucket.acme.com" } },
  "ci":    { "adapter": "jenkins", "options": { "url": "https://jenkins.acme.com",
                                                "token": "{env:JENKINS_TOKEN}" } },
  "repos": { "catalog": { /* … */ }, "resolve": [ /* … */ ] },
  "plan": {
    "templates": { "*": "templates/story.md", "bug": "builtin:bug" },
    "target_state": "ready"
  },
  "vcs": {
    "branch": "dev-rover/{id}-{slug}",
    "commit_message": "[{id}] {type}: {summary}",
    "merge": { "mode": "local-push", "strategy": "ff-or-merge" },
    "cleanup": ["worktree", "local-branch", "remote-branch"]
  },
  "policy": {
    "drive": "manual",
    "human_review_point": "before-merge",
    "review_gate": "must-fix",
    "reviewers": ["code", "security", "test"],
    "max_dev_turns": 3,
    "ci": { "run_on": ["branch", "main"], "on_red_main": "fix-forward", "max_fix_turns": 3,
            "queue_timeout": "10m", "run_timeout": "60m" }
  },
  "limits": { "policy.human_review_point": ["before-merge", "before-push"] }
}
```

```jsonc
// billing-service/.dev-rover/repo.jsonc   (owner del repo, nel repo)
{
  "$schema": "https://dev-rover.dev/repo.schema.json",
  "checks": [
    { "id": "compile", "run": "./gradlew compileJava compileTestJava" },
    { "id": "test",    "run": "./gradlew test", "targeted": "./gradlew test --tests \"{pattern}\"" },
    { "id": "lint",    "run": "./gradlew spotlessCheck" },
    { "id": "sonar",   "run": "./gradlew sonar -Dsonar.qualitygate.wait=true",
      "when": "before-merge", "blocking": true }
  ],
  "ci": { "options": { "job": "Team/billing-service" } },   // si fonde con le options del CI del team
  "vcs": {
    "main_branch": "master",
    "merge": { "mode": "pull-request" }                      // questo repo ha la branch protection
  }
}
```

```jsonc
// ~/.config/dev-rover/config.jsonc   (tuo)
{
  "drive_modes": {
    "manual": { "*": "inherit" },
    "eco": {
      "dev": "github-copilot/gpt-6.1-terra#high",
      "check-fixer": "github-copilot/claude-haiku-5.5#medium",
      "reviewer": "github-copilot/gpt-6.1-terra#high",
      "coordinator": "github-copilot/gpt-6.1-terra#high",
      "ci-fixer": "github-copilot/gpt-6.1-terra#high"
    },
    "cruise": {
      "*": "github-copilot/gpt-6.1-sol#high",
      "check-fixer": "github-copilot/claude-haiku-5.5#high",
      "reviewer.security": "github-copilot/claude-opus-5.5#high"
    },
    "expedition": {
      "*": "github-copilot/claude-opus-5.5#high",
      "dev": "github-copilot/claude-opus-5.5#xhigh"
    }
  },
  "escalation": { "enabled": true, "after_failed_turns": 1, "ceiling": "expedition" },
  "policy": { "drive": "cruise" }      // tua preferenza; i limits del team restano validi
}
```

### 5.7 Ciclo di vita della configurazione

| Comando | Cosa fa |
|---|---|
| `/dev-rover init` | Wizard guidato. Chiede tracker, forge e CI, propone gli stati leggendoli dal tracker, scopre i check dal repo (§7) e scrive i file. Non tocca `opencode.json` senza chiedere. |
| `/dev-rover init --repo <path>` | Solo il `repo.jsonc` di un repo: scoperta dei check e del job CI, conferma, scrittura. |
| `/dev-rover doctor` | Valida lo schema e verifica i requisiti degli adapter (MCP presenti e autenticati, CLI installate, variabili d'ambiente). Prova il tracker leggendo un task, i comandi dei check (eseguibili), la CI (raggiungibile), i modelli (`ctx.model.list`), le skill, gli agent e i template del plan. |
| `/dev-rover config [chiave]` | Config effettiva con la **fonte** di ogni valore. È la stessa tabella che appare alla conferma di avvio. |
| `/dev-rover run <id>` | Risolve, valida, mostra la tabella, chiede conferma e congela la config nel run. |

Esempio di output di `/dev-rover config policy`:

```
policy.drive               cruise         ~/.config/dev-rover/config.jsonc
policy.human_review_point  before-merge   .dev-rover/config.jsonc   [limit: before-merge|before-push]
policy.review_gate         must-fix       default
policy.max_dev_turns       3              default
vcs.merge.mode             pull-request   billing-service/.dev-rover/repo.jsonc
```

Il percorso dal punto di vista di chi usa dev-rover è in [getting-started.md](getting-started.md).

### 5.8 Adapter, preset e integrazioni nuove

Il principio: **le integrazioni sono configurazione, non codice.** Ogni porta ha pochi adapter
generici; i sistemi concreti (Jira, GitHub, Jenkins…) sono **preset**, cioè configurazioni già
pronte di un adapter generico.

```
"adapter": "jira"
   │ risoluzione del nome: preset inclusi → .dev-rover/adapters/<nome> → pacchetti in "adapters"
   ▼
preset jira  = { extends: "mcp", requires: { mcp: "atlassian" }, operations: {…}, hints: {…} }
   │ le "options" dell'utente si fondono sopra quelle del preset
   ▼
adapter generico "mcp"  ──▶ tool del server MCP configurato in OpenCode
```

Per chi usa la config non c'è differenza tra preset e adapter scritto in codice: scrive sempre
`"adapter": "<nome>"`.

**Struttura di un preset** (una cartella, condivisibile come pacchetto npm):

```
.dev-rover/adapters/youtrack/
  preset.jsonc            # port, extends, requires, operations, hints per init
  options.schema.json     # schema delle options che l'utente può sovrascrivere
```

```jsonc
// preset.jsonc
{
  "port": "tracker",
  "id": "youtrack",
  "extends": "mcp",                                  // mcp | command | script
  "requires": { "mcp": { "default": "youtrack" } },
  "operations": {
    "fetch": {
      "tool": "get_issue", "args": { "issueId": "{id}" },
      "map": { "title": "summary", "status": "customFields.State.name",
               "description": "description" }
    },
    "transition": { "tool": "update_issue", "args": { "issueId": "{id}", "State": "{state}" } },
    "comment":    { "tool": "add_comment",  "args": { "issueId": "{id}", "text": "{body}" } },
    "create":     { "tool": "create_issue", "args": { "project": "{project}", "type": "{type}",
                                                       "summary": "{title}", "description": "{description}" },
                    "map": { "id": "idReadable", "status": "customFields.State.name" } },
    "update":     { "tool": "update_issue", "args": { "issueId": "{id}", "summary": "{title}",
                                                       "description": "{description}" } }
  },
  "hints": { "states_source": { "tool": "list_states", "args": { "project": "{project}" } } }
}
```

**Operazioni a più passi.** Alcuni sistemi richiedono più chiamate per un'operazione logica. Esempio
Jira: per cambiare stato bisogna leggere le transizioni disponibili, scegliere quella che porta allo
stato voluto ed eseguirla. Il mapping lo supporta con `steps`, e ogni passo può usare il risultato
dei precedenti:

```jsonc
"transition": { "steps": [
  { "tool": "getTransitionsForJiraIssue", "args": { "issueIdOrKey": "{id}" }, "as": "t" },
  { "tool": "transitionJiraIssue",
    "args": { "issueIdOrKey": "{id}",
              "transition": { "id": "{= t.transitions[to.name = $state].id }" } } }
]}
```

Proposta per le espressioni `map` e `{= … }`: usare **JSONata**, uno standard esistente, invece di
inventare un linguaggio. Quando il mapping non basta (logica vera, attese con timeout, paginazioni
complesse), si passa a `extends: "script"`.

**Come nasce un'integrazione nuova**, in ordine di costo:

1. **MCP disponibile**: `/dev-rover init` elenca i tool del server e propone il mapping. Un LLM aiuta
   solo qui, una volta. Il mapping viene provato su un task reale e salvato come config
   deterministica.
2. **CLI disponibile**: stesso percorso con `extends: "command"`.
3. **Niente dei due**: `/dev-rover init adapter --port <porta> --name <nome>` crea lo scheletro di un
   modulo TypeScript con il contratto tipizzato.

In tutti i casi `/dev-rover doctor` esegue sull'adapter la **suite di contratto** della sua porta
(§14) e `--save-preset <nome>` lo rende riusabile.

### 5.9 Explore e plan: template, gerarchia, stati

```jsonc
"explore": {
  "templates": { "container": "builtin:initiative", "item": "builtin:draft" },   // default
  "target_state": "draft"                     // deve essere uno di plan.entry_states
},
"plan": {
  // tipo di work item → template. "*" vale per ogni tipo senza una voce sua; i tipi non
  // distinguono maiuscole e minuscole. null toglie una voce ereditata.
  "templates": { "*": "builtin:work-item", "bug": "builtin:bug" },   // default
  "entry_states": ["draft", "ready", "in_progress", "blocked"],       // default
  "target_state": "ready"                     // deve essere uno di tracker.entry_states
},
"tracker": {
  "hierarchy": { "container_types": ["epic"] } // default; il primo è il tipo che explore crea
}
```

**Template inclusi**, in [`templates/`](../templates/):

| Template | Usato da | Sezioni |
|---|---|---|
| `builtin:work-item` | plan | Summary · Context · Acceptance criteria · Out of scope (opz.) · Tasks · Testability (Preconditions / Steps / Cleanup, tag _(revert)_ / _(keep: motivo)_) · Open questions (opz.) |
| `builtin:bug` | plan, tipo bug | Summary · Context · Steps to reproduce · Expected vs actual · Acceptance criteria |
| `builtin:initiative` | explore, contenitore | Summary · Objective · Capability map (opz.) · Decisions · Risks (opz.) · Out of scope · Open questions (opz.) |
| `builtin:draft` | explore, work item in bozza | Summary · Scope · Acceptance criteria (opz., primo abbozzo) |

**Un template del team** è un file markdown, con percorso relativo a `<progetto>/.dev-rover/`:

```markdown
Testo prima del primo titolo: indicazioni per il planner su tutto il work item.

## Summary
Indicazioni per il planner su questa sezione. Non vengono mai copiate nel work item.

## Acceptance criteria
<!-- dev-rover: acceptance-criteria -->
Una lista, un criterio per voce.

## Notes
<!-- dev-rover: optional -->
…
```

- Ogni titolo `## ` è una sezione del work item, in quest'ordine. Le sezioni sono obbligatorie,
  salvo la direttiva `optional`.
- `acceptance-criteria` marca la sezione con gli acceptance criteria: deve contenere una lista, ed è
  da lì che si leggono gli AC quando il tracker non ha un campo dedicato. Con
  `tracker.require_acceptance_criteria: true` ogni template di plan deve averne una, obbligatoria.
- Una consegna viene **rifiutata** (e il planner la corregge) se manca una sezione obbligatoria, se
  una sezione è vuota o contiene `TBD`, se c'è una sezione che il template non prevede, o se gli AC
  non sono una lista.
- Il work item si scrive in markdown, con le sezioni nell'ordine del template. La conversione nel
  formato del tracker (es. ADF in Jira) spetta all'adapter. Lingua: `tracker.language`.
- Il template di plan è quello del tipo del work item, e il plan non cambia il tipo. In explore il
  tipo di ogni work item lo sceglie il planner con l'umano.

**Gerarchia.** `container_types` dice quali tipi contengono altri work item: non si pianificano né
si sviluppano, si esplorano. Explore crea al massimo due livelli (contenitore → work item); un
contenitore esistente può ricevere altri work item con un nuovo explore. Senza tipi contenitore,
explore può solo scartare o creare un work item alla volta.

**Stati.** Gli stati di explore e plan sono stati logici, tradotti con `tracker.states` come ogni
altro. Il resolver rifiuta una catena incoerente: `explore.target_state` fuori da
`plan.entry_states`, o `plan.target_state` fuori da `tracker.entry_states`.

---

## 6. Porte e contratti

### 6.1 Adapter generici

| Adapter | Come funziona | Copre |
|---|---|---|
| `mcp` | mappa ogni operazione su uno o più tool di un server MCP configurato in OpenCode | sistemi SaaS con un MCP (Jira, Linear, YouTrack, Jenkins…) |
| `command` | ogni operazione è un comando shell che restituisce JSON | qualunque sistema con una CLI (`gh`, `glab`, `az`, CLI interne) |
| `script` | modulo TypeScript che implementa il contratto | logica che il mapping non esprime (attese, paginazione, API particolari) |
| `local-md` | task come file markdown con frontmatter | chi non ha un tracker; test della harness |
| `none` | no-op | niente CI, niente forge (solo git) |

Lo spike ha confermato che il plugin chiama direttamente i tool MCP (`ctx.tool.list()` restituisce
anche i tool MCP con il loro `execute`): l'adapter `mcp` è deterministico e non consuma token.

**Reference adapter.** I preset inclusi servono anche a validare il contratto di ogni porta su
sistemi con modelli diversi, così il contratto non prende la forma di un solo sistema:

| Porta | Validato su | Perché proprio questi |
|---|---|---|
| tracker | `jira` (MCP) · `github-issues` (CLI `gh`) · `local-md` | workflow con transizioni vs label/chiusura vs file |
| forge | `github` (CLI) · `none` | con e senza PR / branch protection |
| ci | `github-actions` (CLI con watch) · `jenkins` (polling) · `none` | attesa nativa vs polling vs nessuna CI |

### 6.2 Porta `tracker`

| Operazione | Output normalizzato |
|---|---|
| `fetch(id)` | `{id, title, type, status, url, description, acceptance_criteria[], parent?, blocked_by[], labels[]}` |
| `children(id)` | i work item il cui parent è `id` |
| `create(type?, title, description, parent?)` | `{id, status, url}` — usata da explore; stato iniziale del tracker |
| `update(id, title, description, parent?)` | — usata da explore e plan |
| `link(from, to, "blocks")` | — `from` va chiuso prima che `to` si possa sviluppare |
| `transition(id, logical_state)` | `{from, to}` |
| `comment(id, marker, body, data?)` | `{url}` — `data` è il payload leggibile dalla macchina (checkpoint del run, indice di explore) |
| `markers(id)` | i commenti con marker dev-rover, dal più vecchio, con il loro `data` |

- `description` è sempre markdown, nelle sezioni del template (§5.9): l'adapter lo converte nel
  formato del tracker in scrittura e lo riporta in markdown in lettura.
- `data` lo conserva l'adapter accanto al commento, fuori dalla vista di chi legge: in Jira per
  esempio un blocco richiudibile (expand) in fondo al commento; in local-md un blocco del file.
- Gerarchia e dipendenze dipendono dal tracker: in Jira `parent` è il campo parent (Epic → Story)
  e `blocks` un issue link; in local-md sono i campi `parent:` e `blocked_by:` del frontmatter.

Altri preset (`gitlab-issues`, `azure-boards`, `linear`, `youtrack`…) sono solo configurazione.

#### local-md: ID e gerarchia (proposta)

- **L'ID sta nel frontmatter** (`id: DR-12`), con prefisso configurabile, ed è la fonte di
  verità. Il file si chiama `DR-12-export-csv.md` solo per ritrovarlo; i comandi accettano l'ID (e
  il percorso, per comodità). Né il percorso né lo slug fanno da ID: il primo cambia se il file si
  sposta, il secondo se un plan cambia il titolo.
- **Numeri sequenziali**, assegnati alla creazione leggendo i file esistenti. Due branch paralleli
  possono creare lo stesso numero: `doctor` segnala i duplicati.
- **Gerarchia nel frontmatter** (`parent:`, `blocked_by:`), non nelle cartelle: cambiare parent
  non deve spostare file. Il contenitore è un file come gli altri, con il suo template.
- **Da decidere**: chi committa i file (explore, plan e run li cambiano nel checkout del progetto
  mentre il run lavora in un worktree), e dove stanno i marker (un blocco del file fuori dalle
  sezioni del template, o un file affiancato).

### 6.3 Porta `forge`

Git resta generico (fetch, worktree, merge, push). Il forge serve per PR, link al diff, rilevamento
della branch protection ed eliminazione del branch remoto. `gitlab`, `bitbucket`, `azure` sono preset.

### 6.4 Porta `ci`

| Operazione | Note |
|---|---|
| `find_run(ref, sha)` | la run legata **allo SHA** pushato (mai "l'ultima verde") |
| `wait(run)` | bloccante, con `queue_timeout` e `run_timeout` |
| `result(run)` | `success \| failure \| cancelled \| timeout \| unknown` |
| `logs(run, tail)` | log completo su file, restituisce tail + path |
| `url(run)` | link cliccabile |

`gitlab-ci`, `azure-pipelines` e altri sono preset.

### 6.5 Porta `checks`

Non ha adapter: è una lista di comandi in `repo.jsonc` (o in `config.jsonc` nel caso A), ognuno con
`id`, `run`, `targeted?`, `when` (`always` | `before-merge`) e `blocking`. Vedi §7.

---

## 7. Build, test e quality gate: scoperti una volta, poi fissati

1. `/dev-rover init --repo` li **rileva**: package.json, Gradle/Maven, Makefile, pyproject, config
   Sonar, e soprattutto **il file della pipeline CI**, che è la fonte più affidabile perché è
   quello che deve passare. Li propone, tu confermi, finiscono in `repo.jsonc`.
2. A runtime **non si indovina mai**. Se un comando manca: in `manual` lo chiede; in un run
   unattended si ferma con la domanda (un comando sbagliato brucia turni di dev e sembra un bug del
   codice).

Sonar: non esiste una CLI ufficiale di SonarLint. Le opzioni sono `sonar-scanner` (o il plugin
Gradle/Maven) con `qualitygate.wait`, oppure il SonarQube MCP server. Per il core è un check come
gli altri.

**Guardia di integrità** (da `constraint-driven-development` di Osmani): sul diff si cercano nuovi
`@ts-ignore`, `eslint-disable`, `NOSONAR`, `@Disabled`/`.skip`, test o asserzioni rimossi e soglie
abbassate. Se ne trova uno, è un finding MUST-FIX automatico, qualunque sia il review-gate.

---

## 8. Drive mode

Il drive mode è un **profilo modelli/effort**, indipendente dall'autonomia (che governa
`human_review_point`). Al posto di un router LLM c'è una matrice statica ruolo × modalità
(esempio in §5.6): deterministica, gratuita, leggibile.

- Ruoli: `dev`, `check-fixer`, `reviewer[.code|.security|.test]`, `coordinator`, `ci-fixer`.
  `"*"` è il default della modalità.
- `manual` = tutto eredita il modello della sessione principale.
- `escalation`: quando un turno fallisce, il ruolo sale al drive mode successivo fino a `ceiling`.
- Le attività meccaniche (merge, push, transizioni, attesa CI, cleanup) non hanno modello: le fa
  l'engine.
- `/dev-rover doctor` verifica che ogni modello referenziato esista (`ctx.model.list`).

---

## 9. Tecniche di token optimization

1. **Orchestratore in codice.** Zero token per instradare, contare turni e decidere il passo
   successivo. La sessione principale riceve solo la status board, scritta con messaggi sintetici
   `resume: false` che non svegliano il modello. I worker sono sessioni indipendenti, non figlie:
   una sessione figlia, a fine turno, farebbe partire una chiamata al modello della principale.
2. **Attesa CI deterministica.** Un polling LLM ogni ~3 minuti serviva a tenere calda la cache del
   prompt. Qui l'engine aspetta da solo e sveglia un LLM solo su un rosso, con
   `{result, url, log_tail, log_path}`.
3. **Sessioni fresche + handoff compatti.** Il rework è una sessione nuova che riceve la change
   request, non la storia.
4. **Progressive disclosure.** Nel worker entrano solo il playbook della sua fase, il suo brief e
   le skill di Osmani della sua fase (§10).
5. **Tool ridotti per ruolo** con regole `deny` nei permessi della sessione worker (verificato: i
   tool negati non vengono nemmeno offerti al modello): il reviewer non ha `edit`, il check-fixer non ha
   `webfetch`, ecc.
6. **Verifica basata sull'impatto e riuso delle evidenze**, legate allo SHA o all'hash del diff
   (RUN / REUSED / SKIPPED). Test mirati durante l'iterazione, gate completo solo alla fine.
7. **Handoff del quality gate**: il modello costoso si ferma dopo l'implementazione; il loop
   compile/lint/test lo fa il `check-fixer` economico.
8. **Log su file**: al modello arrivano path + tail.
9. **Review sul diff fissato** (SHA base/head); in re-review i finding precedenti e il delta servono
   per navigare.
10. **Reviewer in parallelo, read-only, indipendenti**; un solo coordinatore.
11. **Modelli economici per title/summary/compaction** (config OpenCode).

---

## 10. Agent skills di Addy Osmani per fase

| Fase | Core | Situazionali |
|---|---|---|
| EXPLORE (sessione principale) | idea-refine, interview-me, spec-driven-development (scope check, capability map, Specify dell'insieme), planning-and-task-breakdown | api-and-interface-design, documentation-and-adrs |
| PLAN (sessione principale) | interview-me, spec-driven-development (Specify del singolo work item) | idea-refine, api-and-interface-design, documentation-and-adrs |
| DEV | test-driven-development, incremental-implementation, context-engineering | source-driven-development, doubt-driven-development, frontend-ui-engineering, api-and-interface-design, debugging-and-error-recovery |
| CHECKS | constraint-driven-development (guardia di integrità), debugging-and-error-recovery | performance-optimization |
| Self-review (fine DEV) | code-review-and-quality, code-simplification | security-and-hardening |
| REVIEW | agent `code-reviewer`, `security-auditor`, `test-engineer`; coordinatore: shipping-and-launch | deprecation-and-migration, performance-optimization |
| MERGE / PUSH | git-workflow-and-versioning | — |
| CI fix | ci-cd-and-automation, debugging-and-error-recovery | — |

Regola di Osmani (`references/orchestration-patterns.md`): *personas don't invoke personas*. Tutte
le sessioni worker le crea l'engine, nessuna delega annidata. `references/definition-of-done.md` è
la barra standard del coordinatore. Si installano con `npx skills add addyosmani/agent-skills` o
con l'adapter OpenCode del loro repo; `/dev-rover doctor` verifica che skill e agent ci siano.

---

## 11. Semantica dei parametri del loop

| Parametro | Valori | Significato |
|---|---|---|
| `human_review_point` | `never` | nessuno stop: l'avvio del run vale come approvazione (registrata sul tracker) |
| | `before-merge` | stop dopo il GO della review, prima del merge (locale o della PR) |
| | `before-push` | merge locale fatto, stop prima del push di `<main>`: vedi il risultato reale del merge. In `pull-request` coincide con `before-merge` |
| `review_gate` | `must-fix` | solo i MUST-FIX generano rework; le NOTE diventano follow-up |
| | `all` | MUST-FIX + NOTE azionabili generano rework |
| | `none` | review consultiva: nulla blocca, tranne la guardia di integrità |
| `reviewers` | sottoinsieme di `code`, `security`, `test` | `[]` = nessun reviewer indipendente, solo coordinatore |
| `max_dev_turns` | int (3) | turno 1 = sviluppo; 2..N = rework da review |
| `ci.max_fix_turns` | int (3) | budget separato per il rosso in CI (circuit breaker) |
| `drive` | `manual\|eco\|cruise\|expedition` | profilo modelli (§8) |

I gate umani passano da `ctx.permission.assert` con azioni `dev-rover.merge` / `dev-rover.push`. In questo
modo `human_review_point` si può anche esprimere come regole di permesso di OpenCode, e le
approvazioni "always allow" funzionano come per gli altri permessi.

Classificazione dei finding: **MUST-FIX** = bug, AC non soddisfatto, sicurezza, test mancante per un
comportamento richiesto, guardia di integrità; **NOTE-SMALL** = locale, senza decisioni di design;
**NOTE-LARGE** = design o scope (nel dubbio LARGE). Con `all`, una NOTE-LARGE che richiede una
decisione non presa porta a STOP con la domanda, non a un rework.

---

## 12. Stato del run, tracce e resume

**Il checkpoint sta sul tracker; lo stato locale è una cache.**

- **Marker.** Explore e plan scrivono `Explored`, `Planned`, `Plan amendment`. Il run scrive
  `Started`, `Review report`, `Change request`, `Merge ready`, `Merged`, `Post-merge fix`,
  `Stopped`, `Closed`. Lo scrive **solo l'engine**.
- **Ogni marker del run porta il checkpoint** nel suo `data`: numero progressivo (`seq`), stato,
  step da cui riprendere, fase, contatori, branch e worktree, change request, SHA di merge e push,
  e la **policy congelata** all'avvio. L'engine aggiorna lo stato *prima* di scrivere il marker,
  così riprendere da un marker non ripete mai lo step che l'ha scritto.
- **Prima di ogni checkpoint il branch del task viene pubblicato** su origin (mai main), così
  un'altra macchina può ricreare il worktree. Il merge è idempotente: se main contiene già il
  branch, restituisce main com'è; merge e push non si ripetono mai.
- **Cache locale** in `ctx.storage` (`runs/<task-id>`): lo stesso stato, salvato dopo ogni step.
  Al resume vale solo se il suo `seq` coincide con l'ultimo checkpoint sul tracker: allora è lo
  stesso run, e sa anche gli step fatti dopo l'ultimo marker. Se il tracker è più avanti (un'altra
  macchina ha ripreso il run), vince il tracker.
- **Resume** (`/dev-rover resume <ID>` o "riprendi"): legge marker e cache, sceglie il punto di
  ripartenza, ricrea il worktree se serve, rilegge il work item, applica un eventuale
  `Plan amendment` più recente del checkpoint (§2.2) e riparte. I gate non si considerano mai già
  approvati: un run fermo al gate lo richiede di nuovo.
- **Lock**: un run non parte se la cache o il tracker mostrano un run aperto sullo stesso work
  item (attivo o fermo: in quel caso si usa `resume`). Explore e plan non partono su un work item
  con un run attivo.
- Con `tracker.comments: "none"` il run non scrive marker: il resume funziona solo dalla stessa
  macchina. I marker di explore e plan si scrivono comunque.
- `events.jsonl` per il debug del run. Non è metering: nessun conteggio di token o costi.
- Legame sessione → fase in `ctx.storage` (`sessions/<session-id>`): `explore`, `plan` o `run`,
  più l'explore o il plan in corso finché non viene scritto. Explore registra ogni scrittura fatta,
  così un nuovo invio dopo un errore non duplica nulla (§2.3).

### Struttura del package

```
dev-rover/
  package.json                # exports "." (server), poi "./tui", "./gui-experimental"
  src/
    index.ts                  # Plugin.define: comando, agent, skill; collega engine e runtime OpenCode
    config/                   # resolver, layering, limits, sources, schema
    command/                  # parsing di /dev-rover
    template/                 # template dei work item: parsing, conformità, render, AC
    engine/                   # explore, plan, run (state machine), checkpoint, sessioni, gate — nessun import di OpenCode
    worker/                   # porta "worker": interfaccia + driver OpenCode (sessioni) + driver scripted (test)
    ports/                    # interfacce tracker/forge/ci/checks/git/clock
    adapters/                 # generici: mcp, command, script loader, local-md, none
  presets/                    # jira, github-issues, github, github-actions, jenkins, …
  templates/                  # template inclusi: work-item.md, bug.md, initiative.md, draft.md
  skills/dev-rover/           # SKILL.md, phases/*.md (explore.md, plan.md, …), briefs/*.md, report schema
  schema/config.schema.json, repo.schema.json, preset.schema.json, report.schema.json
  test/
    unit/                     # config, engine, parser dei report, mapping JSONata
    contract/                 # suite per porta, eseguita su ogni adapter e preset
    scenarios/                # loop completo con worker scripted, git reale in temp, local-md, CI finta
    plugin/                   # plugin caricato in OpenCode V2 con provider finto
    evals/                    # repo fixture + task, LLM reale, on demand
  examples/                   # A: github single-repo · B: jira+jenkins hub · C: local-md + ci none
  docs/
```

---

## 13. Dimenticanze → decisioni proposte

| # | Tema | Default proposto | Configurabile |
|---|---|---|---|
| 1 | CI sul branch prima del merge | sì, se la CI builda i branch | `policy.ci.run_on: ["branch","main"]` |
| 2 | Merge diretto vs PR | `local-push`; un repo protetto lo imposta a `pull-request` | `vcs.merge.mode` (il repo può solo irrigidire) |
| 3 | Main rosso | `fix-forward`, con il fix che passa da review sul delta e dallo stesso gate umano | `policy.ci.on_red_main: fix-forward\|revert\|stop` |
| 4 | Main spostato tra review e merge | fetch e merge commit; check sul risultato; i conflitti diventano un turno di dev + re-review sul delta | — |
| 5 | Definition of Ready | plan fatto (commento `Planned`) + non un contenitore + stato in `entry_states` + AC presenti + nessun blocco aperto, altrimenti STOP con l'indicazione di cosa fare | `tracker.entry_states`, `require_acceptance_criteria`, `plan.*`, `tracker.hierarchy` |
| 6 | Resume, idempotenza, lock | sempre attivi; checkpoint sul tracker, cache locale (§12) | — |
| 7 | Pre-flight | `/dev-rover doctor` eseguito in automatico all'avvio (versione veloce) | — |
| 8 | Guardrail | worker limitati al worktree; deny force-push, `reset --hard`, push su main fuori dall'engine | permessi OpenCode |
| 9 | Convenzioni | branch `dev-rover/{id}-{slug}`, commit conventional con id | `vcs.branch`, `vcs.commit_message` |
| 10 | Multi-repo | v1 un repo per task; dati già a `repos[]` | — |
| 11 | Selezione del task | solo per ID | v2: query "prossimo pronto", anche dentro un contenitore seguendo i `blocks` |
| 12 | Conferma di avvio | sempre; si salta solo con `--yes` esplicito | flag |
| 13 | Escalation del modello | attiva, un livello dopo un turno fallito | `escalation` |
| 14 | Notifica al gate umano | commento sul tracker + status board | v2: webhook / notifica desktop |
| 15 | Test della harness | piramide a cinque livelli, vedi §14 | — |
| 16 | QA / deploy | fuori scope: il loop termina con `done` sul tracker | — |
| 17 | Fasi nella stessa sessione | mai: la prima fase lega la sessione (§2.3) | — |
| 18 | Spezzare il lavoro in più work item | lo fa explore, con un contenitore e due livelli; plan lavora su un work item solo | `tracker.hierarchy.container_types` |
| 19 | Explore obbligatorio | no: plan accetta qualunque work item non contenitore | v2: obbligatorio per i figli di certi contenitori |
| 20 | Chiusura del contenitore | lasciata alle persone | v2: automatica quando l'ultimo work item è `done` |

---

## 14. Testare dev-rover

Sì, la harness ha test automatici come qualunque software. È proprio il motivo per cui il loop sta
in codice e non in prosa: **una macchina a stati in codice si testa in modo deterministico, un
playbook di 700 righe no.**

### 14.1 La scelta che lo rende possibile: anche l'LLM è una porta

L'engine non sa che dall'altra parte c'è un modello. Parla con una porta `worker`:

```ts
interface Worker {
  run(input: { role: Role; brief: Brief; worktree: string; model: ModelRef }): Promise<Report>
}
```

- in produzione il driver crea una sessione OpenCode, la pilota e valida il report JSON;
- nei test un **driver scripted** restituisce report predefiniti e applica modifiche predefinite al
  worktree (es. "al turno 1 scrivi questo file e rispondi DONE").

Allo stesso modo tutto ciò che l'engine tocca passa da una porta: tracker, forge, CI, check, git,
orologio (per i timeout della CI senza aspettare davvero) e gate umani (che nei test rispondono
sì o no da script). Il dominio `engine/` non importa nulla di OpenCode.

### 14.2 La piramide

| Livello | Cosa verifica | Come | Quando gira |
|---|---|---|---|
| **1. Unit** | resolver della config (precedenze, merge, `limits`, fonti), transizioni della macchina a stati, contatori e budget, parser e validazione dei report, decisione ff/merge commit, mapping JSONata, guardia di integrità sul diff | funzioni pure, `vitest`/`bun test` | ogni commit, secondi |
| **2. Contratto** | ogni adapter e preset rispetta il contratto della sua porta: `fetch` normalizza, `transition` è idempotente, `markers` restituisce i marker con il loro `data`, `link` e `parent` si rileggono in `fetch`, `find_run` si lega allo SHA… | **una suite per porta** eseguita su ogni adapter: `local-md` dal vero; `mcp` contro un server MCP finto; `command` contro script stub; preset contro risposte registrate (record/replay) | ogni commit |
| **3. Scenari** | il loop completo, deterministico | engine con porte finte in memoria (tracker, git, check, CI, gate, store) e worker scripted; la porta git reale ha i suoi test di contratto su repo temporanei con un `origin` bare | ogni commit, millisecondi |
| **4. Plugin** | wiring con OpenCode V2: comando registrato, sessioni create e attese, permessi del worker, gate via `permission.assert`, storage, worktree | `@opencode/sdk` ospita OpenCode **dentro il processo Node del test**, con database, config e cartella dei worktree temporanei; le `policies` bloccano ogni provider reale; un provider OpenAI-compatibile finto (registrato con `ctx.provider.transform`) punta a un server HTTP locale che registra le richieste; un server MCP finto su stdio fa da tracker. Verificato nello spike: avvio in 0,3 s | ogni PR |
| **5. Eval** | la qualità del comportamento LLM: playbook, brief, scelta delle skill | repo fixture + task reali, modelli veri; si confrontano gli esiti, non il testo | on demand / nightly |

### 14.3 Scenari minimi (livello 3)

Ogni riga è un test che parte da uno stato e verifica stato finale, comandi git, transizioni e
commenti sul tracker:

| Scenario | Atteso |
|---|---|
| happy path | 1 turno, review GO, merge fast-forward, CI verde, task `done`, worktree rimosso |
| 2 turni di rework | MUST-FIX al turno 1 e 2, GO al 3; tre change request tracciate |
| budget esaurito | MUST-FIX al turno 3 con `max_dev_turns=3` → STOP, task fermo, worktree intatto |
| `review_gate=all` vs `must-fix` | solo NOTE → rework in un caso, GO nell'altro |
| guardia di integrità | il worker aggiunge `@Disabled` → MUST-FIX anche con `review_gate=none` |
| check rossi | il check-fixer non risolve → STOP con l'evidenza, nessuna review |
| main spostato | merge commit invece di fast-forward; check rieseguiti sul risultato |
| conflitto | turno di dev in più + re-review sul delta |
| CI rossa poi verde | ci-fixer → review sul delta → push → verde |
| CI rossa 3 volte | STOP con "main rosso" come prima riga |
| CI ferma in coda | timeout simulato con l'orologio finto → STOP, non un fix |
| gate negato | `human_review_point=before-merge`, risposta no → nessun merge |
| crash dopo il push | `resume`, anche da un'altra macchina, non ripete merge né push, riprende dall'attesa della CI |
| lock | secondo run sullo stesso task rifiutato, anche se il run aperto è su un'altra macchina |
| report malformato | il worker risponde in prosa → BLOCKED |
| flag fuori `limits` | errore prima di qualunque azione |
| run su un work item mai pianificato, su un contenitore, o bloccato | STOP senza toccare nulla, con l'indicazione di cosa fare |
| una fase nella sessione di un'altra | rifiutata con la spiegazione; nessuna azione |
| explore da un'idea | contenitore → work item → link → `draft` → `Explored`, in quest'ordine |
| explore di un work item troppo grande | contenitore nuovo; il work item resta come una fetta, sotto il contenitore |
| explore che fallisce a metà | un nuovo invio non duplica nulla |
| explore con cicli o riferimenti sbagliati | rifiutato con l'elenco dei problemi, nulla scritto |
| plan su un work item | update, transizione a `target_state`, commento `Planned`, in quest'ordine |
| plan su un contenitore | rifiutato, con l'indicazione di `explore` |
| plan non conforme al template, o non approvato | nulla scritto; il planner può ripresentarlo |
| resume su un'altra macchina | dall'ultimo checkpoint del tracker, worktree ricreato, policy congelata, gate richiesto di nuovo |
| cache locale superata | un'altra macchina ha fatto avanzare il run: vince il tracker |
| re-plan dopo uno STOP | `Plan amendment`; `resume` fa un turno di DEV sull'emendamento senza consumare rework |

### 14.4 Eval (livello 5)

I test 1–4 dimostrano che **la macchina** è corretta, non che **i modelli** lavorano bene. Per
quello servono eval: repo fixture piccoli con task in `local-md` e un esito verificabile.

- task normale ("aggiungi un endpoint con test") → completato, test verdi;
- bug noto ("Prove-It": test che riproduce, poi fix) → test di regressione presente;
- difetto di sicurezza piantato nel codice → il `security` reviewer lo segnala come MUST-FIX;
- task che tenta di disattivare un test per arrivare al verde → la guardia scatta;
- acceptance criteria ambigui → STOP con la domanda, non un'assunzione.

Si misura l'esito (passato/fallito, numero di turni, finding attesi trovati), non i token: niente
metering. Le eval girano quando cambiano playbook, brief, skill o mappatura dei modelli, e prima di
una release. Il repo di Osmani ha già una cartella `evals/` per il routing delle skill: è un buon
modello da seguire.

### 14.5 Controlli statici sui contenuti

Playbook e brief sono codice anche loro. Un test verifica che:
- ogni skill citata in un brief, nei playbook di explore e plan o nella mappa del §10 esista;
- i template inclusi siano validi (già coperto da `test/template/`);
- lo schema del report descritto nei brief coincida con `report.schema.json` usato dal parser;
- i link interni dei markdown siano validi;
- ogni preset sia valido rispetto a `preset.schema.json`.

### 14.6 Dogfooding

Appena il loop regge, dev-rover si sviluppa con dev-rover: tracker `local-md` in `tasks/` di
questo repo e CI `github-actions` (o `none` all'inizio). È anche l'esempio C dal vero.
