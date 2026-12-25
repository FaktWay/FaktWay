'use client';

import { useId, useState } from 'react';
import { toast } from 'sonner';

import { zatwierdzMiesiacAction } from '@/app/actions/biuro-miesiac';
import { Button } from '@/components/ui/button';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import type { OdpowiedziBiura, PytanieDoBiura } from '@/lib/biuro/zatwierdzenie';

/**
 * „Zatwierdź miesiąc” z powodami, dla których jeszcze nie można. Przycisk oddaje tylko skrót
 * danych z ekranu i odpowiedzi biura: kwoty i wszystkie warunki serwer liczy jeszcze raz.
 */
export function Zatwierdzenie({ tenantId, miesiac, skrot, przeszkody, pytania, zatwierdzony }: {
  tenantId: string;
  miesiac: string;
  /** `null`, gdy części danych nie odczytano; powód jest wtedy w `przeszkody`. */
  skrot: string | null;
  przeszkody: readonly string[];
  pytania: readonly PytanieDoBiura[];
  zatwierdzony: { kto: string; kiedy: string; powodPonowienia: string | null } | null;
}) {
  const [odpowiedzi, setOdpowiedzi] = useState<OdpowiedziBiura>({});
  const [zapisuje, setZapisuje] = useState(false);
  const id = useId();
  const doZatwierdzenia = zatwierdzony === null || zatwierdzony.powodPonowienia !== null;
  const gotowe = skrot !== null && przeszkody.length === 0 && pytania.every((p) => odpowiedzi[p.id] === 'nie');

  const zatwierdz = async () => {
    if (skrot === null) return;
    setZapisuje(true);
    try {
      const wynik = await zatwierdzMiesiacAction({ tenantId, miesiac, skrot, odpowiedzi });
      if (!wynik.success) toast.error(wynik.error);
    } catch {
      // Akcja nie doszła do serwera albo odpowiedź nie wróciła; drugie kliknięcie z tymi samymi kwotami nic nie psuje.
      toast.error('Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.');
    } finally {
      setZapisuje(false);
    }
  };

  return (
    <section aria-labelledby="zatwierdzenie" className="flex flex-col gap-2">
      <h2 id="zatwierdzenie" className="text-sm font-medium">Zatwierdzenie miesiąca</h2>
      <div className="bg-card flex flex-col gap-4 border px-4 py-3 text-sm">
        {zatwierdzony ? (
          <p className="[overflow-wrap:anywhere]">
            Miesiąc zatwierdzony {zatwierdzony.kiedy}. Zatwierdza: {zatwierdzony.kto}.
            {zatwierdzony.powodPonowienia ? ` ${zatwierdzony.powodPonowienia}` : null}
          </p>
        ) : null}
        {doZatwierdzenia ? (
          <>
            {pytania.map((p) => (
              <div key={p.id} className="flex flex-col gap-2">
                <p id={`${id}-${p.id}`}>{p.tresc}</p>
                <RadioGroup
                  aria-labelledby={`${id}-${p.id}`}
                  className="flex gap-6"
                  value={odpowiedzi[p.id] ?? null}
                  onValueChange={(wartosc) => setOdpowiedzi((o) => ({ ...o, [p.id]: wartosc as 'tak' | 'nie' }))}
                >
                  {(['tak', 'nie'] as const).map((wartosc) => (
                    <label key={wartosc} className="flex min-h-8 items-center gap-2 [@media(pointer:coarse)]:min-h-11">
                      <RadioGroupItem value={wartosc} />
                      {wartosc === 'tak' ? 'Tak' : 'Nie'}
                    </label>
                  ))}
                </RadioGroup>
                {odpowiedzi[p.id] === 'tak' ? <p role="status">{p.gdyTak}</p> : null}
              </div>
            ))}
            <Powody id={`${id}-powody`} naglowek="Nie można jeszcze zatwierdzić:" powody={przeszkody} />
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                className="[@media(pointer:coarse)]:h-11"
                disabled={!gotowe || zapisuje}
                aria-describedby={przeszkody.length > 0 ? `${id}-powody` : undefined}
                onClick={() => void zatwierdz()}
              >
                {zapisuje ? 'Zatwierdzam…' : zatwierdzony ? 'Zatwierdź ponownie' : 'Zatwierdź miesiąc'}
              </Button>
              <span className="text-muted-foreground">Zatwierdzenie nie wysyła kwot klientowi.</span>
            </div>
          </>
        ) : (
          // Listy mają wtedy przy firmie „Do decyzji” z tym samym powodem (Z-117).
          <Powody id={`${id}-powody`} naglowek="Po zatwierdzeniu doszło:" powody={przeszkody} />
        )}
      </div>
    </section>
  );
}

function Powody({ id, naglowek, powody }: { id: string; naglowek: string; powody: readonly string[] }) {
  if (powody.length === 0) return null;
  return (
    <div id={id} className="flex flex-col gap-1">
      <p className="font-medium">{naglowek}</p>
      <ul className="flex list-disc flex-col gap-1 pl-5">
        {powody.map((p) => <li key={p}>{p}</li>)}
      </ul>
    </div>
  );
}
