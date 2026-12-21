# Treno

Assistente di viaggio per pendolari, installabile sul telefono (PWA).
Mostra i prossimi treni diretti sulla tratta scelta (di base Portogruaro-Caorle ⇄ Treviso Centrale, con Venezia Mestre e Venezia S. Lucia), con ritardi, binari, cancellazioni, avvisi RFI per il Veneto e scioperi.

- App: file statici in questa cartella, pubblicati con GitHub Pages.
- Dati: Supabase Edge Function in `supabase/functions/treno`, che legge ViaggiaTreno, i feed RFI e il calendario scioperi del MIT.
