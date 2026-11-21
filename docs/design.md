# dev-rover — design draft

> Stato: bozza 0.6 — target **OpenCode V2**. Il plugin esiste e gira in OpenCode con tracker
> `local-md`, git reale, check da shell, CI `none` e rilascio `command`; gli adapter `mcp`/preset
> (Jira, GitHub, Jenkins…), la CI e le pull request sono ancora design.
>
> Novità della 0.6: un work item su più repository, sviluppato in **tappe** (*legs*) con la sua
> **route**, gate umano a ogni tappa o solo alla prima (`policy.legs`: `halt` | `nonstop`),
> riepilogo delle tappe nella sessione principale e sul tracker (§2.4); rilasci intermedi tramite
> una logica esterna, la porta `release`, con parametri passati così come sono
> (`--release.<nome>=<valore>`, §5.10, §6.5).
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

Un work item su più repository segue lo stesso loop **una tappa alla volta**: i passi 1–9 per i
repository della tappa, poi l'eventuale rilascio, poi la tappa successiva; CLOSE solo dopo l'ultima
(§2.4).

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

### 2.4 Tappe: un work item su più repository

Un work item può toccare più repository. A volte si possono mergiare insieme nella stessa unità di
lavoro (un backend e il suo frontend); a volte no: una libreria va mergiata, e spesso pubblicata,
prima del repository che la usa, altrimenti il consumer non diventa mai verde. Oppure la stessa
attività va applicata a un elenco di repository, e conviene rivederli uno alla volta. In tutti
questi casi il work item **resta uno**: le sotto-unità non sono work item, sono **tappe** del run.

| Termine | Cosa è |
|---|---|
| **tappa** (*leg*) | un insieme di repository mergiati insieme: stessa review, stesso gate, merge e CI di tutti prima di andare avanti |
| **route** | le tappe del work item, in ordine. È una sezione del work item, scritta dal plan |
| **`[release]`** | la tappa va **pubblicata** (non solo mergiata) prima delle successive: il run chiama la logica di rilascio esterna (§6.5) |
| **`policy.legs`** | `halt` (default): il gate umano a ogni tappa · `nonstop`: un solo gate, alla prima tappa, e il sì vale per tutta la route |
| **board delle tappe** | il riepilogo di dove sta ogni tappa, nella sessione principale e sul tracker |

**La route nel work item.** Il template `builtin:work-item` ha una sezione opzionale `Route`,
marcata `<!-- dev-rover: route -->` (un template del team può chiamarla come vuole). Una voce per
tappa, in ordine:

```markdown
## Route

1. billing-model [release]: aggiunge la valuta al modello della fattura
2. billing-service, web-portal: mostrano ed esportano la valuta
```

- Formato: `<repo>[, <repo>…] [release]: <cosa consegna la tappa>`. I repository sono chiavi di
  `repos.catalog`; un repository sta in una tappa sola.
- Senza route il work item è una tappa sola, sul repository che il run risolve (§5.3): **nessun
  cambiamento** per chi lavora su un repository alla volta. Una route di una tappa con più
  repository è il caso backend + frontend: un gate solo, nessuna board.
- Il plan valida il formato e il catalogo prima del gate; il run li rivaluta all'avvio.
- Una catena (libreria → consumer) e un rollout (la stessa modifica su N repository) si scrivono
  allo stesso modo: in una catena qualche tappa è `[release]`, in un rollout nessuna.

**Il run, tappa per tappa.**

```
 FETCH ── entry check + route: formato, catalogo, adapter di rilascio per le tappe [release],
   │      release.check (la logica di rilascio dice subito se non può), parametri congelati
   ▼
 per ogni tappa n:
   SETUP          worktree per i repository della tappa; tracker → in_progress; "Started" (tappa n)
   DEV … CI       come nel loop del §2, sui repository della tappa; review su tutto il loro diff;
   │              un gate per tappa (vedi sotto); merge, push e attesa CI di ciascun repository
   │              CI rossa su un repository → fix-forward solo di quel repository
   RELEASE        solo per le tappe [release]: release.publish per ogni repository, sullo SHA verde
   │              fallito → STOP, mai ripetuto in automatico
   ARRIVE         cleanup dei worktree della tappa; "Leg done" con la board; tappa n+1
   ▼
 CLOSE            dopo l'ultima tappa: done, "Closed" con la board e le note dei rilasci
```

- **Contatori per tappa.** `max_dev_turns` e `ci.max_fix_turns` valgono per ogni tappa: ogni tappa
  è un sotto-flusso completo, con la sua review indipendente e il suo coordinatore.
- **Brief del worker.** Riceve il work item intero ma anche la **tappa** da fare (numero,
  repository, cosa consegna: le altre tappe non sono il suo lavoro) e l'**upstream**: per ogni
  repository delle tappe precedenti lo SHA su main e gli artefatti pubblicati (es.
  `billing-model 2.1.0-SNAPSHOT`), così aggiorna la dipendenza senza indovinare la versione. In un
  rollout l'upstream serve da esempio: la stessa modifica, già mergiata altrove.
- **Il tracker** torna `in_progress` a ogni tappa e arriva a `done` solo dopo l'ultima.
- **Non atomico.** I repository di una tappa si pushano uno dopo l'altro: se il push del secondo
  fallisce, il primo è già su main. Il checkpoint lo sa e il resume riparte dal secondo.

**Fermarsi alle tappe: `policy.legs`.** `human_review_point` dice *dove* sta il gate in una tappa
(prima del merge o del push); `legs` dice *in quali tappe* c'è:

| `legs` \ `human_review_point` | `before-merge` / `before-push` | `never` |
|---|---|---|
| **`halt`** (default) | gate in ogni tappa, nel punto scelto | gate in ogni tappa, prima del merge: la sosta è stata chiesta esplicitamente |
| **`nonstop`** | gate solo nella prima tappa; il messaggio dice che il sì copre la route | nessun gate |

- La review dei worker e il coordinatore ci sono **sempre**, in ogni tappa: `nonstop` toglie solo la
  sosta umana. Un MUST-FIX fa rework, un BLOCKED ferma, come sempre.
- Con una tappa sola `legs` non conta: vale `human_review_point` come oggi.
- Nella tappa `[release]`, se la logica di rilascio offre `preview`, il gate mostra anche cosa
  verrà pubblicato (versione, changelog): un sì solo per merge e rilascio della tappa.
- Si sceglie come ogni policy: config del team, `config.local`, flag `--legs=halt|nonstop`, con i
  `limits` del team (es. `"policy.legs": ["halt"]`). Alla **conferma di avvio** di un work item con
  più tappe la route e il valore di `legs`, con la sua fonte, sono le prime righe: se il valore
  viene solo dal default, la conferma chiede esplicitamente di scegliere. Il plan non scrive
  `legs` nel work item: come fermarsi è una scelta del run, non un requisito.

**La board delle tappe.** Una tabella markdown, uguale nella sessione principale e sul tracker:

