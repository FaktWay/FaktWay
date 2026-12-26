'use client';

import { useState, useTransition } from 'react';
import Link from 'next/link';
import { RiLoader4Line } from '@remixicon/react';
import { toast } from 'sonner';

import { zapiszProfilPodatkowyAction, zapiszSkladkiZusAction } from '@/app/actions/ksiegowosc-profil';
import { useFirmaKarty } from '@/components/dashboard/firma-karty';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import {
  ETAPY_ZUS,
  FORMY,
  NAZWY_ETAPOW_ZUS,
  NAZWY_FORM,
  OPISY_ETAPOW_ZUS,
  PROFIL_OD_MIN,
  profilSchema,
  sprawdzZmianeFormy,
  STAWKI_RYCZALTU,
  STAWKI_RYCZALTU_ZRODLO,
  ZAKRES_V1_ETYKIETA,
  ZAKRES_V1_ODMOWA,
  ZAKRES_V1_SKUTEK,
  ZAKRES_V1_WARUNKI,
  ZAKRES_V1_WSTEP,
  type EtapZus,
  type Forma,
  type WersjaProfilu,
  wersjaNa,
} from '@/lib/ksiegowosc/profil';
import { SKLADKI_BEZ_USTAWIEN, skladkiPrzedPierwszaWersja, sprawdzSkladkiZus } from '@/lib/ksiegowosc/skladki-ksiegowej';
import {
  MIESIAC_WIEKU,
  miesiacDoPola,
  miesiacZPola,
  NAZWY_ODPOWIEDZI,
  ODPOWIEDZI,
  PYTANIE_O_WIEK,
  pytaniaUstawien,
  pytaOWiek,
  skutekWieku,
  type Odpowiedz,
  type PoleZus,
} from '@/lib/ksiegowosc/skladki-pytania';

/** Pola formularza, które należą do wersji ustawień. */
interface Pola {
  forma: Forma | '';
  stawka: string;
  zusEtap: EtapZus | '';
  zusOd: string;
  chorobowe: boolean;
  odpowiedzi: Record<PoleZus, Odpowiedz | null>;
  /** Miesiąc ukończenia 55 albo 60 lat tak, jak stoi w polu (MM.RRRR), i „Nie wiem” obok (Z-150). */
  miesiacWieku: string;
  wiekNieznany: boolean;
  /** Rok (RRRR), którego dotyczy odpowiedź o pensji: liczy się tylko w roku początku wersji (Z-111). */
  rokPensji: string;
  najem: boolean;
  nrsZus: string;
}

const polaWersji = (w: WersjaProfilu | null): Pola => ({
  forma: w?.forma ?? '',
  stawka: w?.stawkaDomyslna ? String(w.stawkaDomyslna) : '',
  zusEtap: w?.zusEtap ?? '',
  zusOd: w?.zusOd ?? '',
  chorobowe: w?.chorobowe ?? false,
  odpowiedzi: {
    inneOsoby: w?.inneOsoby ?? null,
    wylaczenieUlg: w?.wylaczenieUlg ?? null,
    wyzszaPodstawa: w?.wyzszaPodstawa ?? null,
    inneTytuly: w?.inneTytuly ?? null,
    najnizszaPensja: w?.najnizszaPensja ?? null,
  },
  miesiacWieku: w?.miesiacWieku && w.miesiacWieku !== 'nie_wiem' ? miesiacDoPola(w.miesiacWieku) : '',
  wiekNieznany: w?.miesiacWieku === 'nie_wiem',
  rokPensji: w?.validFrom.slice(0, 4) ?? '',
  najem: w?.najem ?? false,
  nrsZus: w?.nrsZus ?? '',
});

/** Dzień, który przyjmie zapis; pusty, niepełny (rok 0202) i sprzed 2026 r. nim nie jest. */
const dzienDoZapisu = (dzien: string) => profilSchema.shape.validFrom.safeParse(dzien).success;

/**
 * Kreator ustawień podatkowych (plan księgowości JDG, K2, sekcja 8).
 *
 * Wygląd: wiersze Finory jak w ustawieniach firmy (`Field` z etykietą i opisem
 * po lewej, pole po prawej). Walidacja w przeglądarce tym samym schematem co
 * w akcji. Teksty bez porad (D8): program nie dobiera stawki ani formy.
 */
