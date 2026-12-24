'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { RiLoader4Line } from '@remixicon/react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useForm } from 'react-hook-form';

import { zapiszNazweDemoAction } from '@/app/actions/biuro-demo';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { daneDemoSchema } from '@/lib/biuro/dane-demo';
import { formatUploadSize, LOGO_FILE_LIMIT_BYTES, LOGO_FILE_LIMIT_LABEL } from '@/lib/upload-limit';
import { postLogoBiura } from '@/lib/uploads/client';

export type PodgladLogo = { stan: 'brak' } | { stan: 'blad' } | { stan: 'jest'; src: string };

const BLAD_POLACZENIA = 'Nie udało się zapisać nazwy. Sprawdź połączenie i spróbuj ponownie.';

async function wyslijLogo(plik: File) {
  if (plik.size > LOGO_FILE_LIMIT_BYTES) {
    return { success: false as const, error: `Plik ma ${formatUploadSize(plik.size)}, a logo może mieć najwyżej ${LOGO_FILE_LIMIT_LABEL}.` };
  }
  return postLogoBiura(plik);
}

/** Najpierw nazwa, potem logo: odmowa przy pliku nie cofa zapisanej nazwy. */
export function DaneDemoForm({ nazwa, logo }: { nazwa: string; logo: PodgladLogo }) {
  const router = useRouter();
  const [plik, setPlik] = useState<File | null>(null);
  /** Nowy numer rysuje puste pole pliku po zapisie. */
  const [numerPola, setNumerPola] = useState(0);
  const [zapisano, setZapisano] = useState<string | null>(null);
  const [bladLogo, setBladLogo] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    setError,
    formState: { errors, isSubmitting },
  } = useForm({ resolver: zodResolver(daneDemoSchema), defaultValues: { nazwa } });

  const zapisz = handleSubmit(async (dane) => {
    setZapisano(null);
    setBladLogo(null);
    const wynik = await zapiszNazweDemoAction(dane).catch(() => ({ success: false as const, error: BLAD_POLACZENIA }));
    if (!wynik.success) {
      setError('nazwa', { message: wynik.error });
      return;
    }
    const wynikLogo = plik ? await wyslijLogo(plik) : null;
    if (wynikLogo?.success === false) setBladLogo(wynikLogo.error);
    else {
      setPlik(null);
      setNumerPola((n) => n + 1);
    }
    setZapisano(wynikLogo?.success ? 'Nazwa i logo zapisane.' : 'Nazwa zapisana.');
    router.refresh();
  });

  return (
    <form onSubmit={zapisz} noValidate className="max-w-xl border p-4 sm:p-6">
      <FieldGroup>
        <Field data-invalid={errors.nazwa ? true : undefined}>
          <FieldLabel htmlFor="demo-nazwa">Nazwa biura</FieldLabel>
          <Input
            id="demo-nazwa"
            autoComplete="off"
            aria-invalid={errors.nazwa ? true : undefined}
            aria-describedby={errors.nazwa ? 'demo-nazwa-blad' : undefined}
            className="max-lg:min-h-[44px]"
            {...register('nazwa')}
          />
          <FieldError id="demo-nazwa-blad" errors={[errors.nazwa]} />
        </Field>

        <Field data-invalid={bladLogo ? true : undefined}>
          <FieldLabel htmlFor="demo-logo">Logo biura</FieldLabel>
          <div className="flex h-24 items-center justify-center border bg-white p-3">
            {logo.stan === 'jest' ? (
              // eslint-disable-next-line @next/next/no-img-element -- obraz wpisany w stronę, bez adresu do optymalizacji
              <img src={logo.src} alt="Obecne logo biura" className="max-h-full max-w-full object-contain" />
            ) : (
              <span className="text-center text-xs text-neutral-500">
                {logo.stan === 'brak' ? 'Brak logo' : 'Nie udało się wczytać logo. Odśwież stronę albo wgraj je ponownie.'}
              </span>
            )}
          </div>
          <Input
            key={numerPola}
            onChange={(e) => setPlik(e.target.files?.[0] ?? null)}
            id="demo-logo"
            type="file"
            accept="image/png,image/jpeg"
            aria-invalid={bladLogo ? true : undefined}
            aria-describedby={bladLogo ? 'demo-logo-opis demo-logo-blad' : 'demo-logo-opis'}
            className="max-lg:min-h-[44px]"
          />
          <FieldDescription id="demo-logo-opis">{`Plik PNG albo JPG, najwyżej ${LOGO_FILE_LIMIT_LABEL}.`}</FieldDescription>
          <FieldError id="demo-logo-blad">{bladLogo}</FieldError>
        </Field>

        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={isSubmitting} className="max-lg:min-h-[44px]">
            {isSubmitting ? <RiLoader4Line className="animate-spin" aria-hidden /> : null}
            Zapisz
          </Button>
          <p role="status" className="text-muted-foreground text-sm">{zapisano}</p>
        </div>
      </FieldGroup>
    </form>
  );
}