```
**Route of ABC-12**: 1 of 2 legs done · legs: halt

| Leg | Repositories | Delivers | Status |
|---|---|---|---|
| 1 | billing-model [release] | aggiunge la valuta… | done: billing-model 4f2a9c1, published billing-model 2.1.0-SNAPSHOT |
| 2 | billing-service, web-portal | mostrano ed esportano… | **stopped** at merge |
```

- In sessione (messaggio sintetico, nessuna chiamata al modello) all'avvio di ogni tappa, a ogni
  gate, a ogni **STOP** e al **resume**, e alla fine: chi arriva su una sessione ferma vede subito
  a che punto è la route, senza chiederlo. Anche `/dev-rover status <ID>`.
- Sul tracker nei commenti `Started` (prima tappa), `Merge ready`, `Leg done`, `Stopped` e
  `Closed`, così il riepilogo c'è anche per chi riprende da un'altra macchina.

**Resume ed emendamenti.** Il checkpoint porta la route congelata, la tappa corrente, lo stato di
ogni repository (worktree, SHA di merge e push, CI verde, pubblicazione) e i parametri di
rilascio: il resume non rifà mai una tappa finita né un rilascio riuscito, e ricrea solo i worktree
della tappa corrente. Un `Plan amendment` può cambiare le tappe non ancora iniziate; se cambia i
repository di una tappa finita o in corso il run si ferma: è un work item nuovo.

**Fuori, per ora.** Tappe in parallelo; un repository in due tappe; saltare una tappa fallita di un
rollout e proseguire con le altre (oggi è uno STOP come gli altri); la PR unica su più repository.

### 2.5 Parallelismo

Tre livelli indipendenti, ognuno con il suo grado; **1 = in sequenza**, il default. Si sceglie come
ogni policy (config, `config.local`, flag `--parallel-work-items=<n>`, `--parallel-legs=<n>`,
`--parallel-repos=<n>`) e il team può limitarlo con i `limits` (es.
`"policy.parallel.work_items": { "max": 3 }`).

```jsonc
"policy": {
  "parallel": {
    "work_items": 1,   // (c) work item di un contenitore sviluppati insieme, seguendo i "blocks"
    "legs": 1,         // (b) tappe della route che non dipendono l'una dall'altra
    "repos": 1         // (a) repository della stessa tappa sviluppati da sessioni separate
  }
}
```

```
 (c) work_items          /dev-rover run EPIC-7 ─▶ figli pianificati, in ordine di "blocks"
                          ├─ run ABC-1 ─────────────▶ done ─┐
                          ├─ run ABC-2 ──────▶ done         ├─▶ ABC-4 (bloccato da 1 e 3) parte
                          └─ run ABC-3 ───────────▶ done ───┘
 (b) legs                route: 1. lib [release]  2. svc-a (after 1)  3. svc-b (after 1)
                          leg 1 ─▶ leg 2 ┐
                                 └▶ leg 3 ┘ insieme, ognuna con review, gate, merge e CI sue
 (a) repos               tappa "backend, frontend": un dev per repository, poi una review sola
                          dev(backend) ┐
                          dev(frontend)┴─▶ checks per repo ─▶ review dell'intera tappa
```

**(c) Work item di un contenitore.** `/dev-rover run <CONTENITORE>` (e `resume <CONTENITORE>`) è
un orchestratore sopra i run (`src/engine/container.ts`):

- legge i figli e lascia fuori, dicendo perché, quelli già `done`, non pianificati, contenitori,
  con un run attivo altrove, o bloccati da work item **fuori** dal contenitore non ancora chiusi;
- **una conferma** per tutto (elenco, ordine, grado di parallelismo, policy); i gate di merge
  restano quelli di ogni work item;
- avvia fino a N run, e un figlio solo quando i suoi `blocks` dentro il contenitore sono `done`;
- ogni figlio è un run normale: worktree, marker, checkpoint e gate suoi. Un figlio fermato in
  precedenza viene **ripreso** (`resume`), non ripartito;
- uno STOP di un figlio non ferma quelli in corso, ma non ne parte nessuno nuovo; alla fine la
  sessione riceve il riepilogo (fatti, fermati, non partiti e perché) e `/dev-rover resume
  <CONTENITORE>` prosegue da lì;
- `/dev-rover stop <CONTENITORE>` ferma tutti; `stop <figlio>` ferma solo quel run;
- il titolo della sessione mostra `n di m done` e i figli in corso.

**(a) Repository di una tappa.** Con `repos > 1` e una tappa con più repository, il turno di dev si
divide: una sessione per repository (fino a N insieme), ognuna con il suo worktree, il work item
intero e `parallel.repos` nel brief, cioè gli altri repository "sviluppati adesso da altri". Check
per repository come sempre, **una review sola** sull'intera tappa. Nel rework ogni finding va al
repository che nomina (`<repo>: …` nella location, o `in <repo>` nel titolo); quelli che non ne
nominano nessuno vanno a tutti; un repository senza nulla da sistemare non lavora. Rischio noto (il
*drift* BE/FE di `super-dev-loop`): per questo il plan scrive nel Context il **contratto** tra i
repository della stessa tappa, e il playbook del dev dice di fermarsi con la domanda (BLOCKED) se il
contratto non decide ciò che serve, invece di inventarlo. Il primo BLOCKED ferma il run.

**(b) Tappe.** Nella route una tappa dice da quali tappe precedenti dipende: `3. svc-b (after 1): …`.
Senza `(after …)` dipende dalla precedente, quindi le route scritte prima non cambiano e restano una
catena. Con `legs > 1` ogni tappa le cui tappe precedenti sono chiuse parte con un ciclo suo (fino a
N insieme): step, turni, contatori, gate e review sono della tappa (`LegProgress.run`, salvato nel
checkpoint); con una tappa alla volta quel ciclo è lo stato del run stesso, come prima. L'upstream
nel brief sono le tappe precedenti già chiuse. Lo STOP di una tappa ferma il run: le altre finiscono
lo step in corso e si fermano; `resume` riprende tutte le tappe in corso e non rifà quelle chiuse
né i rilasci. Il run si chiude (`Closed`) quando l'ultima tappa è chiusa.

**Git.** Le operazioni che toccano lo stesso repository (fetch, worktree, merge, push, cleanup)
vanno una alla volta, anche tra run diversi dello stesso processo: i worktree condividono ref e lock,
e due `fetch` insieme possono fallire.

**Comune ai livelli.** Più push sullo stesso main rendono più frequente "main spostato": il merge lo
gestisce già (nuovo merge, check sul risultato, fino a 3 tentativi). Gate concorrenti sono richieste
di permesso distinte, ognuna con il suo work item nel testo.

---

## 3. Architettura

