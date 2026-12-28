'use client';

import { useId, useState, type ReactNode } from 'react';
import { toast } from 'sonner';

import { PrzyciskDokumenty } from '@/app/(dashboard)/biuro/klienci/_components/przycisk-dokumenty';
import { WyslijKlientom } from '@/app/(dashboard)/biuro/klienci/_components/wyslij-klientom';
import { OtworzFirme } from '@/app/(dashboard)/moi-klienci/_components/otworz-firme';
import { zatwierdzMiesiacAction } from '@/app/actions/biuro-miesiac';
import { Button } from '@/components/ui/button';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { adresZPowrotem } from '@/lib/biuro/adresy';
import type { ZmianaDokumentu } from '@/lib/biuro/dokumenty-po-zatwierdzeniu';
import type { OdpowiedziBiura, Ponowienie, PytanieDoBiura } from '@/lib/biuro/zatwierdzenie';

import { LinkNastepnego } from './link-nastepnego';
import { useNiezapisaneKwoty, useZglosZasilek } from './niezapisane-kwoty';

/** Tyle dokumentów zmienionych po zatwierdzeniu stoi na liście; dalej jest sama liczba. */
const NA_LISCIE = 10;

interface DaneFormularza {
  tenantId: string;
  miesiac: string;
  /** `null`, gdy części danych nie odczytano; powód jest wtedy w `przeszkody`. */
  skrot: string | null;
  przeszkody: readonly string[];
  pytania: readonly PytanieDoBiura[];
  /** `BEZ_ODPOWIEDZI`: od tego zdania zaczyna się też odmowa serwera. */
  bezOdpowiedzi: string;
}