export function UstawieniaPodatkoweForm({
  wersje,
  poczatkowa,
  domyslnyOd,
  canEdit,
  tylkoSkladki = false,
  statusVat,
}: {
  /** Wszystkie wersje firmy rosnąco po `validFrom` (`czytajWersjeProfilu`): z nich formularz wczytuje tę, która obowiązuje w wybranym dniu (Z-110). */
  wersje: readonly WersjaProfilu[];
  poczatkowa: WersjaProfilu | null;
  domyslnyOd: string;
  /** Właściciel i administrator: wszystkie pola. */
  canEdit: boolean;
  /** Księgowa: tylko część „Składki ZUS” i dzień, od którego działa (Z-100). Pozostali widzą ustawienia bez zmiany. */
  tylkoSkladki?: boolean;
  /** Status VAT z ustawień firmy (D3). */
  statusVat: string;
}) {
  const firma = useFirmaKarty();
  const [validFrom, setValidFrom] = useState(domyslnyOd);
  const [pola, setPola] = useState(() => polaWersji(poczatkowa));
  /** `validFrom` wersji, z której są pola. */
  const [wczytana, setWczytana] = useState(poczatkowa?.validFrom ?? null);
  /** Niezapisane pola wersji, z których dzień wyszedł. Miesiąc „10” przeglądarka podaje najpierw jako „01”, więc samo
   *  wpisanie dnia potrafi przejść przez inną wersję; po powrocie wpisane zmiany mają być na miejscu. */
  const [odlozone, setOdlozone] = useState<Readonly<Record<string, Pola>>>({});
  const { forma, stawka, zusEtap, zusOd, chorobowe, odpowiedzi, najem, nrsZus } = pola;
  const zmien = (zmiana: Partial<Pola>) => setPola((p) => ({ ...p, ...zmiana }));
  const [zakresV1, setZakresV1] = useState(false);
  const [bledy, setBledy] = useState<Record<string, string>>({});
  const [pending, startTransition] = useTransition();

  // Bez zapisanych ustawień księgowa nie ma czego uzupełnić: zaczyna je właściciel.
  const skladkiKsiegowej = !canEdit && tylkoSkladki && poczatkowa !== null;
  const edycjaSkladek = canEdit || skladkiKsiegowej;

  const pytania = pytaniaUstawien(zusEtap, forma);
  const rokOd = validFrom.slice(0, 4);
  // Wersja od nowego roku nie bierze odpowiedzi o pensji ze starej: płaca minimalna jest już inna.
  const odpowiedz = (pole: PoleZus) =>
    pytania.some((p) => p.pole === pole) && (pole !== 'najnizszaPensja' || pola.rokPensji === rokOd) ? odpowiedzi[pole] : null;
  const zPytaniemOWiek = pytaOWiek(zusEtap);
  // Zapis, którego nie da się odczytać, idzie dalej bez zmian, a schemat mówi, jaki ma być.
  const miesiacWieku =
    !zPytaniemOWiek ? null
    : pola.wiekNieznany ? 'nie_wiem'
    : pola.miesiacWieku.trim() === '' ? null
    : (miesiacZPola(pola.miesiacWieku) ?? pola.miesiacWieku);
  const znanyMiesiac = miesiacWieku !== null && MIESIAC_WIEKU.test(miesiacWieku);
  const zSkladkamiSpolecznymi = zusEtap === 'preferencyjny' || zusEtap === 'pelny';

  // Komunikat znika, gdy klient zmieni pole, którego dotyczy, albo pole, od którego ono zależy.
  const wyczysc = (...pola: string[]) =>
    setBledy((b) => {
      if (!pola.some((p) => p in b)) return b;
      const reszta = { ...b };
      for (const p of pola) delete reszta[p];
      return reszta;
    });

  const zmienDzien = (dzien: string) => {
    setValidFrom(dzien);
    wyczysc('validFrom');
    const obowiazuje = dzienDoZapisu(dzien) ? wersjaNa(wersje, dzien) : null;
    if (obowiazuje === null || obowiazuje.validFrom === wczytana) return;
    if (wczytana !== null) setOdlozone((o) => ({ ...o, [wczytana]: pola }));
    setPola(odlozone[obowiazuje.validFrom] ?? polaWersji(obowiazuje));
    setWczytana(obowiazuje.validFrom);
    // Komunikaty dotyczyły wartości, których już nie widać.
    setBledy({});
  };

  /** Co jest w polach i co zrobi z tym zapis od wybranego dnia. Przy odmowie dnia mówi to jej komunikat. */
  const opisDnia = (): string | null => {
    if (!edycjaSkladek || bledy.validFrom) return null;
    const przyjmie = dzienDoZapisu(validFrom);
    if (wczytana === null) return przyjmie ? `Zapis utworzy pierwszą wersję ustawień, od ${formatIsoDatePl(validFrom)}.` : null;
    const skad = `Wczytane są ustawienia od ${formatIsoDatePl(wczytana)}.`;
    if (!przyjmie) return skad;
    // Ta sama reguła odrzuci zapis w akcji; księgowa formy nie zapisuje.
    const odmowaFormy = canEdit && forma !== '' ? sprawdzZmianeFormy(wersje, { validFrom, forma }) : null;
    if (odmowaFormy) return `${skad} ${odmowaFormy}`;
    if (validFrom === wczytana) return `${skad} Zapis je poprawi.`;
    // Księgowa nie zaczyna ustawień: dzień sprzed pierwszej wersji odrzuca baza (00255).
    if (!canEdit && wersje[0] && validFrom < wersje[0].validFrom) return `${skad} ${skladkiPrzedPierwszaWersja(wersje[0].validFrom)}`;
    return `${skad} Zapis ich nie zmieni i utworzy nową wersję od ${formatIsoDatePl(validFrom)}.`;
  };
  const zdanieODniu = opisDnia();

  const skladki = () => ({
    validFrom,
    zusEtap: zusEtap as EtapZus,
    zusOd: zusOd === '' ? null : zusOd,
    chorobowe: zSkladkamiSpolecznymi ? chorobowe : false,
    inneOsoby: odpowiedz('inneOsoby'),
    wylaczenieUlg: odpowiedz('wylaczenieUlg'),
    wyzszaPodstawa: odpowiedz('wyzszaPodstawa'),
    inneTytuly: odpowiedz('inneTytuly'),
    najnizszaPensja: odpowiedz('najnizszaPensja'),
    miesiacWieku,
  });
  const wejscie = () => ({
    ...skladki(),
    forma: forma as Forma,
    stawkaDomyslna: forma === 'ryczalt' && stawka !== '' ? Number(stawka) : null,
    najem: forma === 'ryczalt' ? najem : false,
    nrsZus: nrsZus.trim() === '' ? null : nrsZus,
    zakresV1,
  });

  const zapisz = () => {
    const parsed = canEdit ? profilSchema.safeParse(wejscie()) : sprawdzSkladkiZus(skladki(), forma as Forma);
    // Zakres modułu potwierdza ten, kto wpisuje całe ustawienia.
    const bezZakresu = canEdit && !zakresV1;
    if (!parsed.success || bezZakresu) {
      const nowe: Record<string, string> = {};
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          const pole = String(issue.path[0] ?? 'formularz');
          nowe[pole] ??= issue.message;
        }
      }
      if (bezZakresu) nowe.zakresV1 = ZAKRES_V1_ODMOWA;
      setBledy(nowe);
      return;
    }
    setBledy({});
    startTransition(async () => {
      const wynik = canEdit
        ? await zapiszProfilPodatkowyAction(wejscie(), firma)
        : await zapiszSkladkiZusAction(skladki(), firma);
      if (wynik.success) {
        // Pola są teraz wersją od zapisanego dnia, a odłożone mogły powstać na danych sprzed zapisu.
        setWczytana(validFrom);
        setOdlozone({});
        toast.success(canEdit ? 'Ustawienia podatkowe zapisane' : 'Składki ZUS zapisane');
      } else {
        if (wynik.pole) setBledy({ [wynik.pole]: wynik.error });
        toast.error(wynik.error);
      }
    });
  };

  // Komunikat stoi pod opisem pola, w szerokiej kolumnie: odmowa z wyjściem
  // bywa długa, a kolumna kontrolki ma szerokość pola daty.
  const blad = (pole: string) =>
    bledy[pole] ? (
      <p id={`blad-${pole}`} role="alert" className="text-destructive text-xs">
        {bledy[pole]}
      </p>
    ) : null;
  const opisBledu = (pole: string) => (bledy[pole] ? `blad-${pole}` : undefined);

  return (
    <FieldGroup>
      <div>
        <FieldLabel>Ustawienia podatkowe</FieldLabel>
        <FieldDescription>
          Z nich liczymy ryczałt albo zaliczkę na PIT, składki ZUS i składkę zdrowotną. Zapis z inną datą tworzy
          nową wersję od tego dnia, a z datą zapisanej wersji poprawia tę wersję.
        </FieldDescription>
        {canEdit ? null : (
          <FieldDescription>
            {skladkiKsiegowej
              ? 'Księgowa zapisuje tu tylko część „Składki ZUS”. Forma opodatkowania, stawka i rachunek składkowy zostają takie, ' +
                'jakie obowiązują w wybranym dniu; zmienia je właściciel albo administrator firmy.'
              : tylkoSkladki
                ? SKLADKI_BEZ_USTAWIEN
                : 'Zmienić je może właściciel albo administrator firmy.'}
          </FieldDescription>
        )}
      </div>

      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor="profil-od">Obowiązują od</FieldLabel>
          <FieldDescription>Formę opodatkowania zmienia się tylko od 1 stycznia.</FieldDescription>
          {edycjaSkladek ? (
            <div aria-live="polite">
              {zdanieODniu ? <FieldDescription id="profil-od-wersja">{zdanieODniu}</FieldDescription> : null}
            </div>
          ) : null}
          {blad('validFrom')}
        </FieldContent>
        <div className="flex w-full flex-col gap-2 sm:w-64">
          <Input
            id="profil-od"
            type="date"
            min={PROFIL_OD_MIN}
            value={validFrom}
            disabled={!edycjaSkladek || pending}
            onChange={(e) => zmienDzien(e.target.value)}
            aria-invalid={bledy.validFrom ? true : undefined}
            aria-describedby={opisBledu('validFrom') ?? (zdanieODniu ? 'profil-od-wersja' : undefined)}
          />
        </div>
      </Field>

      <Separator />

      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel id="profil-forma">Forma opodatkowania</FieldLabel>
          {blad('forma')}
        </FieldContent>
        <div className="flex w-full flex-col gap-2 sm:w-64">
          <RadioGroup
            aria-labelledby="profil-forma"
            aria-describedby={opisBledu('forma')}
            value={forma}
            disabled={!canEdit || pending}
            onValueChange={(v) => {
              zmien({ forma: v as Forma });
              wyczysc('forma', 'stawkaDomyslna', 'najnizszaPensja');
            }}
          >
            {FORMY.map((f) => (
              <label key={f} className="flex items-center gap-2 text-sm">
                <RadioGroupItem value={f} />
                {NAZWY_FORM[f]}
              </label>
            ))}
          </RadioGroup>
        </div>
      </Field>

      {forma === 'ryczalt' ? (
        <Field orientation="responsive">
          <FieldContent>
            <FieldLabel id="profil-stawka">Stawka ryczałtu</FieldLabel>
            <FieldDescription>
              Stawka zależy od rodzaju przychodu, zwykle od symbolu PKWiU usługi. FaktWay jej nie dobiera. Pełny opis
              grup:{' '}
              <Link href={STAWKI_RYCZALTU_ZRODLO} target="_blank" rel="noopener noreferrer" className="underline">
                podatki.gov.pl
              </Link>
              .
            </FieldDescription>
            {blad('stawkaDomyslna')}
          </FieldContent>
          <div className="flex w-full flex-col gap-2 sm:w-96">
            <RadioGroup
              aria-labelledby="profil-stawka"
              aria-describedby={opisBledu('stawkaDomyslna')}
              value={stawka}
              disabled={!canEdit || pending}
              onValueChange={(v) => {
                zmien({ stawka: String(v) });
                wyczysc('stawkaDomyslna');
              }}
            >
              {STAWKI_RYCZALTU.map((s) => (
                <label key={s.pb} className="flex items-start gap-2 text-sm">
                  <RadioGroupItem value={String(s.pb)} className="mt-0.5" />
                  <span>
                    <span className="font-medium">{s.etykieta}</span>
                    <span className="text-muted-foreground block text-xs">{s.opis}</span>
                  </span>
                </label>
              ))}
            </RadioGroup>
          </div>
        </Field>
      ) : null}

      {forma === 'ryczalt' ? (
        <Field orientation="horizontal">
          <Switch
            id="profil-najem"
            checked={najem}
            disabled={!canEdit || pending}
            onCheckedChange={(v) => zmien({ najem: Boolean(v) })}
          />
          <FieldContent>
            <FieldLabel htmlFor="profil-najem">Przychody ze stawką 8,5 % to najem, dzierżawa, zakwaterowanie albo badania i rozwój (B+R)</FieldLabel>
            <FieldDescription>
              Od nadwyżki takich przychodów ponad 100 000 zł w roku stawka wynosi 12,5 %. Ewidencja liczy to sama.
            </FieldDescription>
          </FieldContent>
        </Field>
      ) : null}

      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel>Status VAT</FieldLabel>
          <FieldDescription>
            Zmienia się w{' '}
            <Link href="/settings" className="underline">
              ustawieniach firmy
            </Link>
            .
          </FieldDescription>
        </FieldContent>
        <span className="text-sm sm:w-64">{statusVat}</span>
      </Field>

      <Separator />

      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel id="profil-zus">Składki ZUS</FieldLabel>
          {blad('zusEtap')}
        </FieldContent>
        <div className="flex w-full flex-col gap-2 sm:w-96">
          <RadioGroup
            aria-labelledby="profil-zus"
            aria-describedby={opisBledu('zusEtap')}
            value={zusEtap}
            disabled={!edycjaSkladek || pending}
            onValueChange={(v) => {
              zmien({ zusEtap: v as EtapZus });
              wyczysc('zusEtap', 'zusOd', 'inneOsoby', 'wylaczenieUlg', 'wyzszaPodstawa', 'inneTytuly', 'najnizszaPensja', 'miesiacWieku');
            }}
          >
            {ETAPY_ZUS.map((e) => (
              <label key={e} className="flex items-start gap-2 text-sm">
                <RadioGroupItem value={e} className="mt-0.5" />
                <span>
                  <span className="font-medium">{NAZWY_ETAPOW_ZUS[e]}</span>
                  <span className="text-muted-foreground block text-xs">{OPISY_ETAPOW_ZUS[e]}</span>
                </span>
              </label>
            ))}
          </RadioGroup>
        </div>
      </Field>

      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor="profil-zus-od">Od kiedy ten rodzaj składek</FieldLabel>
          <FieldDescription>
            Przy uldze na start i składkach preferencyjnych ta data jest potrzebna. Po uldze na start składki społeczne zaczynają się 1. dnia miesiąca.
          </FieldDescription>
          {blad('zusOd')}
        </FieldContent>
        <div className="flex w-full flex-col gap-2 sm:w-64">
          <Input
            id="profil-zus-od"
            type="date"
            value={zusOd}
            disabled={!edycjaSkladek || pending}
            onChange={(e) => {
              zmien({ zusOd: e.target.value });
              wyczysc('zusOd');
            }}
            aria-invalid={bledy.zusOd ? true : undefined}
            aria-describedby={opisBledu('zusOd')}
          />
        </div>
      </Field>

      {pytania.map((p) => (
        <Field key={p.pole} orientation="responsive">
          <FieldContent>
            <FieldLabel id={`profil-${p.pole}`}>{p.nazwa}</FieldLabel>
            <FieldDescription id={`pytanie-${p.pole}`}>{p.pytanie}</FieldDescription>
            {blad(p.pole)}
          </FieldContent>
          <div className="flex w-full flex-col gap-2 sm:w-64">
            <RadioGroup
              aria-labelledby={`profil-${p.pole}`}
              aria-describedby={[`pytanie-${p.pole}`, opisBledu(p.pole)].filter(Boolean).join(' ')}
              value={odpowiedz(p.pole) ?? ''}
              disabled={!edycjaSkladek || pending}
              onValueChange={(v) => {
                zmien({ odpowiedzi: { ...odpowiedzi, [p.pole]: v as Odpowiedz }, ...(p.pole === 'najnizszaPensja' ? { rokPensji: rokOd } : {}) });
                wyczysc(p.pole);
              }}
            >
              {ODPOWIEDZI.map((o) => (
                <label key={o} className="flex items-center gap-2 text-sm">
                  <RadioGroupItem value={o} />
                  {NAZWY_ODPOWIEDZI[o]}
                </label>
              ))}
            </RadioGroup>
          </div>
        </Field>
      ))}
      {zPytaniemOWiek ? (
        <Field orientation="responsive">
          <FieldContent>
            <FieldLabel htmlFor="profil-miesiacWieku">{PYTANIE_O_WIEK.nazwa}</FieldLabel>
            <FieldDescription id="pytanie-miesiacWieku">{PYTANIE_O_WIEK.pytanie}</FieldDescription>
            <div aria-live="polite">
              {znanyMiesiac ? <FieldDescription id="skutek-miesiacWieku">{skutekWieku(miesiacWieku)}</FieldDescription> : null}
            </div>
            {blad('miesiacWieku')}
          </FieldContent>
          <div className="flex w-full flex-col gap-2 sm:w-64">
            <Input
              id="profil-miesiacWieku"
              autoComplete="off"
              placeholder="MM.RRRR"
              value={pola.miesiacWieku}
              disabled={!edycjaSkladek || pending || pola.wiekNieznany}
              onChange={(e) => {
                zmien({ miesiacWieku: e.target.value });
                wyczysc('miesiacWieku');
              }}
              aria-invalid={bledy.miesiacWieku ? true : undefined}
              aria-describedby={['pytanie-miesiacWieku', znanyMiesiac && 'skutek-miesiacWieku', opisBledu('miesiacWieku')].filter(Boolean).join(' ')}
            />
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                id="profil-wiekNieznany"
                aria-label={`${NAZWY_ODPOWIEDZI.nie_wiem}, ${PYTANIE_O_WIEK.nazwa.toLowerCase()}`}
                checked={pola.wiekNieznany}
                disabled={!edycjaSkladek || pending}
                onCheckedChange={(v) => {
                  zmien({ wiekNieznany: Boolean(v) });
                  wyczysc('miesiacWieku');
                }}
              />
              {NAZWY_ODPOWIEDZI.nie_wiem}
            </label>
          </div>
        </Field>
      ) : null}
      {pytania.length > 0 ? <FieldDescription>Składki społeczne liczymy tylko przy odpowiedzi „nie”{pytania.some((p) => p.pole === 'najnizszaPensja') ? ' na pytanie o inne osoby w ZUS' : zPytaniemOWiek ? ', a przy pełnych składkach potrzebny jest też miesiąc ukończenia 55 albo 60 lat' : ''}. Firma, która zgłasza do ZUS inne osoby, jest poza zakresem modułu.</FieldDescription> : null}

      {zSkladkamiSpolecznymi ? (
        <Field orientation="horizontal">
          <Switch
            id="profil-chorobowe"
            checked={chorobowe}
            disabled={!edycjaSkladek || pending}
            onCheckedChange={(v) => zmien({ chorobowe: Boolean(v) })}
          />
          <FieldContent>
            <FieldLabel htmlFor="profil-chorobowe">Dobrowolne ubezpieczenie chorobowe</FieldLabel>
          </FieldContent>
        </Field>
      ) : null}

      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor="profil-nrs">Rachunek składkowy ZUS</FieldLabel>
          <FieldDescription>Nieobowiązkowo. Numer jest w PUE ZUS; pokażemy go przy danych do przelewu.</FieldDescription>
          {blad('nrsZus')}
        </FieldContent>
        <div className="flex w-full flex-col gap-2 sm:w-64">
          <Input
            id="profil-nrs"
            inputMode="numeric"
            autoComplete="off"
            value={nrsZus}
            disabled={!canEdit || pending}
            onChange={(e) => {
              zmien({ nrsZus: e.target.value });
              wyczysc('nrsZus');
            }}
            aria-invalid={bledy.nrsZus ? true : undefined}
            aria-describedby={opisBledu('nrsZus')}
          />
        </div>
      </Field>

      {canEdit ? (
        <div className="flex flex-col gap-1">
          <FieldDescription>{ZAKRES_V1_WSTEP}</FieldDescription>
          <ul className="text-muted-foreground list-disc pl-5 text-sm">
            {ZAKRES_V1_WARUNKI.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
          <FieldDescription>{ZAKRES_V1_SKUTEK}</FieldDescription>
        </div>
      ) : null}

      {canEdit ? (
        <Field orientation="horizontal">
          <Checkbox
            id="profil-zakres"
            checked={zakresV1}
            disabled={pending}
            onCheckedChange={(v) => {
              setZakresV1(Boolean(v));
              wyczysc('zakresV1');
            }}
            aria-invalid={bledy.zakresV1 ? true : undefined}
            aria-describedby={opisBledu('zakresV1')}
          />
          <FieldContent>
            <FieldLabel htmlFor="profil-zakres">{ZAKRES_V1_ETYKIETA}</FieldLabel>
            {blad('zakresV1')}
          </FieldContent>
        </Field>
      ) : null}

      {edycjaSkladek ? (
        <div className="flex justify-end">
          <Button type="button" onClick={zapisz} disabled={pending}>
            {pending ? <RiLoader4Line className="animate-spin" aria-hidden /> : null}
            Zapisz
          </Button>
        </div>
      ) : null}
    </FieldGroup>
  );
}