```
 ┌───────────────────────────── OpenCode V2 server ─────────────────────────────┐
 │                                                                              │
 │  plugin "dev-rover" (server part)                                            │
 │  ┌────────────────────────────────────────────────────────────────────────┐  │
 │  │ config resolver ── layering, schema, sources, freeze per run            │  │
 │  │ engine ─────────── state machine, contatori, gate, resume (codice)      │  │
 │  │ ports ──────────── tracker · forge · ci · checks · release              │  │
 │  │   └ adapters ───── built-in + locali (.dev-rover/adapters) + npm        │  │
 │  │ session driver ─── crea le sessioni worker, modello/effort dal router,  │  │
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

Verificato con lo spike del 2026-11-18 su OpenCode 2.3.2, poi con il plugin vero (`src/index.ts`) ospitato
in OpenCode 2.3.2 nei test di `test/plugin/` (2026-11-19):

| Pezzo di dev-rover | API V2 | Esito |
|---|---|---|
| Comando `/dev-rover` con sottocomandi (vedi sotto) | `ctx.command.transform` | ✅ L'executor viene **atteso**: il run parte staccato e il comando ritorna subito |
| Sessioni worker | `ctx.session.create({ location: worktree, model, permissions, metadata })` → `prompt` → `wait` → `context` | ✅ Sessioni **indipendenti**, non figlie: con `parentID` ogni fine turno sveglia l'LLM della sessione principale. Nel test del run, zero richieste al modello della sessione principale |
| Modello ed effort per livello (drive mode) | `model: { providerID, id, variant }` alla creazione della sessione | ✅ Il variant arriva nella richiesta al provider (es. `reasoning_effort: "high"`) |
| Contesto iniettato nel worker | `ctx.session.instructions.entry.put` | ✅ Playbook del ruolo, le skill del ruolo (§10) e il brief, in `skills/dev-rover/roles/` |
| Tool ridotti per ruolo | regole `deny` nei `permissions` della sessione | ✅ Reviewer e coordinatore senza `edit`; tutti i worker senza `question`, `subagent`, `git push`, `git reset --hard`. Le regole sulla shell sono una cortesia, non una garanzia (`git -C . push` passa): la protezione vera è la branch protection del remote |
| Worker che non restano appesi | hook `permission.evaluate` + timeout del turno | ✅ In una sessione worker (riconosciuta da `metadata.devRover`) una richiesta che chiederebbe all'umano viene negata subito, con il motivo: nessuno la guarda. Un turno oltre i 60 minuti viene interrotto e vale BLOCKED |
| Agent `dev-rover-*` | `ctx.agent.transform` | ❌ L'editor degli agent può solo modificare o togliere, non aggiungere: i worker usano l'agent di default, con playbook e permessi della sessione |
| Worktree | `git worktree` dall'adapter git, in `vcs.worktrees` (default `../worktrees`) | Scelto al posto di `ctx.worktree.create`, che crea in detached HEAD e decide da sé la cartella: l'adapter git controlla branch e percorso e si testa con repository veri |
| Gate umani | `ctx.permission.assert({ action: "dev-rover.merge", resources, metadata })` | ✅ Ma la policy di base di OpenCode **permette tutto** (`* * allow`): senza una regola, `assert` passa senza chiedere. Il plugin registra un hook `permission.evaluate` che trasforma `allow` in `ask` per le azioni `dev-rover.*`; un `deny` esplicito resta definitivo |
| Gate di avvio, explore e plan (`dev-rover.run`, `.explore`, `.plan`) con il testo | `ctx.permission.assert` con il testo nei metadata; per il run anche un messaggio con il testo | ✅ (plan e run nei test del plugin) |
| Tool di consegna di explore e plan, nella sessione principale | `ctx.tool.transform`: `dev_rover_plan`, `dev_rover_explore` (`codemode: false`) | ✅ Il modello chiama il tool, l'engine valida, chiede il gate e scrive |
| Legame sessione → fase (explore, plan o run) | ID della sessione nell'executor del comando e nei tool, + `ctx.storage` | ✅ |
| Risposte ai comandi | `ctx.session.prompt` e hook `context` per i resoconti | Il comando e la risposta restano nella cronologia. `explore` e `plan` aprono il dialogo; per gli altri il modello riceve solo il resoconto del plugin e non ha tool. |
| Status board | `ctx.session.synthetic({ text, description: text, …, resume: false })` | Nessuna chiamata al modello. Il messaggio resta nell'inbox fino al risveglio successivo, ma Desktop può già mostrarlo come notifica nella timeline grazie a `description`. Lo stato del run va anche nel **titolo** della sessione (`ctx.session.update`). |
| Stato del run | `ctx.storage` (per progetto) + commenti con marker sul tracker | ✅ |
| Adapter `mcp` | `ctx.tool.list()` → tool MCP con `execute` → chiamata diretta | ✅ nello spike; l'adapter non è ancora scritto |
| Modelli e skill | `ctx.model.list()`, `ctx.skill.list()` in `/dev-rover doctor`; `ctx.skill.list({ location })` restituisce anche il **contenuto** di ogni skill | ✅ |
| Router dei modelli | `ctx.session.create({ model, permissions: [* * deny], metadata })` → `prompt` → `wait` → `context`: una sessione per incarico, senza tool | ✅ La decisione e la sua ragione restano nella sessione del router; provato nel test del plugin |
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
- I flag del run sono le chiavi di config in kebab-case (`--drive-mode`, `--human-review-point`,
  `--legs`, `--review-gate`, `--max-dev-turns`, …) più `--yes`, che salta la conferma di avvio.
- `--release.<nome>=<valore>` passa un parametro alla logica di rilascio (§5.10): dev-rover non ne
  conosce né il nome né il significato, lo consegna com'è.
- Valgono i `limits` del team (§5.4): un flag fuori limite è un errore, non viene ignorato in silenzio.
- In linguaggio naturale, nella stessa sessione, "riprendi" o "continua" equivalgono a
  `/dev-rover resume` sul run attivo. *(Non ancora implementato: oggi serve il comando.)*

Nomi coerenti in tutto il resto: tool `dev_rover_plan` e `dev_rover_explore`, azioni di permesso
`dev-rover.explore` / `dev-rover.plan` / `dev-rover.run` / `dev-rover.merge` / `dev-rover.push`,
marker `[dev-rover]` sul tracker, branch di default `dev-rover/{id}-{slug}`.

Le sessioni worker hanno titolo `dev-rover · <id> · <ruolo> #<turno>` e `metadata.devRover`
(task, ruolo, turno), così si ritrovano nell'elenco delle sessioni. La status board nella sessione
principale ne riporta gli ID, e il titolo della sessione principale mostra lo stato corrente del
run (`dev-rover · ABC-12 · review #1`).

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
| **Modelli** | drive mode → modello/effort massimo | ogni utente (dipende dal suo abbonamento) | spesso |

Ogni tipo vive nel posto del suo proprietario. Le credenziali **non vivono mai** nei file di
dev-rover: stanno nell'autenticazione MCP/integrazioni di OpenCode o in variabili d'ambiente.

### 5.2 I file

