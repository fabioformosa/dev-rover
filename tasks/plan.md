# Piano: issue SonarQube di dev-rover

## Obiettivo
Esaminare le 184 issue aperte o confermate del branch predefinito, correggere
quelle valide e distinguere quelle intenzionali o non più riproducibili.

## Metodo
- Procedere per file e per regola, partendo dalle sei issue critiche.
- Non parallelizzare automaticamente i cicli con `await`: verificare prima
  ordine, effetti collaterali e gestione degli errori.
- Per ogni correzione comportamentale aggiungere prima un test riproducibile;
  eseguire i test pertinenti, typecheck, lint e build.
- Non modificare lo stato remoto delle issue senza accertare la correzione;
  verificare il risultato con una nuova analisi SonarQube disponibile.
- Preservare le modifiche preesistenti, in particolare `opencode.jsonc`.

## Rischi
Le segnalazioni riguardano 43 file e comprendono sia regole stilistiche sia
possibili problemi reali; alcune possono descrivere comportamenti intenzionali.
La verifica finale del conteggio dipende dalla pubblicazione di una nuova analisi.

## Attività
Le attività e i checkpoint sono in `tasks/todo.md`. Ogni voce riguarda al più
un file di produzione e i relativi test; i dettagli saranno verificati contro
le issue correnti prima di modificare il codice.
