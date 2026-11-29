# Schermate del setup

Copie leggibili delle schermate di `/dev-rover setup`, una per sezione: dallo `0 Menu` al
`8 Revisione e salvataggio`. Servono a rileggere i testi e a proporre correzioni senza aprire il
codice; i file sono in italiano solo per il titolo e le note, il testo delle schermate è quello
mostrato all'utente, in inglese.

## Fonte di verità: il codice, non questi file

Il testo del wizard è composto a runtime da `src/plugin/setup.ts` insieme ai valori correnti della
configurazione, all'adapter scelto e ai modelli offerti. Rendere questi Markdown la fonte di verità
significherebbe estrarre di nuovo prosa, esempi e rami condizionali dal codice: le copie restano
quindi **copie**, e le correzioni vanno applicate in `src/plugin/setup.ts`.

## Rigenerare

```powershell
npm run docs:setup
```

Il test `test/plugin/setup-screens.test.ts` rigenera le schermate e fallisce se un file di
`docs/setup` non corrisponde più al codice.

## Varianti

| File | Contenuto |
| --- | --- |
| `0 Menu.md` | La prima schermata: modalità di setup, sezioni, anteprima, annullamento. |
| `1 Tracker.md` | Scelta del tracker; campi di Markdown, Jira e GitHub Issues; prova di lettura. |
| `2 Repository.md` | Nome del branch, worktree, strategia e modalità di merge, forge. |
| `3 CI.md` | Scelta della CI; campi di GitHub Actions e Jenkins; attese e comportamento su main rossa. |
| `4 Release.md` | Scelta della release; comando, controllo, anteprima o skill. |
| `5 Run.md` | Approvazione umana, gate di review, reviewer, leg multipli, turni massimi. |
| `6 Models.md` | Drive mode predefinita e modelli dei tre livelli più il router. |
| `7 Templates.md` | Template di explore e plan. |
| `8 Revisione.md` | Riepilogo delle modifiche, salvataggio e report finale con doctor. |

Molte domande sono fuori da queste copie: il banner “dev-rover setup started” vive in
`src/plugin/runtime.ts`, e i messaggi di migrazione, “Cannot save” e “not applied” sono rami
condizionali che non compaiono nella configurazione di esempio. Chiedi di aggiungerli se servono
alla revisione.

Le varianti riproducono tre configurazioni di esempio: progetto nuovo con i valori suggeriti,
progetto con Jira e GitHub Actions, progetto con GitHub Issues e Jenkins. I valori `Current:`
dipendono da quella configurazione. Nei testi, `<project>` sostituisce la cartella temporanea del
progetto e `<user-config>` il file di configurazione utente dell'esempio.