| File | Proprietario | Committato? | Contiene |
|---|---|---|---|
| `~/.config/dev-rover/config.jsonc` | tu | no | drive mode → modelli (proposti da `init`); tue preferenze di default |
| `<progetto>/.dev-rover/config.jsonc` | team | sì | tracker, forge, CI, stati, plan, catalogo repo, policy del team, limiti |
| `<progetto>/.dev-rover/templates/*.md` | team | sì | template del work item, se il team non usa quelli inclusi (§5.9) |
| `<progetto>/.dev-rover/config.local.jsonc` | tu | no (gitignored) | tuoi override sul progetto |
| `<repo>/.dev-rover/repo.jsonc` | owner del repo | sì, nel repo | comandi dei check, main branch, job CI, regole di merge, logica di rilascio del repo |
| flag del comando | tu, per un run | — | `/dev-rover run ABC-12 --drive-mode=expedition --human-review-point=never` |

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

Un work item con una **route** (§2.4) nomina i suoi repository da sé, e `resolve` non serve. Ogni
repository della route usa la config effettiva con il **suo** `repo.jsonc`: check, main branch,
job CI e logica di rilascio sono quelli del repository; la policy (congelata all'avvio) è una sola
per tutto il run.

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
  "drive_mode.default": ["manual", "eco", "cruise"],              // niente expedition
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
   "$schema": "https://dev-rover.ai/config.schema.json",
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
   "$schema": "https://dev-rover.ai/config.schema.json",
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
    "cleanup": ["worktree", "local-branch", "remote-branch"],
    "worktrees": "../worktrees"           // default: <worktrees>/<task>/<repository>
  },
  "policy": {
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
   "$schema": "https://dev-rover.ai/repo.schema.json",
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
// ~/.config/dev-rover/config.jsonc   (tuo, proposto da /dev-rover init)
{
  "drive_mode": {
    "default": "cruise",                                     // senza --drive-mode; se manca, eco
    "eco":        "github-copilot/claude-haiku-5.5#low",     // provider/model ID del provider#effort
    "cruise":     "github-copilot/gpt-6.1-sol#medium",
    "expedition": "github-copilot/claude-opus-5.5#high"
  },
  "escalation": { "enabled": true, "after_failed_turns": 1 },
  "router": { "model": "github-copilot/claude-haiku-5.5#medium" }   // default: il modello del livello più basso
}
```

### 5.7 Ciclo di vita della configurazione

| Comando | Cosa fa |
|---|---|
| `/dev-rover setup` | Wizard rilanciabile: rivede tutta la configurazione, una sezione o i warning di `doctor`. Parte dai default di `init` se la config manca. Chiede i dettagli in base al tracker, alla CI e al rilascio scelti; propone check e modelli. Mostra l'anteprima, salva alla conferma ed esegue `doctor`. Non modifica `opencode.json(c)` o gli override. |
| `/dev-rover init` | Genera la configurazione di partenza senza domande e non sovrascrive file di configurazione esistenti. |
| `/dev-rover init --repo <path>` | Solo il `repo.jsonc` di un repo: scoperta dei check e del job CI, conferma, scrittura. |
| `/dev-rover doctor` | Valida lo schema e verifica i requisiti degli adapter (MCP presenti e autenticati, CLI installate, variabili d'ambiente). Prova il tracker leggendo un task, i comandi dei check (eseguibili), la CI (raggiungibile), i modelli (`ctx.model.list`), le skill, gli agent e i template del plan. |
| `/dev-rover config [chiave]` | Config effettiva con la **fonte** di ogni valore. È la stessa tabella che appare alla conferma di avvio. |
| `/dev-rover run <id>` | Risolve, valida, mostra la tabella, chiede conferma e congela la config nel run. |

Esempio di output di `/dev-rover config`, durante un run lanciato con `--drive-mode=cruise`:

```
drive_mode.default         "cruise"       flag --drive-mode
drive_mode.eco             "github-copilot/claude-haiku-5.5#low"   ~/.config/dev-rover/config.jsonc
policy.human_review_point  before-merge   .dev-rover/config.jsonc   [limit: before-merge|before-push]
policy.review_gate         must-fix       default
policy.max_dev_turns       3              default
vcs.merge.mode             pull-request   billing-service/.dev-rover/repo.jsonc
```

Il percorso dal punto di vista di chi usa dev-rover è in [getting-started.md](getting-started.md).

### 5.8 Adapter, preset e integrazioni nuove

Il principio: **le integrazioni sono configurazione, non codice.** Ogni porta ha pochi adapter
scritti in codice; i sistemi concreti (Jira, Jenkins, YouTrack…) sono **preset**, cioè
configurazioni già pronte di un adapter generico. Inclusi: **`jira`** (tracker, via il server MCP
Atlassian) e **`jenkins`** (CI multibranch, via il server MCP Jenkins), in
[`presets/`](../presets/). *(Da fare: `init` che propone il mapping, `--save-preset`.)*

```jsonc
// .dev-rover/config.jsonc
"tracker": {
  "adapter": "jira",
  "options": { "cloudId": "acme.atlassian.net", "project": "ABC", "site": "acme.atlassian.net" },
  "states": { "ready": "Ready for Development", "in_progress": "In Progress", "in_review": "Developer review", "done": "Ready to Test" },
  "hierarchy": { "container_types": ["Epic"] }
},
"ci": { "adapter": "jenkins" }
// <repo>/.dev-rover/repo.jsonc
"ci": { "options": { "job": "Platform And Billing/admin-ui" } }
```

- **jira**: lettura con `getJiraIssue` (markdown), figli con JQL `parent = <id>`, transizione con la
  transizione che porta allo stato (letta con `listJiraIssueTransitions`), link `Blocks` con
  `createJiraIssueLink`, commenti in markdown (gli ultimi 100). Una descrizione con pannelli,
  media o menzioni torna in HTML e non corrisponde al template: la riscrive il plan.
- **jenkins**: la build del ramo è `<job>/<ramo>`; lo SHA si legge dal log (`Obtained Jenkinsfile
  from <sha>`), perché la build non lo riporta. Conta solo la build di quello SHA: se nel frattempo
  ne parte una più recente di un altro commit, l'attesa scade (`queue_timeout`) invece di prendere
  una build sbagliata. Il log di un fallimento è filtrato sulle righe utili.
- Verificati contro risposte registrate dai server veri (test `test/adapters/presets.test.ts`), non
  ancora con un run completo su un progetto reale.

```
"adapter": "jira"
   │ 1. built-in?   tracker: local-md · mcp · command · script
   │                ci:      none · mcp · command · script
   │                release: none · command · skill · mcp · script
   │ 2. preset, nel primo posto in cui c'è <nome>/preset.jsonc:
   │      <progetto>/.dev-rover/adapters/  →  le voci di "adapters" (cartelle, o pacchetti npm
   │      con una cartella presets/)  →  presets/ di dev-rover
   ▼
preset jira = { port: "tracker", extends: "mcp", options: { server, operations, … } }
   │ le "options" della config si fondono sopra quelle del preset (oggetti per chiave)
   ▼
adapter generico "mcp" ──▶ tool del server MCP configurato in OpenCode (ctx.tool, nessun modello)
```

Per chi usa la config non c'è differenza tra preset e adapter scritto in codice: scrive sempre
`"adapter": "<nome>"`. `/dev-rover doctor` dice da dove arriva ogni adapter e, per quelli MCP, se il
server offre tutti i tool che le operazioni usano.

**Struttura di un preset**: una cartella `<nome>/` con `preset.jsonc` (schema
[`schema/preset.schema.json`](../schema/preset.schema.json)) ed eventualmente il modulo di uno
`script`. Si tiene nel progetto, in una cartella condivisa o in un pacchetto npm.

```jsonc
// .dev-rover/adapters/youtrack/preset.jsonc
{
  "port": "tracker",
  "extends": "mcp",                                   // mcp | command | script (release: anche skill)
  "options": {
    "server": "youtrack",                              // il server MCP come si chiama in OpenCode
    "operations": {
      "fetch": {
        "tool": "get_issue", "args": { "issueId": "{id}" },
        "map": { "id": "idReadable", "title": "summary", "status": "customFields.State.name", "description": "description" }
      },
      "transition": { "tool": "update_issue", "args": { "issueId": "{id}", "State": "{state}" } },
      "comment":    { "tool": "add_comment",  "args": { "issueId": "{id}", "text": "{body}" } },
      "comments":   { "tool": "list_comments", "args": { "issueId": "{id}" }, "select": "comments", "map": { "body": "text" } },
      "create":     { "tool": "create_issue", "args": { "project": "{options.project}", "summary": "{title}", "description": "{description}" },
                      "map": { "id": "idReadable" } }
    }
  }
}
```

```jsonc
// .dev-rover/config.jsonc: il progetto aggiunge solo ciò che è suo
"tracker": { "adapter": "youtrack", "options": { "project": "ABC" } }
```

**Operazioni.** Ogni operazione è un passo o una lista di `steps`; ogni passo chiama un `tool`
(mcp) o un comando `run` (command). Il risultato si legge con `select` (cosa tenere) e `map` (campo
→ espressione, applicato a ogni elemento di una lista). Espressioni: **JSONata**.

- `{id}`, `{options.project}`: un valore dello scope; da solo nella stringa mantiene il suo tipo.
- `{= espressione }`: JSONata sullo scope, dove ogni voce è anche una variabile `$nome`.
- `as`: il risultato di un passo entra nello scope dei passi successivi.

```jsonc
"transition": { "steps": [
  { "tool": "getTransitionsForJiraIssue", "args": { "issueIdOrKey": "{id}" }, "as": "t" },
  { "tool": "transitionJiraIssue",
    "args": { "issueIdOrKey": "{id}", "transition": { "id": "{= t.transitions[to.name = $state].id }" } } }
]}
```

**Cosa chiede ogni porta.**

| Porta | Operazioni (scope) | Risposta attesa dopo select/map |
|---|---|---|
| tracker | `fetch` (id), `children` (id), `create` (type, title, description, parent), `update` (id, title, description, parent), `link` (from, to, kind), `transition` (id, state), `comment` (id, marker, body), `comments` (id) | `fetch`: `{ id?, title, type?, status, url?, description, acceptance_criteria?, parent?, blocked_by? }`; `children`: lista; `create`: `{ id, status?, url? }`; `comments`: lista di `{ body }` |
| ci | `find` (repo, sha, branch), `status` (run) opz., `logs` (run) opz. | `[{ id, sha?, status, result?, url? }]`; `logs`: testo |
| release | `check`, `preview`, `publish` (taskId, repo, leg, mainBranch, params, worktree, sha) | `{ ok, reason? }`, testo, la pubblicazione |

- **Tracker**: obbligatorie `fetch`, `transition`, `comment`, `comments`; le altre servono a explore
  e ai contenitori. Le descrizioni sono markdown in entrambe le direzioni. Senza
  `acceptance_criteria` gli AC si leggono dalla sezione marcata del template. I dati del
  checkpoint viaggiano **dentro il commento**, in un blocco ` ```dev-rover-data `, così qualunque
  tracker li conserva; i commenti senza marker `**[dev-rover] …**` si ignorano.
- **CI**: l'attesa la fa dev-rover, senza modello: interroga `find` ogni `poll` secondi (default
  30) fino alla run di **quello** SHA (una run senza `sha` vale solo se è l'unica), con
  `queue_timeout` e `run_timeout` della policy; su un fallimento legge `logs`. Le options della CI si
  fondono con quelle del `repo.jsonc` di ogni repository (es. il job).
- **command**: nella riga di comando entrano solo parole semplici (`{id}`); tutto lo scope arriva
  come JSON su stdin (o il testo di `stdin`) e la risposta si legge da stdout. Un valore con spazi o
  caratteri della shell viene rifiutato invece di essere interpolato.
- **script**: `options.module` (relativo al preset o al progetto) esporta di default
  `(options, context) => porta`; `context` ha `projectDir`, `templates`, `callTool(server, tool,
  args)`, `shell`, `signal`. Si carica al primo uso. Serve quando il mapping non basta.

**Come nasce un'integrazione nuova**, in ordine di costo:

1. **MCP disponibile**: un preset `extends: "mcp"`. *(Da fare: `/dev-rover init` che elenca i tool
   del server, propone il mapping con l'aiuto di un LLM, lo prova su un task reale e lo salva.)*
2. **CLI disponibile**: un preset `extends: "command"`.
3. **Niente dei due**: un preset `extends: "script"` con il suo modulo.

`/dev-rover doctor` verifica la risoluzione e, per MCP, i tool. *(Da fare: la suite di contratto
della porta eseguita sull'adapter, §14.)*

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
| `builtin:work-item` | plan | Summary · Context · Acceptance criteria · Out of scope (opz.) · Route (opz., §2.4) · Tasks · Testability (Preconditions / Steps / Cleanup, tag _(revert)_ / _(keep: motivo)_) · Open questions (opz.) |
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
- `route` marca la sezione con le tappe (§2.4), al massimo una per template; di solito è anche
  `optional`. Il plan ne valida il formato e i repository contro `repos.catalog`.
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

### 5.10 Tappe e rilasci

```jsonc
// <progetto>/.dev-rover/config.jsonc (team)
"policy": { "legs": "halt" },                  // default; "nonstop" = un gate solo, alla prima tappa
"release": {
  "adapter": "command",                        // mcp | command | script | none (default)
  "options": { "publish": { "run": "./scripts/release.sh" } },
  "params":  { "kind": "snapshot" }            // default del team, passati così come sono
},
"limits": { "release.params.kind": ["snapshot"] }   // il team può restringere anche un parametro
```

```jsonc
// billing-model/.dev-rover/repo.jsonc (owner della libreria)
"release": {
  "adapter": "gradle-library-release",         // un preset del team, §5.8
  "params": { "bump": "minor" }
}
```

```
/dev-rover run ABC-12 --legs=nonstop --release.kind=release --release.bump=patch
```

**Perché una logica esterna.** Snapshot, release, tag, changelog, registry: ogni tecnologia ha i
suoi concetti e i suoi passi (Gradle con `-SNAPSHOT` pubblicato dalla pipeline di main, npm con dist
tag, un job Jenkins sul tag, una skill di release con changelog…). Il flusso non può conoscerli:
sa solo **quando** serve una pubblicazione (dopo che la tappa `[release]` è su main e verde) e
**cosa** deve ottenere (gli artefatti che le tappe successive useranno). Il **come** è della porta
`release` (§6.5), configurata come le altre porte, per progetto o per repository.

**I parametri: dev-rover fa da passacarte.**
- `release.params` è un oggetto libero: nomi (`[a-z0-9_-]`) e valori li decide la logica di
  rilascio. Dal flag `--release.<nome>=<valore>` arrivano come stringhe.
- Seguono il layering di ogni altra chiave (default < utente < team < local < repo < flag), con la
  fonte nella tabella della conferma di avvio, e i `limits` del team.
- Si **congelano** all'avvio, per repository, come la policy: `resume` non prende flag, e un'altra
  macchina usa gli stessi.
- Arrivano alla logica di rilascio invariati, in `check`, `preview` e `publish`.
- Un preset di rilascio può dichiarare lo schema dei suoi parametri (`params.schema.json`): allora
  il resolver li valida e la conferma di avvio chiede quelli obbligatori mancanti. Senza schema
  passano senza controlli.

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
- **I marker stanno nel file**, dopo la riga `<!-- dev-rover:log -->`: ogni voce comincia con un
  commento `<!-- dev-rover:marker {…} -->` che porta marker, ora e `data`; la descrizione è solo
  ciò che sta prima. Il file resta leggibile, e un commento HTML non compare nel markdown reso.
- **Chi committa i file**: per ora nessuno. dev-rover li modifica nel checkout del progetto
  (`tracker.options.dir`, default `tasks`), e li committa chi lavora sul progetto. Gli stati non
  mappati in `tracker.states` si scrivono con il nome logico (`ready`, `in_progress`, …).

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

### 6.5 Porta `release`

Pubblica i repository di una tappa `[release]` perché le tappe successive li usino. È l'unico punto
in cui entra la tecnologia: il core sa quando chiamarla e cosa ottenere, non come si rilascia.

| Operazione | Quando | Output |
|---|---|---|
| `check(repo, leg, main, params)` *(opz.)* | all'avvio, prima di toccare qualcosa | `undefined` se si può, altrimenti il motivo: il run non parte e lo dice (es. "la pipeline di main non pubblica snapshot: rilancia con `--release.kind=release`") |
| `preview(repo, leg, worktree, main, params)` *(opz.)* | al gate della tappa, in sola lettura | testo mostrato all'umano: versione, changelog, tag, job |
| `publish(repo, leg, worktree, main, params, sha)` | dopo merge, push e CI verde della tappa | `{ status: published \| failed, summary, artifacts: [{ name, version, … }], url?, notes? }` |

- **Idempotente per (repo, sha)**: se lo SHA è già pubblicato, `publish` restituisce la
  pubblicazione esistente invece di rifarla. È ciò che rende sicuro il resume dopo un crash a metà.
- **Mai ripetuto in automatico** dopo un `failed`: tag e versioni di solito sono immutabili, e
  solo una persona sa cosa è successo. Il run si ferma; un `resume` esplicito richiama `publish`
  sullo stesso SHA.
- **Evidenza, non speranza**: `published` vuol dire pubblicato davvero per quello SHA (job finito
  con successo, stage di pubblicazione eseguito), non "in coda" o "un build verde qualunque". La
  verifica spetta all'adapter, che conosce il sistema.
- `artifacts` arriva nel brief dei worker delle tappe successive (`upstream`, §2.4); `notes`
  finisce nel commento di chiusura (es. "billing-service dipende da uno snapshot: rilascia
  billing-model e aggiorna la dipendenza con un work item successivo").
- Adapter come per le altre porte (§6.1): `command` (uno script che riceve l'input come JSON su
  stdin e risponde JSON), `skill`, `mcp` (es. il trigger del job sul tag e l'attesa, come per la
  CI), `script` (TypeScript).
- **`skill`**: una release che richiede giudizio (changelog scritto da un LLM, scelta della
  versione) la fa una **skill del team**, es. `pnb-library-release`. Per ogni operazione dev-rover
  apre una sessione senza umano con il playbook `roles/releaser.md`, la skill nel contesto e
  l'operazione nel brief, e legge la risposta JSON. `check` e `preview` sono in sola lettura
  (`edit` negato, niente push); `publish` può pushare tag e commit di rilascio, mai in force.
  Opzioni: `skill` (obbligatoria), `model` (default: il modello della sessione principale),
  `timeout` in minuti (60), `check` e `preview` (`false` per saltarli). `/dev-rover doctor`
  verifica che la skill esista.

```jsonc
// s-common/.dev-rover/repo.jsonc
"release": {
  "adapter": "skill",
  "options": { "skill": "pnb-library-release", "model": "github-copilot/gpt-6.1-sol#high" },
  "params": { "kind": "release" }
}
```

### 6.6 Porta `checks`

Non ha adapter: è una lista di comandi in `repo.jsonc` (o in `config.jsonc` nel caso A), ognuno con
`id`, `run`, `targeted?`, `when` (`always` | `before-merge`) e `blocking`. Vedi §7.

---

## 7. Build, test e quality gate: scoperti una volta, poi fissati

1. `setup` propone i check locali in base a `package.json`, Gradle, Maven e ai target espliciti del
   Makefile. Sono proposte: il team può usare moduli, task e flag diversi, o avere requisiti
   specifici nella pipeline CI, che oggi non viene interpretata. Il wizard li salva solo dopo
   conferma; `init --repo` genera uno scheletro per un singolo repository.
2. A runtime **non si indovina mai**: si usano i comandi configurati. Se non ce ne sono, `doctor`
   lo segnala perché il lavoro non verrà verificato da check locali.

Sonar: non esiste una CLI ufficiale di SonarLint. Le opzioni sono `sonar-scanner` (o il plugin
Gradle/Maven) con `qualitygate.wait`, oppure il SonarQube MCP server. Per il core è un check come
gli altri.

**Guardia di integrità** (da `constraint-driven-development` di Osmani): sul diff si cercano nuovi
`@ts-ignore`, `eslint-disable`, `NOSONAR`, `@Disabled`/`.skip`, test o asserzioni rimossi e soglie
abbassate. Se ne trova uno, è un finding MUST-FIX automatico, qualunque sia il review-gate.

---

## 8. Drive mode e router dei modelli

Il drive mode è un **profilo modelli/effort**, indipendente dall'autonomia (che governa
`human_review_point`). Una sola chiave, `drive_mode` (esempio in §5.6):

- I valori sono `manual`, `eco`, `cruise`, `expedition`. In configurazione ogni livello (`eco`,
  `cruise`, `expedition`) mappa **un** modello con il suo effort, come
  `"<provider>/<model ID del provider>#<effort>"`: è il massimo che quel drive mode può usare.
  `/dev-rover init` propone la mappatura dall'elenco dei modelli di OpenCode (`ctx.model.list`):
  dal provider della sessione, per prezzo quando il provider lo dice (il più economico per `eco`, il
  più caro per `expedition`), altrimenti il modello della sessione con effort crescente. La scrive
  in `~/.config/dev-rover/config.jsonc` se il file non esiste, altrimenti la mostra.
- **Il drive mode si sceglie a ogni run** con `--drive-mode=<valore>`; senza flag vale
  `drive_mode.default`, che si può configurare e se manca è `eco`. Un run in un drive mode senza
  modello non parte, e lo dice. Il drive mode è congelato nel checkpoint: `resume` riprende con
  quello dell'avvio.
- `manual` = nessun router: ogni ruolo usa il modello della sessione principale.
- **Ogni drive mode può usare al più il suo modello/effort e quelli dei drive mode inferiori.**
  Per ogni incarico (un turno di un ruolo) un **router** sceglie il livello più basso adeguato alla
  complessità, tra quelli mappati da `eco` fino al drive mode: con `cruise` sceglie tra `eco` e
  `cruise`. Un livello inferiore senza modello si salta.
- **Il router** è un classificatore senza strumenti, in una **sessione sua** (`dev-rover · <id> ·
  router · <ruolo> #<turno>`, nessun tool): riceve il playbook `skills/dev-rover/router.md` e i fatti
  dell'incarico (ruolo, turno, work item, repository, righe del diff, change request, check falliti)
  con i livelli offerti per **nome del modello ed effort**, e decide da quelli. Risponde
  `{ layer, reason }`: la ragione resta nella sua sessione. Modello: `router.model`, default il
  modello del livello mappato più basso.
- **Regole in codice, non nel prompt:** il router non va mai sopra il drive mode; una review (e il
  coordinatore) non va mai sotto il livello dello sviluppo che rivede; se il router fallisce o
  sceglie un livello non ammesso vale il modello del drive mode, con un avviso (mai un declassamento
  silenzioso); con un solo livello ammesso il router non viene chiamato.
- `escalation`: dopo un turno fallito il ruolo sale di un livello **da quello scelto dal router**,
  mai sopra il drive mode del run.
- **Ogni scelta compare nella sessione principale**, prima dell'attività: `model for dev:
  github-copilot/claude-haiku-5.5#low (eco) — <motivo> · router session <id>`. Anche quando il router
  non serve (un solo livello ammesso) o l'escalation cambia la sua scelta, con la regola che ha
  deciso.
- Le attività meccaniche (merge, push, transizioni, attesa CI, cleanup) non hanno modello: le fa
  l'engine.
- `/dev-rover doctor` verifica che il drive mode di default abbia un modello, che ogni modello
  mappato e quello del router esistano (`ctx.model.list`).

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
| PLAN (sessione principale) | interview-me, spec-driven-development (Specify del singolo work item), planning-and-task-breakdown (passi interni al work item) | idea-refine, api-and-interface-design, documentation-and-adrs |
| DEV | test-driven-development, incremental-implementation, code-simplification, frontend-ui-engineering, api-and-interface-design | context-engineering, source-driven-development, doubt-driven-development, debugging-and-error-recovery |
| CHECKS | constraint-driven-development (guardia di integrità), debugging-and-error-recovery | performance-optimization |
| Self-review (fine DEV) | code-review-and-quality, code-simplification | security-and-hardening |
| REVIEW | code-review-and-quality, security-and-hardening, test-driven-development (uno per reviewer); coordinatore: shipping-and-launch | deprecation-and-migration, performance-optimization |
| MERGE / PUSH | git-workflow-and-versioning | — |
| CI fix | ci-cd-and-automation, debugging-and-error-recovery | — |

Regola di Osmani (`references/orchestration-patterns.md`): *personas don't invoke personas*. Tutte
le sessioni worker le crea l'engine, nessuna delega annidata. `references/definition-of-done.md` è
la barra standard del coordinatore. Si installano con `npx skills add addyosmani/agent-skills`.

**Le skill "core" le carica dev-rover, non il modello.** Per ogni ruolo (`src/plugin/skills.ts`)
il contenuto delle skill core entra nel contesto della sessione insieme al playbook, letto con
`ctx.skill.list` dalla cartella del worktree (quindi anche le skill del repository e quelle
configurate in OpenCode). Le situazionali restano al modello, con il tool `skill`. Una skill
mancante viene nominata nel contesto e segnalata da `doctor`.

| Ruolo | Skill core nel contesto |
|---|---|
| explore / plan | idea-refine (explore), interview-me, spec-driven-development, planning-and-task-breakdown |
| dev | test-driven-development, incremental-implementation, code-simplification, api-and-interface-design, frontend-ui-engineering |
| check-fixer | debugging-and-error-recovery |
| reviewer.code / .security / .test | code-review-and-quality / security-and-hardening / test-driven-development |
| coordinator | shipping-and-launch |
| ci-fixer | ci-cd-and-automation, debugging-and-error-recovery |

**Gli agent di Osmani non servono.** `code-reviewer`, `security-auditor` e `test-engineer` sono
profili da subagent; i reviewer di dev-rover sono sessioni indipendenti create dall'engine, con il
playbook `roles/reviewer.md` e la skill del loro angolo. Nessuna sessione worker può lanciare
subagent.

---

## 11. Semantica dei parametri del loop

| Parametro | Valori | Significato |
|---|---|---|
| `human_review_point` | `never` | nessuno stop: l'avvio del run vale come approvazione (registrata sul tracker) |
| | `before-merge` | stop dopo il GO della review, prima del merge (locale o della PR) |
| | `before-push` | merge locale fatto, stop prima del push di `<main>`: vedi il risultato reale del merge. In `pull-request` coincide con `before-merge` |
| `legs` | `halt` | con più tappe: il gate in ogni tappa (prima del merge anche con `human_review_point: never`) |
| | `nonstop` | con più tappe: il gate solo nella prima, e il sì copre la route. Le review dei worker restano in ogni tappa (§2.4) |
| `review_gate` | `must-fix` | solo i MUST-FIX generano rework; le NOTE diventano follow-up |
| | `all` | MUST-FIX + NOTE azionabili generano rework |
| | `none` | review consultiva: nulla blocca, tranne la guardia di integrità |
| `reviewers` | sottoinsieme di `code`, `security`, `test` | `[]` = nessun reviewer indipendente, solo coordinatore |
| `max_dev_turns` | int (3) | turno 1 = sviluppo; 2..N = rework da review |
| `ci.max_fix_turns` | int (3) | budget separato per il rosso in CI (circuit breaker) |

Il drive mode (`drive_mode.default`, `--drive-mode`) non è policy: è il profilo modelli (§8).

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
  `Started` (a ogni tappa), `Review report`, `Change request`, `Merge ready`, `Merged`,
  `Post-merge fix`, `Leg done`, `Stopped`, `Closed`. Lo scrive **solo l'engine**.
- **Ogni marker del run porta il checkpoint** nel suo `data`: numero progressivo (`seq`), stato,
  step da cui riprendere, fase, contatori, change request, la **route congelata** con la tappa
  corrente e, per ogni repository, worktree e branch, SHA di merge e push, CI verde e
  pubblicazione; poi i parametri di rilascio e la **policy congelata** all'avvio. L'engine aggiorna
  lo stato *prima* di scrivere il marker, così riprendere da un marker non ripete mai lo step che
  l'ha scritto.
- **Prima di ogni checkpoint i branch della tappa vengono pubblicati** su origin (mai main), così
  un'altra macchina può ricreare i worktree. Il merge è idempotente: se main contiene già il
  branch, restituisce main com'è; merge, push e rilasci riusciti non si ripetono mai.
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
  package.json                # exports "." → src/index.ts (il plugin), "./config"
  src/
    index.ts                  # Plugin.define: comando /dev-rover, tool dev_rover_plan/_explore, hook dei gate
    plugin/                   # runtime (comandi, run staccato), progetto, worker (sessioni), gate, notifiche, store, init, doctor
    config/                   # resolver, layering, limits, sources, schema
    command/                  # parsing di /dev-rover
    template/                 # template dei work item: parsing, conformità, render, AC, route
    engine/                   # explore, plan, run (state machine, tappe), board, checkpoint, sessioni — nessun import di OpenCode
    adapters/                 # git (CLI), checks (shell), local-md, release (command); poi mcp, command, script loader
  presets/                    # jira, github-issues, github, github-actions, jenkins, … (da fare)
  templates/                  # template inclusi: work-item.md, bug.md, initiative.md, draft.md
  skills/dev-rover/           # phases/ (explore.md, plan.md), roles/ (dev, check-fixer, reviewer, coordinator, ci-fixer)
  schema/config.schema.json, repo.schema.json
  test/
    command/ config/ engine/ template/   # unità e scenari con porte finte (livelli 1 e 3)
    adapters/                 # adapter su repository git veri (bare origin + clone) e file veri; un run completo
    plugin/                   # plugin caricato in OpenCode V2 (SDK) con provider finto (livello 4)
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
| 10 | Multi-repo | un work item su più repository si sviluppa in tappe, con la route scritta dal plan; senza route un repository solo (§2.4) | `policy.legs`, `release.*` |
| 11 | Selezione del task | solo per ID | v2: query "prossimo pronto", anche dentro un contenitore seguendo i `blocks` |
| 12 | Conferma di avvio | sempre; si salta solo con `--yes` esplicito | flag |
| 13 | Escalation del modello | attiva, un livello dopo un turno fallito, mai sopra il drive mode del run | `escalation` |
| 14 | Notifica al gate umano | commento sul tracker + status board | v2: webhook / notifica desktop |
| 15 | Test della harness | piramide a cinque livelli, vedi §14 | — |
| 16 | QA / deploy | fuori scope: il loop termina con `done` sul tracker | — |
| 17 | Fasi nella stessa sessione | mai: la prima fase lega la sessione (§2.3) | — |
| 18 | Spezzare il lavoro in più work item | lo fa explore, con un contenitore e due livelli; plan lavora su un work item solo | `tracker.hierarchy.container_types` |
| 19 | Explore obbligatorio | no: plan accetta qualunque work item non contenitore | v2: obbligatorio per i figli di certi contenitori |
| 20 | Chiusura del contenitore | lasciata alle persone | v2: automatica quando l'ultimo work item è `done` |
| 21 | Tappe o work item separati | tappe quando i pezzi hanno senso solo insieme (libreria + consumer, backend + frontend, la stessa modifica su N repository); work item separati quando ognuno ha valore e AC suoi (explore, §2.1) | — |
| 22 | Snapshot o release per le tappe intermedie | deciso dalla logica di rilascio, non dal flusso: dev-rover passa i parametri (`--release.kind=…`) | `release.params.*`, `limits` |
| 23 | Rilascio fallito | STOP, mai ripetuto in automatico; il `resume` esplicito lo richiama sullo stesso SHA | — |

---

## 14. Testare dev-rover

Sì, la harness ha test automatici come qualunque software. È proprio il motivo per cui il loop sta
in codice e non in prosa: **una macchina a stati in codice si testa in modo deterministico, un
playbook di 700 righe no.**

### 14.1 La scelta che lo rende possibile: anche l'LLM è una porta

L'engine non sa che dall'altra parte c'è un modello. Parla con una porta `worker`:

```ts
interface Worker {
  run(input: { role: Role; brief: Brief; workspaces: Workspace[]; model: ModelRef }): Promise<Report>
}
```

`workspaces` sono i worktree dei repository su cui lavora il turno: uno, o più in una tappa con
backend e frontend (§2.4).

- in produzione il driver crea una sessione OpenCode, la pilota e valida il report JSON;
- nei test un **driver scripted** restituisce report predefiniti e applica modifiche predefinite al
  worktree (es. "al turno 1 scrivi questo file e rispondi DONE").

Allo stesso modo tutto ciò che l'engine tocca passa da una porta: tracker, forge, CI, check, release, git,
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
| route libreria → consumer | tappa 1: merge, CI verde, `publish` sullo SHA pushato; tappa 2 parte dopo, con gli artefatti nel brief; `Leg done` tra le due; `done` solo alla fine |
| `legs: halt` / `nonstop` | un gate per tappa (anche con `human_review_point: never`) / un gate solo alla prima tappa, nessuno con `never` |
| rilascio fallito | STOP, nessun nuovo tentativo, la tappa successiva non parte; il `resume` richiama `publish` senza rifare merge e push |
| parametri di rilascio | passati invariati, dal flag o dal `repo.jsonc`; congelati: un'altra macchina usa gli stessi |
| route non valida, repository fuori catalogo, tappa `[release]` senza adapter, `release.check` che rifiuta | STOP all'avvio, nulla toccato |
| backend + frontend in una tappa | un gate, merge e CI di entrambi; CI rossa su uno → fix solo di quello |
| board delle tappe | a ogni tappa, gate, STOP e resume; nel commento `Stopped` |
| resume della tappa 2 su un'altra macchina | tappa 1 né rifatta né ripubblicata; ricreati solo i worktree della tappa 2 |
| emendamento che cambia una tappa finita | STOP; uno che cambia solo le tappe future viene seguito |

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