/** „Zatwierdzenie miesiąca”: zatwierdzenie z powodami, dla których jeszcze nie można, a po nim wysłanie kwot klientowi. */
export function Zatwierdzenie({ nazwa, filtry, zatwierdzony, dokumentyKompletne, nastepny, ...formularz }: DaneFormularza & {
  nazwa: string;
  filtry: string;
  /** `kompletBezKsef`: czy biuro oznaczyło komplet firmy, której faktury nie spływają z KSeF. `null`: bez przycisku. */
  dokumentyKompletne: boolean | null;
  /** Adres przejścia do następnego gotowego klienta (Z-173); `null` w miesiącu, który trwa. */
  nastepny: string | null;
  zatwierdzony: {
    kto: string;
    kiedy: string;
    ponowienie: Ponowienie | null;
    granica: string | null;
    /** Dzień wysłania zatwierdzonych kwot; `null`: jeszcze nie wyszły. */
    wyslano: string | null;
    /** Co klient ma, zanim wyjdą. */
    uKlienta: string;
  } | null;
}) {
  const { tenantId, miesiac, przeszkody } = formularz;
  const id = useId();
  const niezapisane = useNiezapisaneKwoty();
  const doZatwierdzenia = zatwierdzony === null || zatwierdzony.ponowienie !== null;
  const doWyslania = !doZatwierdzenia && zatwierdzony.wyslano === null;
  // Powód o KSeF jest w `przeszkody` zawsze ostatni, więc przycisk stoi tuż pod nim.
  const dokumenty = dokumentyKompletne === null ? null : (
    <div className="flex flex-wrap items-center gap-3">
      {dokumentyKompletne ? <p>Dokumenty tego miesiąca są oznaczone jako kompletne.</p> : null}
      <PrzyciskDokumenty tenantId={tenantId} nazwa={nazwa} miesiac={miesiac} komplet={dokumentyKompletne} />
    </div>
  );

  return (
    <section aria-labelledby="zatwierdzenie" className="flex flex-col gap-2">
      <h2 id="zatwierdzenie" className="text-sm font-medium">Zatwierdzenie miesiąca</h2>
      <div className="bg-card flex flex-col gap-4 border px-4 py-3 text-sm">
        {zatwierdzony ? (
          <p className="[overflow-wrap:anywhere]">
            Miesiąc zatwierdzony {zatwierdzony.kiedy}. Zatwierdza: {zatwierdzony.kto}.
            {zatwierdzony.ponowienie ? ` ${zatwierdzony.ponowienie.powod}` : null}
          </p>
        ) : null}
        {zatwierdzony?.ponowienie && zatwierdzony.ponowienie.zmiany.length > 0 ? (
          <Zmiany tenantId={tenantId} miesiac={miesiac} filtry={filtry} nazwa={nazwa} ponowienie={zatwierdzony.ponowienie} wyslany={zatwierdzony.wyslano !== null} />
        ) : null}
        {zatwierdzony?.granica ? <p className="text-muted-foreground">{zatwierdzony.granica}</p> : null}
        {doZatwierdzenia ? (
          // Klucz ze skrótem: po zmianie danych biuro odpowiada na pytania od nowa.
          <Formularz key={formularz.skrot} {...formularz} ponownie={zatwierdzony !== null} dokumenty={dokumenty} />
        ) : (
          // Listy mają wtedy przy firmie „Do decyzji” z tym samym powodem (Z-117).
          <>
            <Powody id={`${id}-powody`} naglowek="Po zatwierdzeniu doszło:" powody={przeszkody} />
            {dokumenty}
          </>
        )}
        {doWyslania ? <DoZrobienia id={`${id}-przed-wyslaniem`} zdania={niezapisane} /> : null}
        <div className={doZatwierdzenia ? 'contents' : 'flex flex-wrap items-center gap-3'}>
          {doZatwierdzenia ? null : <p>{zatwierdzony.wyslano === null ? zatwierdzony.uKlienta : `Kwoty wysłane klientowi ${zatwierdzony.wyslano}.`}</p>}
          {/* Zawsze w tym samym miejscu: akcja odświeża stronę, a dane mogą być już inne. Otwarte okno ma zostać, bo tylko w nim stoi wynik albo odmowa. */}
          <WyslijKlientom
            miesiac={miesiac}
            firma={{ tenantId, nazwa }}
            zatrzymuje={niezapisane.length > 0 ? `${id}-przed-wyslaniem` : undefined}
            bezPrzycisku={!doWyslania}
          />
          {doZatwierdzenia || nastepny === null ? null : <LinkNastepnego href={nastepny} />}
        </div>
      </div>
    </section>
  );
}

/**
 * Pytania i przycisk „Zatwierdź miesiąc”. Przycisk oddaje tylko skrót danych z ekranu i odpowiedzi biura:
 * kwoty i wszystkie warunki serwer liczy jeszcze raz.
 */
function Formularz({ tenantId, miesiac, skrot, przeszkody, pytania, bezOdpowiedzi, ponownie, dokumenty }: DaneFormularza & { ponownie: boolean; dokumenty: ReactNode }) {
  const [odpowiedzi, setOdpowiedzi] = useState<OdpowiedziBiura>({});
  const [zapisuje, setZapisuje] = useState(false);
  const id = useId();
  const niezapisane = useNiezapisaneKwoty();
  // Co biuro ma jeszcze zrobić na tej stronie (Z-144). Osobno od przeszkód: listy firm mówią wtedy „gotowy”, bo miesiącowi nic nie brakuje.
  const doZrobienia = [...niezapisane, ...(pytania.some((p) => odpowiedzi[p.id] === undefined) ? [bezOdpowiedzi] : [])];
  const naTak = pytania.filter((p) => odpowiedzi[p.id] === 'tak');
  useZglosZasilek(naTak.some((p) => p.id === 'wakacje_albo_zasilek'));
  const gotowe = skrot !== null && przeszkody.length === 0 && doZrobienia.length === 0 && naTak.length === 0;
  const opis = [
    ...naTak.map((p) => `${id}-${p.id}-tak`),
    ...(przeszkody.length > 0 ? [`${id}-powody`] : []),
    ...(doZrobienia.length > 0 ? [`${id}-do-zrobienia`] : []),
  ].join(' ');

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
          {odpowiedzi[p.id] === 'tak' ? <p id={`${id}-${p.id}-tak`} role="status">{p.gdyTak}</p> : null}
        </div>
      ))}
      <Powody id={`${id}-powody`} naglowek="Nie można jeszcze zatwierdzić:" powody={przeszkody} />
      {dokumenty}
      <DoZrobienia id={`${id}-do-zrobienia`} zdania={doZrobienia} />
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          className="[@media(pointer:coarse)]:h-11"
          disabled={!gotowe || zapisuje}
          aria-describedby={opis || undefined}
          onClick={() => void zatwierdz()}
        >
          {zapisuje ? 'Zatwierdzam…' : ponownie ? 'Zatwierdź ponownie' : 'Zatwierdź miesiąc'}
        </Button>
        <span className="text-muted-foreground">Zatwierdzenie nie wysyła kwot klientowi.</span>
      </div>
    </>
  );
}

