'use client';

import { useRef, useState } from 'react';

import { BEZ_KONTA } from '@/app/(dashboard)/biuro/_components/co-ma-klient';
import { podsumujWysylkeAction, wyslijKwotyAction, type WynikAkcjiWysylki } from '@/app/actions/biuro-wysylka';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { Podsumowanie, PozycjaPodsumowania, WynikWyslania } from '@/lib/biuro/wysylka';
import { monthLabel } from '@/lib/expenses/month';
import { formatPlnPlain } from '@/lib/flo/money';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { countLabel, plural } from '@/lib/i18n/plural';

const PRZYCISK = 'max-lg:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px]';
const KLIENCI = ['klient', 'klienci', 'klientów'] as const;
const DOSTANIE = ['dostanie', 'dostaną', 'dostanie'] as const;
const BRAK_ODPOWIEDZI = 'Serwer nie odpowiedział. Sprawdź połączenie, zamknij to okno i kliknij „Wyślij klientom” jeszcze raz.';

type Krok =
  | { etap: 'sprawdza' | 'wysyla' }
  | { etap: 'podsumowanie'; dane: Podsumowanie; uwaga?: string }
  | { etap: 'wynik'; dane: WynikWyslania }
  | { etap: 'blad'; tekst: string };

/** „Wyślij klientom” (Z-054): najpierw podsumowanie z serwera, wysłanie dopiero po potwierdzeniu. */
export function WyslijKlientom({ miesiac, onWyslane }: { miesiac: string; onWyslane: (wynik: WynikWyslania) => void }) {
  const [otwarte, setOtwarte] = useState(false);
  const [krok, setKrok] = useState<Krok>({ etap: 'sprawdza' });
  /** Odpowiedź na zamknięte już okno nie może nadpisać nowego. */
  const proba = useRef(0);

  const otworz = async () => {
    const ta = ++proba.current;
    setKrok({ etap: 'sprawdza' });
    setOtwarte(true);
    let nowy: Krok;
    try {
      const wynik = await podsumujWysylkeAction({ miesiac });
      nowy = wynik.success ? { etap: 'podsumowanie', dane: wynik.podsumowanie } : { etap: 'blad', tekst: wynik.error };
    } catch {
      nowy = { etap: 'blad', tekst: BRAK_ODPOWIEDZI };
    }
    if (proba.current === ta) setKrok(nowy);
  };

  const wyslij = async (skrot: string) => {
    setKrok({ etap: 'wysyla' });
    let wynik: WynikAkcjiWysylki;
    try {
      wynik = await wyslijKwotyAction({ miesiac, skrot });
    } catch {
      setKrok({ etap: 'blad', tekst: BRAK_ODPOWIEDZI });
      return;
    }
    if (wynik.success) {
      onWyslane(wynik);
      setKrok({ etap: 'wynik', dane: wynik });
    } else if (wynik.podsumowanie) setKrok({ etap: 'podsumowanie', dane: wynik.podsumowanie, uwaga: wynik.error });
    else setKrok({ etap: 'blad', tekst: wynik.error });
  };

  const doZrobienia = krok.etap === 'podsumowanie' ? krok.dane.doWyslania.length + krok.dane.bezPowiadomienia.length : 0;

  return (
    <>
      <Button type="button" className={PRZYCISK} onClick={() => void otworz()}>
        Wyślij klientom
      </Button>
      {/* W trakcie wysyłania okno zostaje: niesie wynik, którego nie ma nigdzie indziej. */}
      <Dialog open={otwarte} onOpenChange={(o) => krok.etap !== 'wysyla' && setOtwarte(o)}>
        <DialogContent className="flex max-h-[85dvh] flex-col text-sm sm:max-w-lg" showCloseButton={krok.etap !== 'wysyla'}>
          <DialogHeader>
            <DialogTitle>Kwoty za {monthLabel(miesiac)}</DialogTitle>
            <DialogDescription>Dotyczy wszystkich działalności z listy klientów, bez względu na filtry.</DialogDescription>
          </DialogHeader>
          {/* Przewija się tylko treść, więc przy 45 firmach przyciski widać od razu. `tabIndex`: przewijanie z klawiatury. */}
          <div data-przewijane tabIndex={0} role="group" aria-label="Kwoty i klienci" className="min-h-0 overflow-y-auto">
            <div role="status" className="flex flex-col gap-3 [overflow-wrap:anywhere]">
              {krok.etap === 'sprawdza' ? <p>Sprawdzam, które kwoty można wysłać…</p> : null}
              {krok.etap === 'wysyla' ? <p>Wysyłam…</p> : null}
              {krok.etap === 'blad' ? <p>{krok.tekst}</p> : null}
              {krok.etap === 'podsumowanie' ? (
                <>
                  {krok.uwaga ? <p className="font-medium">{krok.uwaga}</p> : null}
                  <TrescPodsumowania dane={krok.dane} />
                </>
              ) : null}
              {krok.etap === 'wynik' ? <TrescWyniku dane={krok.dane} /> : null}
            </div>
          </div>
          <DialogFooter>
            {krok.etap === 'wysyla' ? null : (
              <Button type="button" variant="outline" className={PRZYCISK} onClick={() => setOtwarte(false)}>
                {doZrobienia > 0 ? 'Anuluj' : 'Zamknij'}
              </Button>
            )}
            {krok.etap === 'podsumowanie' && doZrobienia > 0 ? (
              <Button type="button" className={PRZYCISK} onClick={() => void wyslij(krok.dane.skrot)}>
                {krok.dane.doWyslania.length > 0 ? 'Wyślij kwoty' : 'Wyślij powiadomienia'}
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function Grupa({ naglowek, firmy }: { naglowek: string; firmy: readonly string[] }) {
  return (
    <div>
      <p className="font-medium">{naglowek}</p>
      <p className="text-muted-foreground">{firmy.join(', ')}</p>
    </div>
  );
}

const NAZWY: Readonly<Record<PozycjaPodsumowania['skladki'][number]['rodzaj'], string>> = { zus_spoleczne: 'społeczne', zdrowotna: 'zdrowotna' };

/** „społeczne 1 200,00 zł, zdrowotna 498,35 zł, termin 21.12.2026”; różne terminy stoją przy swoich kwotach. */
function zdanieOSkladkach(skladki: PozycjaPodsumowania['skladki']): string {
  const kwota = (s: (typeof skladki)[number]) => `${NAZWY[s.rodzaj]} ${formatPlnPlain(s.kwotaGr / 100)}`;
  const termin = (s: (typeof skladki)[number]) => `, termin ${formatIsoDatePl(s.termin)}${s.poTerminie ? ', termin minął' : ''}`;
  const [pierwsza] = skladki;
  if (pierwsza && skladki.every((s) => s.termin === pierwsza.termin)) return `${skladki.map(kwota).join(', ')}${termin(pierwsza)}`;
  return skladki.map((s) => `${kwota(s)}${termin(s)}`).join('; ');
}

function FirmyZKwotami({ firmy }: { firmy: readonly PozycjaPodsumowania[] }) {
  return (
    <div>
      <p className="font-medium">
        Kwoty {plural(firmy.length, DOSTANIE)} {countLabel(firmy.length, KLIENCI)}:
      </p>
      <ul className="divide-y">
        {/* Dwie firmy mogą mieć tę samą nazwę, a lista się nie przestawia. */}
        {firmy.map((f, i) => (
          <li key={i} data-firma className="py-1.5">
            <p>
              {f.nazwa}
              {f.poprawka ? <span className="font-medium">, poprawka</span> : null}
            </p>
            <p className="text-muted-foreground tabular-nums">{zdanieOSkladkach(f.skladki)}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

function TrescPodsumowania({ dane }: { dane: Podsumowanie }) {
  const { doWyslania, bezPowiadomienia, juzWyslane, pominieci, bezDostepu, spolki } = dane;
  const nieDostanie = pominieci.reduce((razem, g) => razem + g.firmy.length, 0);
  const bezKonta = doWyslania.filter((f) => !f.maKonto).map((f) => f.nazwa);
  return (
    <>
      {bezKonta.length > 0 ? <Grupa naglowek={`${BEZ_KONTA} (${bezKonta.length})`} firmy={bezKonta} /> : null}
      {doWyslania.length > 0 ? (
        <FirmyZKwotami firmy={doWyslania} />
      ) : (
        <p className="font-medium">Nie ma teraz kwot do wysłania.</p>
      )}
      {juzWyslane > 0 ? <p>Aktualne kwoty już wysłane: {juzWyslane}. Drugi raz się nie wyślą.</p> : null}
      {bezPowiadomienia.length > 0 ? <Grupa naglowek="Kwoty wysłane bez powiadomienia, wyślemy samo powiadomienie:" firmy={bezPowiadomienia} /> : null}
      {nieDostanie > 0 ? (
        <>
          <p className="font-medium">
            Kwot nie {plural(nieDostanie, DOSTANIE)} {countLabel(nieDostanie, KLIENCI)}.
          </p>
          <ul className="flex flex-col gap-2">
            {pominieci.map((g) => (
              <li key={g.powod}>
                <Grupa naglowek={`${g.powod} (${g.firmy.length})`} firmy={g.firmy} />
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {bezDostepu === null ? <p>Nie udało się sprawdzić, czy na liście są wszyscy klienci biura.</p> : null}
      {bezDostepu ? (
        <p>
          Lista nie obejmuje {countLabel(bezDostepu, ['klienta', 'klientów', 'klientów'])} biura, do {plural(bezDostepu, ['którego', 'których', 'których'])} nie masz dostępu.
        </p>
      ) : null}
      {spolki > 0 ? <p className="text-muted-foreground">Spółki na liście: {spolki}. Spółkom nie wysyła się kwot z FaktWay.</p> : null}
    </>
  );
}

function TrescWyniku({ dane }: { dane: WynikWyslania }) {
  const { wyslane, niewyslane, bezKonta, bezPowiadomienia, ponowione } = dane;
  const bezWpisu = new Set([...bezKonta, ...bezPowiadomienia].map((f) => f.tenantId));
  const zawiadomieni = wyslane.filter((f) => !bezWpisu.has(f.tenantId)).map((f) => f.nazwa);
  return (
    <>
      {zawiadomieni.length > 0 ? <Grupa naglowek={`Kwoty wysłane, klient dostał powiadomienie: ${zawiadomieni.length}`} firmy={zawiadomieni} /> : null}
      {bezKonta.length > 0 ? (
        <div>
          <Grupa naglowek={`Kwoty wysłane, ale nikt ich jeszcze nie zobaczy: ${bezKonta.length}`} firmy={bezKonta.map((f) => f.nazwa)} />
          <p>{BEZ_KONTA} Wtedy kliknij „Wyślij klientom” jeszcze raz, żeby dostał też powiadomienie.</p>
        </div>
      ) : null}
      {ponowione > 0 ? <p>Zaległe powiadomienia wysłane: {ponowione}.</p> : null}
      {niewyslane.map((f) => (
        <Grupa key={f.nazwa} naglowek={`Nie wysłano: ${f.nazwa}`} firmy={[f.powod]} />
      ))}
      {bezPowiadomienia.length > 0 ? (
        <>
          <Grupa naglowek="Kwoty są wysłane, ale klient nie dostał powiadomienia:" firmy={bezPowiadomienia.map((f) => f.nazwa)} />
          <p>Kliknij „Wyślij klientom” jeszcze raz, żeby ponowić samo powiadomienie.</p>
        </>
      ) : null}
    </>
  );
}