/** Ubyły dokument mówi o tym w tytule. */
const STANY: Record<ZmianaDokumentu['stan'], string> = { doszedl: 'Dodano. ', zmieniony: 'Zmieniono. ', ubyl: '' };

/** Dokumenty, które zmieniły się po zatwierdzeniu, i oba wyjścia (Z-149). */
function Zmiany({ tenantId, miesiac, filtry, nazwa, ponowienie: { zmiany, inneKwoty }, wyslany }: { tenantId: string; miesiac: string; filtry: string; nazwa: string; ponowienie: Ponowienie; wyslany: boolean }) {
  const wyslij = wyslany ? 'wyślij klientowi poprawkę' : 'wyślij kwoty klientowi';
  const reszta = zmiany.length - NA_LISCIE;
  return (
    <div className="flex flex-col gap-3">
      <ul aria-label="Dokumenty zmienione po zatwierdzeniu" className="divide-y border">
        {zmiany.slice(0, NA_LISCIE).map((z) => (
          <li key={z.klucz} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
            <div className="min-w-60 flex-1 [overflow-wrap:anywhere]">
              <p className="font-medium">{z.tytul}</p>
              <p className="text-muted-foreground">{`${STANY[z.stan]}Kwota ${z.rodzaj === 'koszt' ? 'brutto' : 'netto'}: ${z.kwota}`}</p>
            </div>
            {z.link ? (
              <OtworzFirme organizationId={tenantId} nazwa={nazwa} cel={adresZPowrotem(z.link, miesiac, filtry)} tekst="Otwórz dokument" etykieta={`Otwórz dokument: ${z.tytul}`} />
            ) : null}
          </li>
        ))}
      </ul>
      {reszta > 0 ? <p>{`Zmienionych dokumentów jest więcej, jeszcze ${reszta}.`}</p> : null}
      <p>
        {inneKwoty
          ? `Sprawdź, czy kwoty z części „Kwoty” obejmują te dokumenty, a potem zatwierdź ponownie i ${wyslij}.`
          : `Gdy kwoty się nie zmieniły, zatwierdź ponownie${wyslany ? ': klient nie dostanie nic nowego' : ' i wyślij kwoty klientowi'}. ` +
            `Gdy są inne, wpisz je w części „Kwoty”, zatwierdź ponownie i ${wyslij}.`}
      </p>
    </div>
  );
}

/** Co biuro ma jeszcze zrobić na tej stronie, zanim przycisk zadziała. */
function DoZrobienia({ id, zdania }: { id: string; zdania: readonly string[] }) {
  if (zdania.length === 0) return null;
  return (
    <div id={id} className="flex flex-col gap-1">
      {zdania.map((zdanie) => <p key={zdanie}>{zdanie}</p>)}
    </div>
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
